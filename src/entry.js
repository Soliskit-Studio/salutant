// Worker entry for the production service (PR-3 wiring). The service
// runs INSIDE the Durable Object: the store contract requires
// synchronous access to the object's SQLite storage, which only exists
// in the object's own context. The worker itself only forwards to the
// one named object, so all state for the owner-only trial lives in a
// single SQLite-backed Durable Object (requirements: Atomicity).
//
// Config arrives through env: secrets hold values, never the repo (R10).
//   RESEND_API_KEY  (secret) Resend API key; exists only in the adapter.
//   MAIL_FROM       (secret) no-reply sender on the sending subdomain
//                            (E12 plan; delivery-tested November 1);
//                            a secret because R10 keeps addresses out
//                            of the repo.
//   CODE_HMAC_KEY   (secret) base64url bytes for the code HMAC.
//   STATE_HMAC_KEY  (secret) base64url bytes for the state HMAC.
//   EPOCH           (secret) JSON { value: <number> }; the owner raises
//                            it after a restore (R14/R15).
//   ALLOWLIST       (secret) JSON array of exact owner addresses.
//   APPS            (secret) JSON [{ origin, callbackUrl }], exact only.
//   SERVICE_ORIGIN  (var)    e.g. https://salutant.soliskit.com.

import { SalutantService } from './service.js'
import { SalutantStoreDO as StoreDO } from './do-store.js'
import { ResendMailAdapter } from './mail-resend.js'
import { createWorker } from './worker.js'
import { fromBase64Url, recordOf } from './crypto.js'
import { respond } from './headers.js'

/**
 * @typedef {{ EPOCH: string, RESEND_API_KEY: string,
 * MAIL_FROM: string, ALLOWLIST: string, APPS: string, SERVICE_ORIGIN: string,
 * CODE_HMAC_KEY: string, STATE_HMAC_KEY: string }} ServiceBindings
 */
/**
 * The service log array, with each new entry also written to the worker's
 * console as one structured object. Workers Logs (wrangler.jsonc,
 * observability) keeps console output for its own retention period; the
 * entries hold only time, event, outcome and a hashed source (R13).
 * @extends {Array<{ time: string, event: string, outcome: string, source: string }>}
 */
export class ConsoleLogSink extends Array {
  /** @param {...{ time: string, event: string, outcome: string, source: string }} entries */
  push(...entries) {
    for (const entry of entries) console.log(entry)
    return super.push(...entries)
  }
}

/** @param {import('./do-store.js').DurableObjectStore} store @param {ServiceBindings} env */
async function buildService(store, env) {
  /** @type {unknown} */
  const epoch = JSON.parse(env.EPOCH)
  const service = new SalutantService({
    store,
    logSink: new ConsoleLogSink(),
    mailer: new ResendMailAdapter({
      apiKey: env.RESEND_API_KEY,
      from: env.MAIL_FROM
    }),
    epochSource: {
      /** @returns {Promise<unknown>} */
      read() {
        return new Promise((resolve) => {
          resolve(recordOf(epoch).value)
        })
      }
    },
    allowlist: iterableOrNull(parseBinding(env.ALLOWLIST)),
    apps: parseBinding(env.APPS),
    serviceOrigin: env.SERVICE_ORIGIN,
    codeHmacKeyBytes: fromBase64Url(env.CODE_HMAC_KEY),
    stateHmacKeyBytes: fromBase64Url(env.STATE_HMAC_KEY)
  })
  await service.ready()
  return service
}

// Durable Object class bound in wrangler.jsonc. Builds the service once
// per object instance and reuses it; each request runs through the same
// createWorker routing the local tests use, and the hourly alarm runs the
// purge on the same single build. The alarm is the platform's private
// scheduled invocation: no request route exposes the purge (R13, R6).
const PURGE_INTERVAL_MS = 3_600_000

