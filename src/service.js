// Salutant mock service. Runs the whole sign-in logic
// against injected fakes: storage,
// mail, clock and epoch are all provided, so phase 1 uses no real
// credentials and sends nothing. Failure is closed (R5): any internal
// error, unavailable state or unreadable epoch means nobody signs in.
// The request flows live in per-flow parts (routing, challenges, resends,
// verification, cleanup); this class wires them together and keeps the
// shared surface: construction, readiness, logging, sending and the
// public housekeeping hooks.

import { respond } from './headers.js'
import {
  hmacSha256,
  importAesGcmKey,
  importHmacKey,
  toBase64Url
} from './crypto.js'
import { drainSends, purgeRecords } from './cleanup.js'
import { route } from './routing.js'
import { foldAddress, isEpoch, writeStoredField } from './service-helpers.js'

export {
  codeHmacMessage,
  configuredAppOrigin,
  configuredApps,
  cookieNameFragment
} from './service-helpers.js'

export const DEFAULT_CONFIG = {
  codeTtlMs: 30 * 60_000,
  maxAttempts: 3,
  wrongGuessesPerDay: 30,
  activeChallengesPerAddress: 2,
  sendsPerAddressPer30Minutes: 3,
  requestsPerAddressPerHour: 10,
  requestsPerSourcePerHour: 10,
  resendCooldownMs: 60_000,
  reconcileRetryDelayMs: 2000,
  sendsPerDay: 90,
  sendsPerMonth: 2700,
  bodyLimitBytes: 2048,
  redeemTtlMs: 60_000,
  endpointCacheSeconds: 300,
  addressStateTtlMs: 24 * 3_600_000,
  challengePurgeMs: 3_600_000 // one hour after expiry: records never live 24h (R6)
}

/**
 * @typedef {import('./service-helpers.js').ServiceStore} ServiceStore
 * @typedef {import('./service-helpers.js').ServiceMailer} ServiceMailer
 * @typedef {{time: string, event: string, outcome: string, source: string, elapsedMs?: number}} ServiceLogEntry
 * @typedef {'challenge' | 'resend'} MailPath
 */

/**
 * @typedef {{store: import('./service-helpers.js').ServiceStore, mailer: import('./service-helpers.js').ServiceMailer,
 * epochSource: {read(): Promise<unknown>},
 * allowlist: Iterable<unknown> | null | undefined, apps: unknown,
 * serviceOrigin: string, codeHmacKeyBytes: BufferSource,
 * stateHmacKeyBytes: BufferSource,
 * clock?: () => number,
 * logSink?: {push(...entries: ServiceLogEntry[]): unknown},
 * config?: Partial<typeof DEFAULT_CONFIG>}} ServiceOptions
 */
export class SalutantService {
  /** @param {ServiceOptions} options */
  constructor({
    store,
    mailer,
    epochSource,
    allowlist, // addresses from service settings, case-folded; never in the repo
    apps, // [{ origin, callbackUrl }] exact matches only, no wildcards
    serviceOrigin, // e.g. https://salutant.example.test in the mock
    codeHmacKeyBytes, // a service secret in production
    stateHmacKeyBytes, // a separate service secret for address/source-linked state
    clock = () => Date.now(),
    logSink = /** @type {Array<ServiceLogEntry>} */ ([]),
    config = {}
  }) {
    this.store = store
    this.mailer = mailer
    this.epochSource = epochSource
    this.allowlist = new Set(
      [...(allowlist ?? [])].map((a) => foldAddress(String(a)))
    )
    this.apps = apps
    this.serviceOrigin = serviceOrigin
    this.clock = clock
    this.logSink = logSink
    this.config = { ...DEFAULT_CONFIG, ...config }
    /** @type {Promise<void>[]} */
    this.pendingSends = []
    /** @type {Map<string | null, import('./service-helpers.js').InflightRequest>} */
    this._inflight = new Map() // idempotency single-flight for concurrent duplicates
    this._keysReady = Promise.all([
      importHmacKey(codeHmacKeyBytes),
      importHmacKey(stateHmacKeyBytes)
    ]).then(async ([codeKey, stateKey]) => {
      this._codeKey = codeKey
      this._stateKey = stateKey
      // The seal key is derived, so a recorded replay answer never holds
      // a usable binding value in storage.
      this._sealKey = await importAesGcmKey(
        await hmacSha256(stateKey, 'idem-cookie-seal')
      )
      return undefined
    })
  }

  async ready() {
    await this._keysReady
  }

  // R13: time, event type, outcome and a hashed source. Never codes
  // or email addresses. Written to the console, which Workers Logs
  // keeps for 7 days (E14); no in-memory copy is kept.
  /**
   * @param {string} event
   * @param {string} outcome
   * @param {string} source
   */
  log(event, outcome, source) {
    this.logSink.push({
      time: new Date(this.clock()).toISOString(),
      event,
      outcome,
      source
    })
  }

