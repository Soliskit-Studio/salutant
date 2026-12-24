// Shared helpers for the Salutant service parts: stored-record views,
// rolling counters, request readers and the generic refusal shape. Moved
// verbatim out of service.js; behavior is unchanged.

import { randomId } from './crypto.js'

/**
 * @typedef {{ status: number, body: Record<string, unknown>, setCookie?: string | null, sealedCookie?: string | null, createdAtMs?: number }} ReplayRecord
 * @typedef {{ owner: Request, promise: Promise<ReplayRecord>, settle: (recorded: ReplayRecord) => void }} InflightRequest
 */

/**
 * @typedef {object} ServiceStore
 * @property {(key: unknown) => unknown} get
 * @property {(key: unknown) => unknown} getRef
 * @property {(key: unknown, value: unknown) => void} set
 * @property {(key: unknown) => void} delete
 * @property {(prefix: string) => unknown[]} keysWithPrefix
 * @property {<T>(fn: (store: ServiceStore) => T) => T} transact
 * @typedef {{ send(message: {requestId: string, to: string, subject: string, text: string}): Promise<import('./mail-resend.js').SendResult>, reconcile(requestId: string): Promise<import('./mail-resend.js').ReconcileResult> }} ServiceMailer
 */

// How long the daily and monthly send totals are kept: two days and 32 days.
export const DAY_COUNTER_TTL_MS = 2 * 24 * 3_600_000
export const MONTH_COUNTER_TTL_MS = 32 * 24 * 3_600_000

/**
 * Groups one network under one source key: an IPv4-mapped IPv6 address
 * counts as its IPv4 address, and any other IPv6 address counts as its
 * /64 prefix, because one client usually controls the whole prefix.
 * @param {string} ip
 */
export function sourceKey(ip) {
  const text = ip.toLowerCase()
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text)
  if (mapped?.[1] !== undefined) return mapped[1]
  if (!text.includes(':')) return ip
  /** @param {string} part @returns {string[]} */
  const groupsOf = (part) => (part === '' ? [] : part.split(':'))
  const gap = text.indexOf('::')
  const front = groupsOf(gap < 0 ? text : text.slice(0, gap))
  const back = gap < 0 ? [] : groupsOf(text.slice(gap + 2))
  /** @type {string[]} */
  const fill =
    gap < 0
      ? []
      : new Array(Math.max(0, 8 - front.length - back.length)).fill('0')
  const groups = [...front, ...fill, ...back]
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g)))
    return ip
  return `${groups
    .slice(0, 4)
    .map((g) => g.padStart(4, '0'))
    .join(':')}::/64`
}

/** @param {Request} request */
export function sourceOf(request) {
  // R6: the source address comes from the host's trusted header, never
  // a client-supplied one.
  const ip = request.headers.get('cf-connecting-ip')
  return ip === null ? 'unknown' : sourceKey(ip)
}

/**
 * @param {import('./service.js').SalutantService} service
 * @param {Request} request
 * @returns {Promise<{ tooBig?: true, bad?: true, body?: unknown }>}
 */
export async function jsonBody(service, request) {
  // R6: request bodies are bounded. Read with a hard cap.
  const stream = request.body
  if (stream === null) throw new TypeError('request has no body')
  const reader = stream.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > service.config.bodyLimitBytes) return { tooBig: true }
    chunks.push(value)
  }
  /** @type {unknown} */
  let body
  try {
    body = JSON.parse(new TextDecoder().decode(concatBytes(chunks)))
  } catch {
    return { bad: true }
  }
  return { body }
}

/**
 * @param {unknown} appOrigin
 * @param {string} purpose
 * @param {unknown} challengeId
 * @param {string} code
 */
export function codeHmacMessage(appOrigin, purpose, challengeId, code) {
  return `${String(appOrigin)}|${purpose}|${String(challengeId)}|${code}`
}

/** @param {string} challengeId */
export function cookieNameFragment(challengeId) {
  return challengeId.replaceAll('-', '_')
}

// The cookie that binds a challenge to the browser that asked. It dies
// with the code, 30 minutes after the original request, and every answer
// to a create sends it the same way (R3).
/** @param {string} challengeId @param {string} binding */
export function bindingCookie(challengeId, binding) {
  return `sb_${cookieNameFragment(challengeId)}=${binding}; Path=/v1/challenges/${encodeURIComponent(challengeId)}/verify; Secure; HttpOnly; SameSite=Strict; Max-Age=1800`
}