/**
 * @typedef {import('./do-store.js').DurableStorageLike & {
 *   getAlarm(): number | null | Promise<number | null>,
 *   setAlarm(time: number): void | Promise<void>
 * }} AlarmStorage
 * @typedef {{ storage: AlarmStorage,
 *   blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>
 * }} ServiceContext
 */
/** @extends {StoreDO<ServiceBindings>} */
export class SalutantStoreDO extends StoreDO {
  /**
   * @param {ServiceContext} ctx
   * @param {ServiceBindings} env
   */
  constructor(ctx, env) {
    super(ctx, env)
    this.ctx = ctx
    /** @type {Promise<SalutantService> | null} */
    this.servicePromise = null
    /** @type {Promise<ReturnType<typeof createWorker>> | null} */
    this.workerPromise = null
    // The service log lives in the service, which does not exist when
    // its own build fails, so a failed build leaves its internal_error
    // here in the service's entry shape (R13), and the same sink the
    // service uses also writes it to the console.
    this.buildLog = new ConsoleLogSink()
    // Schedule the hourly purge once per stored object. The alarm lives
    // in the object's own storage; the getAlarm check keeps a wake from
    // overriding the alarm that is about to run (platform guidance).
    void ctx.blockConcurrencyWhile(async () => {
      if (!(await ctx.storage.getAlarm())) {
        await ctx.storage.setAlarm(Date.now() + PURGE_INTERVAL_MS)
      }
    })
  }

  service() {
    if (!this.servicePromise) {
      this.servicePromise = buildService(this.store, this.env)
      // A failed build is not cached: the next request builds again
      // (a fixed secret takes effect without an object restart).
      this.servicePromise.catch(() => {
        this.servicePromise = null
        this.workerPromise = null
      })
    }
    return this.servicePromise
  }

  /** @param {Request} request */
  async fetch(request) {
    if (!this.workerPromise) {
      this.workerPromise = this.service().then((service) =>
        createWorker(service)
      )
    }
    let worker
    try {
      worker = await this.workerPromise
    } catch {
      // The build failed (a malformed secret, an empty key): fail
      // closed with the full header set instead of throwing past the
      // Worker's routing and the R9 headers.
      this.buildLog.push({
        time: new Date().toISOString(),
        event: 'internal_error',
        outcome: 'closed',
        source: 'none'
      })
      return respond(500, { error: 'unavailable' })
    }
    return worker.fetch(request)
  }

  // Hourly housekeeping (R13, R6): deletes every record past its
  // retention. Rescheduling happens even when the purge fails, so the
  // next successful run can purge eligible records; repeated failures
  // can delay cleanup.
  async alarm() {
    try {
      const service = await this.service()
      service.purge()
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + PURGE_INTERVAL_MS)
    }
  }
}

/**
 * @typedef {{ SALUTANT_STORE: {
 *   idFromName(name: string): unknown,
 *   get(id: unknown): { fetch(request: Request): Promise<Response> }
 * } }} WorkerBindings
 */
export default {
  /** @param {Request} request @param {WorkerBindings} env */
  async fetch(request, env) {
    const stub = env.SALUTANT_STORE.get(
      env.SALUTANT_STORE.idFromName('service')
    )
    return stub.fetch(request)
  }
}

/** @param {unknown} value @returns {Iterable<unknown>} */
function iterableJson(value) {
  if (Array.isArray(value)) {
    const rows = /** @type {unknown[]} */ (value)
    return rows
  }
  throw new TypeError('JSON value is not iterable')
}

/** @param {string} value @returns {unknown} */
function parseBinding(value) {
  return JSON.parse(value)
}
/** @param {unknown} value @returns {Iterable<unknown> | null} */
function iterableOrNull(value) {
  if (value === null) return null
  return lazyJsonIterable(value)
}

/** @param {unknown} value @returns {IterableIterator<unknown>} */
function* lazyJsonIterable(value) {
  yield* iterableJson(value)
}