  // Private delivery breadcrumbs. Each stage is a fixed label, with no
  // request-linked values. Optional elapsed time is rounded to 100 ms.
  /**
   * @param {MailPath} path
   * @param {string} outcome
   * @param {number} [startedAt]
   */
  logMail(path, outcome, startedAt) {
    const now = this.clock()
    const entry = {
      time: new Date(now).toISOString(),
      event: `${path}_mail`,
      outcome,
      source: 'none'
    }
    try {
      if (startedAt === undefined) {
        this.logSink.push(entry)
      } else {
        const elapsedMs = Math.round(Math.max(0, now - startedAt) / 100) * 100
        this.logSink.push({ ...entry, elapsedMs })
      }
    } catch {
      // Losing a diagnostic entry must not cancel or change a send.
    }
  }

  /**
   * @param {CryptoKey} key
   * @param {string} message
   */
  async _hmac(key, message) {
    return toBase64Url(await hmacSha256(key, message))
  }

  // Membership is read from the live allowlist each time: an address
  // removed from the settings stops verifying and getting mail at
  // once, without waiting for the epoch to rise.
  /**
   * @param {string} addressHash
   * @returns {Promise<string | null>}
   */
  async _listedAddress(addressHash) {
    for (const address of this.allowlist) {
      if ((await this._hmac(this._stateKey, `addr:${address}`)) === addressHash)
        return address
    }
    return null
  }

  /** @returns {Promise<number>} */
  async _epochOrClosed() {
    // R14: if the epoch cannot be read, the service stays closed.
    /** @type {unknown} */
    const epoch = await this.epochSource.read()
    if (!isEpoch(epoch)) throw new Error('epoch unreadable')
    return epoch
  }

  /** @param {Request} request */
  async fetch(request) {
    try {
      return await route(this, request)
    } catch {
      this.log('internal_error', 'closed', 'none')
      return respond(500, { error: 'unavailable' })
    }
  }

  /**
   * @param {string} requestId
   * @param {string} address
   * @param {string} code
   * @param {MailPath} path
   */
  async _sendCode(requestId, address, code, path) {
    // Acceptance is not delivery (R5): an uncertain send is not retried
    // automatically, counts against the budget, and is reconciled
    // against the provider's send record.
    const startedAt = this.clock()
    this.logMail(path, 'adapter_started')
    const result = await this.mailer.send({
      requestId,
      to: address,
      subject: 'Your sign-in code',
      text: `Your sign-in code is ${code}. It expires ${String(this.config.codeTtlMs / 60_000)} minutes after the original request.`
    })
    this.store.transact((s) => {
      const r = s.getRef(`reservation:${requestId}`)
      if (r) writeStoredField(r, 'outcome', result.outcome)
    })
    this.logMail(path, result.reason ?? `provider_${result.outcome}`, startedAt)
    if (result.outcome === 'uncertain') {
      const reconcileStartedAt = this.clock()
      this.logMail(path, 'reconcile_started')
      let rec = await this.mailer.reconcile(requestId)
      if (rec.state === 'unknown') {
        this.logMail(path, 'reconcile_retry', reconcileStartedAt)
        // The provider's list can lag behind a send. Read it once more
        // after a short delay before settling for unknown.
        await new Promise((resolve) => {
          setTimeout(resolve, this.config.reconcileRetryDelayMs)
        })
        rec = await this.mailer.reconcile(requestId)
      }
      // The state is stored as read: unknown stays unknown and is never
      // turned into absent. Only a sent record can verify.
      this.store.transact((s) => {
        const r = s.getRef(`reservation:${requestId}`)
        if (r) writeStoredField(r, 'reconciled', rec.state)
      })
      this.logMail(path, `reconcile_${rec.state}`, reconcileStartedAt)
    }
  }

  // Starts a send without waiting on it (R3). A send that throws is
  // logged with no address or code, and the promise leaves the tracked
  // list once it settles, so a failure is neither unhandled nor kept.
  /**
   * @param {string} requestId
   * @param {string} address
   * @param {string} code
   * @param {MailPath} path
   */
  _trackSend(requestId, address, code, path) {
    const tracked = this._sendCode(requestId, address, code, path)
      .catch(() => {
        this.log('send', 'failed', 'none')
        this.logMail(path, 'unexpected_error')
      })
      .finally(() => {
        this.pendingSends = this.pendingSends.filter((p) => p !== tracked)
      })
    this.pendingSends.push(tracked)
  }

  // Housekeeping used by tests and by the future alarm-driven purge.
  // Deleting storage does not erase point-in-time recovery; the epoch rule is what keeps a restored
  // copy safe (R14).
  purge(now = this.clock()) {
    purgeRecords(this, now)
  }

  // Test hook: wait for fire-and-forget sends to settle.
  async drain() {
    await drainSends(this)
  }
}
