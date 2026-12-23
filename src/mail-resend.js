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

import { hmacSha256, importHmacKey, toBase64Url } from './crypto.js'

const BASE_URL = 'https://api.resend.com'

// Send records are address-linked state, which holds only a hash and
// has a 24 hour cleanup deadline (R6). The sweep runs on each send.
const RECORD_TTL_MS = 24 * 3_600_000

/**
 * @typedef {{ outcome: 'accepted', providerId: string, reason?: undefined }
 *   | { outcome: 'uncertain', reason?: 'provider_timeout' | 'provider_body_timeout' | 'provider_transport_error' | 'provider_server_error' | 'provider_invalid_receipt' }
 *   | { outcome: 'failed', reason?: 'provider_credentials_rejected' | 'provider_forbidden' | 'provider_limit_rejected' | 'provider_rejected' }} SendResult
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
    fetchImpl = fetch.bind(globalThis),
    timeoutMs = DEFAULT_TIMEOUT_MS
  }) {
    if (!apiKey) throw new Error('adapter contract: apiKey is required')
    if (!from) throw new Error('adapter contract: from is required')
    this.apiKey = apiKey
    this.from = from
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    /** @type {Map<string, { toHash: string, subject: string, attemptedAtMs: number, providerId?: string }>} */
    this.sends = new Map() // requestId -> { toHash, subject, attemptedAtMs, providerId? }
    // Per-instance key for the address hashes in sends. It never
    // leaves memory, so the records hold no readable address.
    this.addressKeyBytes = globalThis.crypto.getRandomValues(new Uint8Array(32))
    /** @type {Promise<CryptoKey> | null} */
    this.addressKeyPromise = null
  }

  // Keyed hash of a recipient address for the send records. The code
  // and the address are never kept as readable text (R2, R6).
  /**
   * @param {string} to
   * @returns {Promise<string>}
   */
  async addressHash(to) {
    if (this.addressKeyPromise === null) {
      this.addressKeyPromise = importHmacKey(this.addressKeyBytes)
    }
    return toBase64Url(await hmacSha256(await this.addressKeyPromise, to))
  }

  /**
   * @param {{ requestId: string, to: string, subject: string, text: string }} message
   * @returns {Promise<SendResult>}
   */
  async send({ requestId, to, subject, text }) {
    if (!requestId) throw new Error('adapter contract: requestId is required')
    const payload = { from: this.from, to: [to], subject, text }
    const now = Date.now()
    for (const [id, rec] of this.sends) {
      if (now - rec.attemptedAtMs > RECORD_TTL_MS) this.sends.delete(id)
    }
    this.sends.set(requestId, {
      toHash: await this.addressHash(to),
      subject,
      attemptedAtMs: now
    })
    let res
    /** @type {AbortSignal | undefined} */
    let signal
    try {
      signal = AbortSignal.timeout(this.timeoutMs)
      res = await this.fetchImpl(`${BASE_URL}/emails`, {
        method: 'POST',
        headers: this.headers(requestId),
        body: JSON.stringify(payload),
        signal
      })
    } catch {
      // Timeout or network failure: the send may or may not have happened.
      return {
        outcome: 'uncertain',
        reason: signal?.aborted
          ? 'provider_timeout'
          : 'provider_transport_error'
      }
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
    if (res.ok) {
      return {
        outcome: 'uncertain',
        reason: signal.aborted
          ? 'provider_body_timeout'
          : 'provider_invalid_receipt'
      }
    }
    if (res.status >= 500)
      return { outcome: 'uncertain', reason: 'provider_server_error' }
    // Preserve the refusal outcome while recording its fixed category.
    switch (res.status) {
      case 401:
        return { outcome: 'failed', reason: 'provider_credentials_rejected' }
      case 403:
        return { outcome: 'failed', reason: 'provider_forbidden' }
      case 429:
        return { outcome: 'failed', reason: 'provider_limit_rejected' }
      default:
        return { outcome: 'failed', reason: 'provider_rejected' }
    }
  }

  // A provider-side timestamp can drift from this clock, so a send
  // matches when the provider's created_at sits within a minute of the
  // recorded attempt in either direction.
  static MATCH_WINDOW_MS = 60_000

  /**
   * @param {{ toHash: string, subject: string, attemptedAtMs: number }} record
   * @returns {Promise<ReconcileResult>}
   */
  async findInSentList(record) {
    const toHash = record.toHash
    const attempted = record.attemptedAtMs
    if (typeof toHash !== 'string' || typeof attempted !== 'number') {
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
    const matches = []
    for (const entry of list) {
      if (typeof entry !== 'object' || entry === null) continue
      const e =
        /** @type {{ to?: unknown, subject?: unknown, created_at?: unknown, id?: unknown }} */ (
          entry
        )
      const entryTo = /** @type {unknown} */ (
        Array.isArray(e.to) ? e.to[0] : e.to
      )
      if (e.subject !== record.subject) continue
      if (typeof e.id !== 'string') continue
      const created = Date.parse(String(e.created_at))
      if (
        !Number.isFinite(created) ||
        Math.abs(created - attempted) > ResendMailAdapter.MATCH_WINDOW_MS
      ) {
        continue
      }
      if ((await this.addressHash(String(entryTo))) !== toHash) continue
      matches.push(e)
    }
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
      if (res.ok) {
        this.sends.delete(requestId)
        return { state: 'sent', providerId: record.providerId }
      }
      if (res.status === 404) {
        this.sends.delete(requestId)
        return { state: 'absent' }
      }
      return { state: 'unknown' }
    }
    // No provider id from the send: read the provider's sent list and
    // settle only on exactly one recent match for the recorded
    // recipient, subject and attempt time. Zero matches might be list
    // lag and several are ambiguous, so both stay unknown. Read-only:
    // this never re-sends.
    if (record === undefined) return { state: 'unknown' }
    const settled = await this.findInSentList(record)
    if (settled.state === 'sent') this.sends.delete(requestId)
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
