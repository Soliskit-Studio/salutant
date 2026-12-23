// Challenge part of the Salutant service: POST /v1/challenges creation,
// idempotency single-flight and the gated challenge write.
// Part of the Salutant service, moved verbatim out of
// SalutantService in service.js. Behavior is unchanged; the class keeps
// its public API and delegates here.

import { respond } from './headers.js'
import { generateCode, randomId, openText, sealText } from './crypto.js'
import {
  DAY_COUNTER_TTL_MS,
  MONTH_COUNTER_TTL_MS,
  bump,
  bumpRequest,
  codeHmacMessage,
  configuredAppOrigin,
  configuredApps,
  cookieNameFragment,
  dayWindow,
  fieldsOf,
  jsonBody,
  monthWindow,
  readCounter,
  readRecentSends,
  recordSend,
  replayBody,
  sourceOf,
  storedFields,
  withheldChallenge,
  writeStoredField,
  challengeKey,
  foldAddress,
  isIdemKey
} from './service-helpers.js'
import { resend } from './resends.js'

// A sign-in state id is a SHA-256 digest in base64url: 43 characters. Anything
// else is refused at the start, so no stored state can fail to decode later.
const STATE_ID_RE = /^[A-Za-z0-9_-]{43}$/

// POST /v1/challenges
//
// Body: { address, appOrigin, stateId } to start a challenge, or
// { resendOf, address } to resend on an existing challenge. R3: the
// response for an allowed and an unlisted address is byte-identical
// apart from the request id, and never waits on the mail provider.
/**
 * @param {import('./service.js').SalutantService} service
 * @param {Request} request
 */
export async function createChallenge(service, request) {
  try {
    return await createChallengeBody(service, request)
  } catch (err) {
    // An entry this request registered must not outlive it: a same-key
    // retry would wait on it forever (R5). Settle waiters with the same
    // closed answer a thrown request gets, record nothing, and rethrow.
    const key = request.headers.get('idempotency-key')
    const flying = service._inflight.get(key)
    if (flying && flying.owner === request) {
      service._inflight.delete(key)
      flying.settle({
        status: 500,
        body: { error: 'unavailable' },
        setCookie: null
      })
    }
    throw err
  }
}

/**
 * @param {import('./service.js').SalutantService} service
 * @param {Request} request
 */