// Addresses compare case-insensitively: mail domains are
// case-insensitive and providers treat the local part
// case-insensitively in practice, so a case variation of a listed
// address is the same address. The typed and configured forms fold
// before any check, hash or storage, so one canonical form flows
// everywhere.
// Only UUID shaped keys up to 64 characters are recorded; any other
// Idempotency-Key is ignored, so a padded or made-up key cannot claim a
// store row. The start page sends crypto.randomUUID(), so the check
// costs it nothing.
/** @param {unknown} key */
export function isIdemKey(key) {
  return (
    typeof key === 'string' &&
    key.length <= 64 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)
  )
}

/** @param {string} address */
export function foldAddress(address) {
  return address.trim().toLowerCase()
}

// Each challenge record lives under its own address's prefix, so the
// active-challenge cap reads only that address's records instead of
// every stored challenge.
/**
 * @param {string} addressHash
 * @param {string} challengeId
 */
export function challengeKey(addressHash, challengeId) {
  return `challenge:${addressHash}:${challengeId}`
}

// The generic refusal: random stand-in ids and a binding-shaped cookie,
// indistinguishable from an acceptance on the wire (R3). The ids name
// no record and the cookie binds nothing.
/**
 * @param {(status: number, body: Record<string, unknown>, setCookie?: string | null) => Promise<Response>} respondAndRecord
 */
export function withheldChallenge(respondAndRecord) {
  const requestId = randomId(16)
  const challengeId = randomId(16)
  const binding = randomId(24)
  const setCookie = bindingCookie(challengeId, binding)
  return respondAndRecord(
    200,
    { status: 'ok', requestId, challengeId },
    setCookie
  )
}

/**
 * Field view of a parsed JSON body. Objects and arrays are returned as
 * they are; primitives have no fields, as before.
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
export function fieldsOf(value) {
  if (typeof value !== 'object' || value === null) return {}
  return /** @type {Record<string, unknown>} */ (value)
}

/** @param {Uint8Array[]} chunks */
export function concatBytes(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.byteLength
  }
  return out
}

// Rolling send reservations cover (now - 30 minutes, now]. Creates and
// resends check and record in the same synchronous transaction. Failed or
// uncertain sends still consume quota; refusals never add a timestamp.
const SEND_WINDOW_MS = 30 * 60_000
/**
 * @param {ServiceStore} s
 * @param {unknown} addressHash
 * @param {number} now
 */
function recentSends(s, addressHash, now) {
  const record = s.getRef(`counter:sendaddr:${String(addressHash)}:rolling`)
  const timestamps =
    record === null || record === undefined
      ? []
      : (storedFields(record).timestamps ?? [])
  if (!Array.isArray(timestamps))
    throw new TypeError('stored timestamps do not provide filter')
  const values = /** @type {unknown[]} */ (timestamps)
  return values.filter((time) => Number(time) > now - SEND_WINDOW_MS)
}
/**
 * @param {ServiceStore} s
 * @param {unknown} addressHash
 * @param {number} now
 */
export function readRecentSends(s, addressHash, now) {
  return recentSends(s, addressHash, now).length
}
/**
 * @param {ServiceStore} s
 * @param {unknown} addressHash
 * @param {number} ttlMs
 * @param {number} now
 */
export function recordSend(s, addressHash, ttlMs, now) {
  const timestamps = recentSends(s, addressHash, now)
  timestamps.push(now)
  s.set(`counter:sendaddr:${String(addressHash)}:rolling`, {
    timestamps,
    expiresAtMs: now + ttlMs
  })
}
// Rolling request counters cover (now - 1 hour, now]. Challenges and
// resends check and bump in the same synchronous transaction, so a burst
// that crosses a clock hour still counts toward the same hourly limit.
const REQUEST_WINDOW_MS = 3_600_000
/**
 * @param {ServiceStore} s
 * @param {string} kind
 * @param {unknown} hash
 * @param {number} now
 */
