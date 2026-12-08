// Cryptographic primitives for the mock service.
// Everything uses Web Crypto so the same code runs in Node.js (tests)
// and in Cloudflare Workers. No dependencies, no secrets in the repo:
// in production the HMAC keys are service secrets.

const subtle = globalThis.crypto.subtle

/** @param {Uint8Array} bytes */
export function toBase64Url(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

/** @param {string} text */
export function fromBase64Url(text) {
  const b64 = text.replaceAll('-', '+').replaceAll('_', '/')
  const s = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}

const te = new TextEncoder()

// Six-digit code from the platform's cryptographically secure random
// source (R2), with rejection sampling so every code is equally likely.
export function generateCode() {
  const limit = 4_294_000_000 // largest multiple of 1,000,000 below 2^32
  const buf = new Uint32Array(1)
  for (;;) {
    globalThis.crypto.getRandomValues(buf)
    if (buf[0] < limit) return String(buf[0] % 1_000_000).padStart(6, '0')
  }
}

export function randomId(byteCount = 16) {
  const bytes = new Uint8Array(byteCount)
  globalThis.crypto.getRandomValues(bytes)
  return toBase64Url(bytes)
}

// Constant-time comparison over equal-length byte strings (R2, E11).
/**
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 */
export function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
  return diff === 0
}

/** @param {BufferSource} keyBytes */
export async function importAesGcmKey(keyBytes) {
  return subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt'
  ])
}

// Sealed text, so the store never holds a usable binding value; a replay
// opens it because it must carry the original cookie (R2, R5).
/**
 * @param {CryptoKey} key
 * @param {string} text
 */
export async function sealText(key, text) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const sealed = new Uint8Array(
    await subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(text))
  )
  return `${toBase64Url(iv)}.${toBase64Url(sealed)}`
}

/**
 * @param {CryptoKey} key
 * @param {string} sealed
 */
export async function openText(key, sealed) {
  const dot = sealed.indexOf('.')
  const plain = await subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(sealed.slice(0, dot)) },
    key,
    fromBase64Url(sealed.slice(dot + 1))
  )
  return new TextDecoder().decode(plain)
}

/** @param {BufferSource} keyBytes */
export async function importHmacKey(keyBytes) {
  return subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
}

/**
 * @param {CryptoKey} key
 * @param {string} message
 */
export async function hmacSha256(key, message) {
  return new Uint8Array(await subtle.sign('HMAC', key, te.encode(message)))
}

// SHA-256 of a text, as base64url. The app keeps a secret in its own
// cookie and sends only this hash to the service; redeeming a code
// needs the secret that hashes to it (R16).
/** @param {string} text */
export async function sha256Base64Url(text) {
  return toBase64Url(
    new Uint8Array(await subtle.digest('SHA-256', te.encode(text)))
  )
}

// A record view of parsed JSON for reading named members. null throws a
// TypeError, as reading a member of null did. A non-null primitive has no
// own members, so it maps to {} and every named read is undefined, as it
// was for a primitive (for ordinary, unmodified primitive prototypes).
// Objects and arrays are returned as they are; their members stay unknown.
/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
export function recordOf(value) {
  if (value === null) throw new TypeError('JSON value is null')
  if (typeof value !== 'object') return {}
  return /** @type {Record<string, unknown>} */ (value)
}
