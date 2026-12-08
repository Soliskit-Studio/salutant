// Stub app. Stands in for a connected app: it registers an exact origin
// and callback, starts sign-ins, redeems the short code the browser
// brings back, and owns sessions. Salutant never sees sessions; this app
// never sees challenges. No real app is touched.

import { randomId, sha256Base64Url } from './crypto.js'

/**
 * @typedef {{ sessionId: string, sub: string, epoch: number,
 *   createdAtMs: number }} StubSessionRecord
 * @typedef {{ pageUrl: string, stateId: string, cookieValue: string,
 *   setCookie: string }} StubStartResult
 * @typedef {{ status: number, body: unknown }} StubRedeemReply
 * @typedef {{ status: 401, body: { error: string } }
 *   | { status: 200, body: { sessionId: string, sub: string },
 *       setCookie: string }} StubCallbackResult
 */

export class StubApp {
  /**
   * @param {{ origin: string, callbackPath?: string,
   *   serviceOrigin: string,
   *   redeem: (request: { code: string, verifier: string,
   *     appOrigin: string }) => Promise<StubRedeemReply>,
   *   store: import('./storage.js').MemoryStore,
   *   clock?: () => number }} options
   */
  constructor({
    origin, // exact origin, e.g. https://app.example.test
    callbackPath = '/auth/callback',
    serviceOrigin, // the service the person is sent to
    redeem, // one server-to-server call to POST /v1/redeem
    store, // MemoryStore for sessions
    clock = () => Date.now()
  }) {
    this.origin = origin
    this.callbackUrl = origin + callbackPath
    this.serviceOrigin = serviceOrigin
    this.redeem = redeem
    this.store = store
    this.clock = clock
  }

  // Step 1: the person opens the app's sign-in page (top-level GET). The
  // app makes a new secret, keeps it only in a host-only, Secure,
  // HttpOnly, SameSite=Lax cookie, and sends the person to the service's
  // code page with the secret's SHA-256 as the state. The app stores
  // nothing for a sign-in that is not finished.
  /** @returns {Promise<StubStartResult>} */
  async startSignIn() {
    const cookieValue = randomId(32)
    const stateId = await sha256Base64Url(cookieValue)
    return {
      pageUrl: `${this.serviceOrigin}/?app=${encodeURIComponent(this.origin)}&state=${encodeURIComponent(stateId)}`,
      stateId,
      cookieValue,
      setCookie: `pre=${cookieValue}; Path=/; Secure; HttpOnly; SameSite=Lax`
    }
  }

  // Step 2: the callback, a top-level GET that carries the short code and
  // the SameSite=Lax cookie. The app sends both to the service. Only the
  // browser that started this sign-in holds the secret, so a link started
  // by someone else finds no matching cookie here and gets no session.
  /**
   * @param {string | null | undefined} code
   * @param {string | null | undefined} cookieHeader
   * @returns {Promise<StubCallbackResult>}
   */
  async handleCallback(code, cookieHeader) {
    const verifier = cookieHeader?.match(/(?:^|;\s*)pre=([^;]+)/)?.[1]
    if (!code || !verifier)
      return { status: 401, body: { error: 'no_session' } }
    const reply = await this.redeem({
      code,
      verifier,
      appOrigin: this.origin
    })
    const claims = reply.status === 200 ? reply.body : null
    if (
      typeof claims !== 'object' ||
      claims === null ||
      !('sub' in claims) ||
      typeof claims.sub !== 'string' ||
      !('epoch' in claims) ||
      typeof claims.epoch !== 'number'
    )
      return { status: 401, body: { error: 'no_verified_signin' } }
    const sessionId = randomId(24)
    this.store.transact((s) => {
      s.set(`session:${sessionId}`, {
        sessionId,
        sub: claims.sub,
        epoch: claims.epoch,
        createdAtMs: this.clock()
      })
    })
    return {
      status: 200,
      body: { sessionId, sub: claims.sub },
      setCookie: `sess=${sessionId}; Path=/; Secure; HttpOnly; SameSite=Lax`
    }
  }

  // R12/R14: when the epoch is raised the app drops sessions issued
  // before the new epoch.
  /** @param {number} epoch */
  dropSessionsBefore(epoch) {
    this.store.transact((s) => {
      for (const k of s.keysWithPrefix('session:')) {
        const session = /** @type {Record<string, unknown>} */ (s.getRef(k))
        if (Number(session.epoch) < epoch) s.delete(k)
      }
    })
  }

  /** @param {string} sessionId */
  sessionExists(sessionId) {
    return (
      this.store.transact((s) => s.get(`session:${sessionId}`)) !== undefined
    )
  }
}