function recentRequests(s, kind, hash, now) {
  const record = s.getRef(`counter:${kind}:${String(hash)}:rolling`)
  const timestamps =
    record === null || record === undefined
      ? []
      : (storedFields(record).timestamps ?? [])
  if (!Array.isArray(timestamps))
    throw new TypeError('stored timestamps do not provide filter')
  const values = /** @type {unknown[]} */ (timestamps)
  return values.filter((time) => Number(time) > now - REQUEST_WINDOW_MS)
}
/**
 * @param {ServiceStore} s
 * @param {string} kind
 * @param {unknown} hash
 * @param {number} ttlMs
 * @param {number} now
 * @param {number} limit The most requests allowed in the window.
 * @returns {number} The count in the window, at most limit + 1
 */
export function bumpRequest(s, kind, hash, ttlMs, now, limit) {
  // Only the newest limit + 1 timestamps are kept: the answer is whether
  // the count passes the limit, so older ones never change it, and a flood
  // from one source cannot grow the stored record.
  const timestamps = recentRequests(s, kind, hash, now).slice(-limit)
  timestamps.push(now)
  s.set(`counter:${kind}:${String(hash)}:rolling`, {
    timestamps,
    expiresAtMs: now + ttlMs
  })
  return timestamps.length
}
/** @param {number} now */
export function dayWindow(now) {
  return `d:${new Date(now).toISOString().slice(0, 10)}`
}
/** @param {number} now */
export function monthWindow(now) {
  return `m:${new Date(now).toISOString().slice(0, 7)}`
}

// Counter records carry their own expiry, so address-linked state never
// outlives its window while the plain day and month totals live to the
// end of their period (R6).
/**
 * @param {ServiceStore} s
 * @param {string} kind
 * @param {string} window
 * @param {number} ttlMs
 * @param {number} now
 */
export function bump(s, kind, window, ttlMs, now) {
  const key = `counter:${kind}:${window}`
  const rec = s.getRef(key) ?? { count: 0, expiresAtMs: now + ttlMs }
  writeStoredField(rec, 'count', addStoredNumber(storedFields(rec).count, 1))
  s.set(key, rec)
  return Number(storedFields(rec).count)
}

/**
 * @param {ServiceStore} s
 * @param {string} kind
 * @param {string} window
 */
export function readCounter(s, kind, window) {
  const record = s.getRef(`counter:${kind}:${window}`)
  return record === null || record === undefined
    ? 0
    : Number(storedFields(record).count ?? 0)
}

/**
 * A safe integer is a number; the second check excludes negative epochs.
 * @param {unknown} value
 * @returns {value is number}
 */
export function isEpoch(value) {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

/** @param {unknown} value */
export function storedFields(value) {
  if (value === null || value === undefined)
    throw new TypeError('stored value has no members')
  /** @type {unknown} */
  const boxed = Object(value)
  return /** @type {Record<string, unknown>} */ (boxed)
}
/** @param {unknown} target @param {string} key @param {unknown} value */
export function writeStoredField(target, key, value) {
  if (typeof target !== 'object')
    throw new TypeError('stored value cannot be written')
  const fields = /** @type {Record<string, unknown>} */ (target)
  fields[key] = value
}
/** @param {unknown} value */
export function storedString(value) {
  if (typeof value !== 'string')
    throw new TypeError('stored value is not a string')
  return value
}
/** @param {unknown} value @param {number} amount */
export function addStoredNumber(value, amount) {
  if (typeof value === 'object' && value !== null)
    throw new TypeError('stored additive operand is not a scalar')
  if (typeof value === 'string') return value + String(amount)
  return Number(value) + amount
}
/** @param {unknown} apps */
export function configuredApps(apps) {
  if (!Array.isArray(apps))
    throw new TypeError('configured apps are not an array')
  return /** @type {unknown[]} */ (apps)
}
/** @param {unknown} app */
export function configuredAppOrigin(app) {
  return storedFields(app).origin
}

/** @param {unknown} value */
export function replayBody(value) {
  if (value === null || value === undefined) return value
  if (typeof value === 'object')
    return /** @type {Record<string, unknown>} */ (value)
  switch (typeof value) {
    case 'string':
    case 'number':
    case 'boolean':
    case 'bigint':
      return String(value)
    default:
      throw new TypeError('stored response body is not a JSON value')
  }
}