async function createChallengeBody(service, request) {
  const epoch = await service._epochOrClosed() // closed if unreadable
  const { tooBig, bad, body } = await jsonBody(service, request)
  if (tooBig || bad) return respond(400, { error: 'bad_request' })

  const sourceHash = await service._hmac(
    service._stateKey,
    `source:${sourceOf(request)}`
  )

  // Idempotency: a double-click is one request (R5). Concurrent
  // duplicates join the in-flight response; later duplicates get the
  // recorded response. Neither does new work or sends new mail.
  // Only UUID shaped keys up to 64 characters claim an idempotency
  // row; any other key is ignored and the request just runs.
  const idemKey = isIdemKey(request.headers.get('idempotency-key'))
    ? request.headers.get('idempotency-key')
    : null
  /** @param {unknown} recorded */
  const replay = async (recorded) => {
    const r = respond(
      storedFields(recorded).status === undefined
        ? undefined
        : Number(storedFields(recorded).status),
      replayBody(storedFields(recorded).body)
    )
    // The replay must carry the original binding cookie, or a
    // fresh-browser retry could never verify the challenge it
    // already paid for (R2, R5). Storage holds it sealed, never as a
    // usable value.
    if (storedFields(recorded).sealedCookie)
      r.headers.append(
        'set-cookie',
        await openText(
          service._sealKey,
          String(storedFields(recorded).sealedCookie)
        )
      )
    else if (storedFields(recorded).setCookie)
      r.headers.append('set-cookie', String(storedFields(recorded).setCookie))
    return r
  }
  if (idemKey) {
    const seen = service.store.transact((s) => s.get(`idem:${idemKey}`))
    if (seen) {
      service.log('challenge', 'duplicate', sourceHash)
      return replay(seen)
    }
    const flying = service._inflight.get(idemKey)
    if (flying) {
      service.log('challenge', 'duplicate', sourceHash)
      return replay(await flying.promise)
    }
  }
  /** @type {((recorded: import('./service-helpers.js').ReplayRecord) => void) | null} */
  let markDone = null
  if (idemKey) {
    /** @type {PromiseWithResolvers<import('./service-helpers.js').ReplayRecord>} */
    const { promise, resolve } = Promise.withResolvers()
    markDone = resolve
    service._inflight.set(idemKey, {
      promise,
      settle: resolve,
      owner: request
    })
  }
  /**
   * @param {number} status
   * @param {Record<string, unknown>} respBody
   * @param {string | null} [setCookie]
   */
  const respondAndRecord = async (
    status,
    respBody,
    /** @type {string | null} */ setCookie = null
  ) => {
    if (idemKey) {
      /** @type {import('./service-helpers.js').ReplayRecord} */
      const recorded = {
        status,
        body: respBody,
        sealedCookie: setCookie
          ? await sealText(service._sealKey, setCookie)
          : null,
        createdAtMs: service.clock()
      }
      // A 400 has no side effect to protect, so it is not recorded.
      if (status !== 400)
        service.store.transact((s) => {
          s.set(`idem:${idemKey}`, recorded)
        })
      markDone?.(recorded)
      service._inflight.delete(idemKey)
    }
    const r = respond(status, respBody)
    if (setCookie) r.headers.append('set-cookie', setCookie)
    return r
  }

  const now = service.clock()
  if (body === null) throw new TypeError('request body is null')
  const fields = fieldsOf(body)
  if (fields.resendOf) {
    return resend(service, fields, epoch, now, sourceHash, respondAndRecord)
  }

  const address =
    typeof fields.address === 'string' ? foldAddress(fields.address) : ''
  const app = configuredApps(service.apps).find(
    (app) => configuredAppOrigin(app) === fields.appOrigin
  )
  if (
    !address ||
    !app ||
    typeof fields.stateId !== 'string' ||
    !STATE_ID_RE.test(fields.stateId)
  ) {
    service.log('challenge', 'rejected_request', sourceHash)
    return respondAndRecord(400, { error: 'bad_request' })
  }
  const listed = service.allowlist.has(address)
  const challengeId = randomId(16)
  const requestId = randomId(16)
  const code = generateCode()
  const binding = randomId(24)
  // Every awaited step (keyed hashes) finishes here, BEFORE the gate.
  // The gate below is then one synchronous step with no await between
  // check and write, so concurrent requests cannot interleave between
  // the cap check and the reservation (R6, R8).
  const [addressHash, codeHmac, bindingHmac] = await Promise.all([
    service._hmac(service._stateKey, `addr:${address}`),
    service._hmac(
      service._codeKey,
      codeHmacMessage(storedFields(app).origin, 'signin', challengeId, code)
    ),
    service._hmac(service._codeKey, `binding:${challengeId}:${binding}`)
  ])

  // R6: one synchronous step for the request counters. Listed and
  // unlisted addresses count the same way, so a limit response never
  // reveals an allowed address (R3).
  const gate = service.store.transact((s) => {
    if (
      bumpRequest(
        s,
        'reqsrc',
        sourceHash,
        service.config.addressStateTtlMs,
        now,
        service.config.requestsPerSourcePerHour
      ) > service.config.requestsPerSourcePerHour
    )
      return 'rate_limited'
    if (
      bumpRequest(
        s,
        'reqaddr',
        addressHash,
        service.config.addressStateTtlMs,
        now,
        service.config.requestsPerAddressPerHour
      ) > service.config.requestsPerAddressPerHour
    )
      return 'rate_limited'
    return null
  })
  if (gate) {
    service.log('challenge', gate, sourceHash)
    return respondAndRecord(429, { error: 'rate_limited' })
  }

  // R8 + R6 in ONE synchronous step: the active-challenge cap, the
  // send budgets, the challenge write, the reservation write and the
  // counter bumps. No await inside, so no concurrent request can slip
  // between the checks and the writes. Every refusal verdict maps to the
  // identical generic response below (R3): a 429 here would reveal
  // that the address is on the list, because an unlisted address
  // never bumps its send counter.
  const verdict = service.store.transact((s) => {
    const openCount = s
      // Only this address's prefix: every stored challenge used to be
      // read here, which grew without bound as records piled up.
      .keysWithPrefix(`challenge:${addressHash}:`)
      // A plain read: getRef would mark every stored challenge changed
      // and rewrite each one on commit.
      .map((k) => s.get(k))
      .filter(
        (c) =>
          storedFields(c).addressHash === addressHash &&
          storedFields(c).state === 'open' &&
          Number(storedFields(c).expiresAtMs) > now
      ).length
    if (openCount >= service.config.activeChallengesPerAddress)
      return 'withheld_cap'
    const overBudget =
      readRecentSends(s, addressHash, now) >=
        service.config.sendsPerAddressPer30Minutes ||
      readCounter(s, 'sendday', dayWindow(now)) >= service.config.sendsPerDay ||
      readCounter(s, 'sendmonth', monthWindow(now)) >=
        service.config.sendsPerMonth
    if (overBudget) {
      // R3: a budget refusal does the SAME storage work as an
      // unlisted acceptance (challenge + reservation, real ids, real
      // binding) so resends and cooldowns evolve identically for
      // every class. The reservation outcome 'withheld' can never be
      // delivered, so verify always rejects it (R5), and no send
      // budget is touched because no mail goes out.
      s.set(challengeKey(addressHash, challengeId), {
        id: challengeId,
        addressHash,
        appOrigin: storedFields(app).origin,
        stateId: fields.stateId,
        purpose: 'signin',
        codeHmac,
        bindingHmac,
        attempts: 0,
        state: 'open',
        epoch,
        createdAtMs: now,
        expiresAtMs: now + service.config.codeTtlMs,
        lastSentAtMs: now,
        listed,
        redeemId: null,
        requestId
      })
      s.set(`reservation:${requestId}`, {
        requestId,
        challengeId,
        addressHash,
        createdAtMs: now,
        epoch,
        outcome: 'withheld'
      })
      return 'withheld_send_limit'
    }
    // Durable reservation, written in the same step as the
    // check (R5). Only after it exists may the adapter run. The
    // record carries the epoch (R14) and only keyed hashes of the
    // address (R2, R6); the address itself is never stored.
    s.set(challengeKey(addressHash, challengeId), {
      id: challengeId,
      addressHash,
      appOrigin: storedFields(app).origin,
      stateId: fields.stateId,
      purpose: 'signin',
      codeHmac,
      bindingHmac,
      attempts: 0,
      state: 'open',
      epoch,
      createdAtMs: now,
      expiresAtMs: now + service.config.codeTtlMs,
      lastSentAtMs: now,
      listed,
      redeemId: null,
      requestId
    })
    s.set(`reservation:${requestId}`, {
      requestId,
      challengeId,
      addressHash,
      createdAtMs: now,
      epoch,
      outcome: 'pending'
    })
    if (listed) {
      recordSend(s, addressHash, service.config.addressStateTtlMs, now)
      bump(s, 'sendday', dayWindow(now), DAY_COUNTER_TTL_MS, now)
      bump(s, 'sendmonth', monthWindow(now), MONTH_COUNTER_TTL_MS, now)
    }
    return 'accepted'
  })
  if (verdict === 'withheld_cap') {
    // The cap refusal is class-uniform (every address hits it with
    // full slots), so stand-in ids and a stand-in cookie reveal
    // nothing; no record exists to bind.
    service.log('challenge', verdict, sourceHash)
    return withheldChallenge(respondAndRecord)
  }
  if (verdict === 'withheld_send_limit') {
    // Budget refusal: the record exists (written in the gate above),
    // so answer with its real ids and real binding cookie - on the
    // wire this is indistinguishable from an acceptance (R3).
    service.log('challenge', verdict, sourceHash)
    const refusedCookie = `sb_${cookieNameFragment(challengeId)}=${binding}; Path=/v1/challenges/${encodeURIComponent(challengeId)}/verify; Secure; HttpOnly; SameSite=Strict; Max-Age=1800`
    return respondAndRecord(
      200,
      { status: 'ok', requestId, challengeId },
      refusedCookie
    )
  }

  // The response never waits on the mail provider (R3); the send runs
  // after the reservation is durable and its result is recorded after.
  // An unlisted address costs no mail quota (R8) but gets the same
  // response and does the same storage work (R3).
  if (listed) {
    service._trackSend(requestId, address, code, 'challenge')
  } else {
    service.store.transact((s) => {
      const r = s.getRef(`reservation:${requestId}`)
      if (r) writeStoredField(r, 'outcome', 'withheld_unlisted')
    })
    service.logMail('challenge', 'withheld_before_provider')
  }
  service.log('challenge', 'accepted', sourceHash)

  // Bind the challenge to the browser that asked (R2 proposal): a
  // random value held only in that browser. Host-only, Secure,
  // HttpOnly, SameSite Strict, path-scoped to this challenge's verify
  // route. Same-origin first-party, so no third-party cookie is
  // needed (R16).
  // The binding cookie dies with the code: a code lives 30 minutes
  // from the original request, so Max-Age is 1800 seconds.
  const setCookie = `sb_${cookieNameFragment(challengeId)}=${binding}; Path=/v1/challenges/${encodeURIComponent(challengeId)}/verify; Secure; HttpOnly; SameSite=Strict; Max-Age=1800`
  return respondAndRecord(
    200,
    { status: 'ok', requestId, challengeId },
    setCookie
  )
}
