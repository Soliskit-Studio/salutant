// Resend mail adapter. Implements docs/mail/mock-mail-adapter-contract.md
// against the Resend API. The adapter is the only place the provider
// credential exists (contract rule 1): the API key arrives via the
// constructor and is never logged or exposed. No tracking, no open
// pixels, no rewritten links (contract rule 4): plain-text sends only.
//
// Uncertain sends (contract): a timeout or network failure means the send
// may or may not have happened. The service never retries automatically;
// it settles the send through reconcile(), which is strictly read-only:
// when the provider returned an id, reconcile reads that record (GET
// /emails/{id}) and maps it to sent / absent / unknown. Without a
// provider id, reconcile reads the provider's sent list (GET /emails)
// and settles the send when exactly one recent email matches the
// recorded recipient, subject and attempt time; otherwise it returns
// unknown - it never re-sends. The one POST for a send carries the
// requestId as Resend's Idempotency-Key header as provider-side
// protection for that single call only (Resend keeps a key for 24h);
// reconcile never relies on it and never issues a POST.

const BASE_URL = 'https://api.resend.com'

/**
 * @typedef {{ outcome: 'accepted', providerId: string }
 *   | { outcome: 'uncertain' }
 *   | { outcome: 'failed' }} SendResult
 */
/**
 * @typedef {{ state: 'sent', providerId: string }
 *   | { state: 'absent' }
 *   | { state: 'unknown' }} ReconcileResult
 */
const DEFAULT_TIMEOUT_MS = 10_000

export class ResendMailAdapter {
  // apiKey: the Resend API key (Worker secret). from: the verified
  // sender, e.g. "Salutant <no-reply@example.test>". fetchImpl and
  // timeoutMs are injectable for tests.
  /**
   * @param {{ apiKey: string, from: string, fetchImpl?: typeof fetch,
   *   timeoutMs?: number }} options
   */
  constructor({
    apiKey,
    from,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS
  }) {
    if (!apiKey) throw new Error('adapter contract: apiKey is required')
    if (!from) throw new Error('adapter contract: from is required')
    this.apiKey = apiKey
    this.from = from
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    /** @type {Map<string, { payload: object, providerId?: string, attemptedAtMs?: number }>} */
    this.sends = new Map() // requestId -> { payload, providerId?, attemptedAtMs? }
  }

  /**
   * @param {{ requestId: string, to: string, subject: string, text: string }} message
   * @returns {Promise<SendResult>}
   */
  async send({ requestId, to, subject, text }) {
    if (!requestId) throw new Error('adapter contract: requestId is required')
    const payload = { from: this.from, to: [to], subject, text }
    this.sends.set(requestId, { payload, attemptedAtMs: Date.now() })
    let res
    try {
      res = await this.fetchImpl(`${BASE_URL}/emails`, {
        method: 'POST',
        headers: this.headers(requestId),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs)
      })
    } catch {
      // Timeout or network failure: the send may or may not have happened.
      return { outcome: 'uncertain' }
    }
    const body = await this.readJson(res)
    if (
      res.ok &&
      typeof body === 'object' &&
      body !== null &&
      'id' in body &&
      typeof body.id === 'string'
    ) {
      const record = this.sends.get(requestId)
      // The record was set above. A missing record rejects here, as the
      // unguarded property write did.
      if (record === undefined) throw new TypeError('send record is missing')
      record.providerId = body.id
      return { outcome: 'accepted', providerId: body.id }
    }
    if (res.ok || res.status >= 500) return { outcome: 'uncertain' }
    // 4xx: the provider refused the send. This cannot produce a proof.
    return { outcome: 'failed' }
  }

  // A provider-side timestamp can drift from this clock, so a send
  // matches when the provider's created_at sits within a minute of the
  // recorded attempt in either direction.
  static MATCH_WINDOW_MS = 60_000

  /**
   * @param {{ payload: object, attemptedAtMs?: number }} record
   * @returns {Promise<ReconcileResult>}
   */
  async findInSentList(record) {
    const payload = /** @type {{ to?: unknown, subject?: unknown }} */ (
      record.payload
    )
    const to = /** @type {unknown} */ (
      Array.isArray(payload.to) ? payload.to[0] : payload.to
    )
    const attempted = record.attemptedAtMs
    if (typeof to !== 'string' || typeof attempted !== 'number') {
      return { state: 'unknown' }
    }
    let res
    try {
      res = await this.fetchImpl(`${BASE_URL}/emails?limit=100`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(this.timeoutMs)
      })
    } catch {
      return { state: 'unknown' }
    }
    const body = await this.readJson(res)
    if (!res.ok || typeof body !== 'object' || body === null) {
      return { state: 'unknown' }
    }
    const data = /** @type {{ data?: unknown }} */ (body).data
    if (!Array.isArray(data)) return { state: 'unknown' }
    const list = /** @type {unknown[]} */ (data)
    const matches = list.filter((entry) => {
      if (typeof entry !== 'object' || entry === null) return false
      const e =
        /** @type {{ to?: unknown, subject?: unknown, created_at?: unknown, id?: unknown }} */ (
          entry
        )
      const entryTo = /** @type {unknown} */ (
        Array.isArray(e.to) ? e.to[0] : e.to
      )
      if (entryTo !== to || e.subject !== payload.subject) return false
      if (typeof e.id !== 'string') return false
      const created = Date.parse(String(e.created_at))
      return (
        Number.isFinite(created) &&
        Math.abs(created - attempted) <= ResendMailAdapter.MATCH_WINDOW_MS
      )
    })
    if (matches.length !== 1) return { state: 'unknown' }
    const only = /** @type {{ id: string }} */ (matches[0])
    return { state: 'sent', providerId: only.id }
  }

  /**
   * @param {string} requestId
   * @returns {Promise<ReconcileResult>}
   */
  async reconcile(requestId) {
    if (!requestId) throw new Error('adapter contract: requestId is required')
    const record = this.sends.get(requestId)
    if (record && record.providerId) {
      // Read the provider's own record for the accepted send.
      let res
      try {
        res = await this.fetchImpl(`${BASE_URL}/emails/${record.providerId}`, {
          headers: this.headers(),
          signal: AbortSignal.timeout(this.timeoutMs)
        })
      } catch {
        return { state: 'unknown' }
      }
      if (res.ok) return { state: 'sent', providerId: record.providerId }
      if (res.status === 404) return { state: 'absent' }
      return { state: 'unknown' }
    }
    // No provider id from the send: read the provider's sent list and
    // settle only on exactly one recent match for the recorded
    // recipient, subject and attempt time. Zero matches might be list
    // lag and several are ambiguous, so both stay unknown. Read-only:
    // this never re-sends.
    if (record === undefined) return { state: 'unknown' }
    const settled = await this.findInSentList(record)
    return settled
  }

  /** @param {string} [idempotencyKey] */
  headers(idempotencyKey) {
    /** @type {Record<string, string>} */
    const h = { authorization: `Bearer ${this.apiKey}` }
    if (idempotencyKey) {
      h['content-type'] = 'application/json'
      h['idempotency-key'] = idempotencyKey
    }
    return h
  }

  /**
   * @param {Response} res
   * @returns {Promise<unknown>}
   */
  async readJson(res) {
    try {
      /** @type {unknown} */
      const value = await res.json()
      return value
    } catch {
      return undefined
    }
  }
}
