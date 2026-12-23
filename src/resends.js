// Resend part of the Salutant service: code rotation on an existing
// challenge under the resend cooldown and the send budgets.
// Part of the Salutant service, moved verbatim out of
// SalutantService in service.js. Behavior is unchanged; the class keeps
// its public API and delegates here.

import { generateCode, randomId } from './crypto.js'
import {
  DAY_COUNTER_TTL_MS,
  MONTH_COUNTER_TTL_MS,
  bump,
  bumpRequest,
  codeHmacMessage,
  dayWindow,
  monthWindow,
  readCounter,
  readRecentSends,
  recordSend,
  storedFields,
  storedString,
  challengeKey,
  writeStoredField,
  foldAddress
} from './service-helpers.js'

/**
 * @param {import('./service.js').SalutantService} service
 * @param {Record<string, unknown>} body
 * @param {number} epoch
 * @param {number} now
 * @param {string} sourceHash
 * @param {(status: number, body: Record<string, unknown>, setCookie?: string | null) => Promise<Response>} respondAndRecord
 */
export async function resend(
  service,
  body,
  epoch,
  now,
  sourceHash,
  respondAndRecord
) {
  // R2: a resend gives its own challenge a new code and kills only
  // that challenge's earlier code. It reuses the slot (R8) and obeys
  // the resend cooldown.
  const address =
    typeof body.address === 'string' ? foldAddress(body.address) : ''
  const addressHash = await service._hmac(service._stateKey, `addr:${address}`)

  // R6: one synchronous step for the request counters, exactly as on
  // challenge creation. A resend is a request: it bumps the same
  // hourly source and address counters, so the request limits hold
  // across both paths. Listed and unlisted addresses - and made-up
  // resend targets - count the same way, so a limit response never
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
    service.log('resend', gate, sourceHash)
    return respondAndRecord(429, { error: gate })
  }

  const peek = service.store.transact((s) =>
    s.get(challengeKey(addressHash, String(body.resendOf)))
  )
  if (!peek || !address) {
    return respondAndRecord(200, {
      status: 'ok',
      requestId: randomId(16),
      challengeId: randomId(16)
    })
  }
  // Every awaited step finishes here, BEFORE the gate. The gate below
  // is one synchronous step with no await between check and write, so
  // concurrent resends cannot all pass the cooldown and each send
  // mail (R2, R6).
  const requestId = randomId(16)
  const code = generateCode()
  const codeHmac = await service._hmac(
    service._codeKey,
    codeHmacMessage(
      storedFields(peek).appOrigin,
      'signin',
      storedFields(peek).id,
      code
    )
  )
  // A resend naming another address finds no record, since the record
  // lives under the submitted address's prefix, and takes the generic
  // ok above. A found record always matches the submitted address.
  // Membership comes from the live allowlist, not the flag stored at
  // creation: a removed address keeps the uniform ok answer but gets
  // no mail, exactly like an unlisted one.
  const listedNow =
    (await service._listedAddress(
      storedString(storedFields(peek).addressHash)
    )) !== null
  const verdict = service.store.transact((s) => {
    const c = s.getRef(challengeKey(addressHash, String(storedFields(peek).id)))
    if (
      !c ||
      storedFields(c).state !== 'open' ||
      Number(storedFields(c).expiresAtMs) <= now ||
      storedFields(c).epoch !== epoch
    )
      return 'gone'
    if (
      now - Number(storedFields(c).lastSentAtMs) <
      service.config.resendCooldownMs
    )
      return 'cooldown'
    if (listedNow) {
      const overBudget =
        readRecentSends(s, storedFields(c).addressHash, now) >=
          service.config.sendsPerAddressPer30Minutes ||
        readCounter(s, 'sendday', dayWindow(now)) >=
          service.config.sendsPerDay ||
        readCounter(s, 'sendmonth', monthWindow(now)) >=
          service.config.sendsPerMonth
      if (overBudget) {
        // A withheld resend moves the cooldown clock exactly like an
        // accepted one (R3): identical state evolution, so an
        // immediate retry meets the same cooldown for every class.
        // The earlier code is NOT rotated - this refusal sent no
        // mail, so the owner's last delivered code stays valid.
        writeStoredField(c, 'lastSentAtMs', now)
        return 'withheld_send_limit'
      }
    }
    writeStoredField(c, 'codeHmac', codeHmac) // the earlier code is dead from this moment
    writeStoredField(c, 'lastSentAtMs', now)
    writeStoredField(c, 'requestId', requestId)
    s.set(`reservation:${requestId}`, {
      requestId,
      challengeId: storedFields(c).id,
      addressHash: storedFields(c).addressHash,
      createdAtMs: now,
      epoch,
      outcome: 'pending'
    })
    if (listedNow) {
      recordSend(
        s,
        storedFields(c).addressHash,
        service.config.addressStateTtlMs,
        now
      )
      bump(s, 'sendday', dayWindow(now), DAY_COUNTER_TTL_MS, now)
      bump(s, 'sendmonth', monthWindow(now), MONTH_COUNTER_TTL_MS, now)
    }
    return 'accepted'
  })
  if (verdict === 'cooldown') {
    // The cooldown is class-uniform (it keys on the challenge's own
    // last-sent time, bumped for every accepted challenge), so a 429
    // here reveals no membership.
    service.log('resend', verdict, sourceHash)
    // Record the refusal too: a keyed duplicate must resolve with it,
    // not wait on a response that never settles (R5).
    return respondAndRecord(429, { error: verdict })
  }
  if (verdict === 'withheld_send_limit') {
    // Budget refusals use the same uniform withheld path as challenge
    // creation (R3): the per-address send counter only moves for
    // listed addresses, so a 429 here would be a membership oracle.
    service.log('resend', verdict, sourceHash)
    return respondAndRecord(200, {
      status: 'ok',
      requestId: randomId(16),
      challengeId: storedFields(peek).id
    })
  }
  if (verdict === 'gone') {
    return respondAndRecord(200, {
      status: 'ok',
      requestId: randomId(16),
      challengeId: storedFields(peek).id
    })
  }
  if (listedNow) {
    service._trackSend(requestId, address, code, 'resend')
  } else {
    service.logMail('resend', 'withheld_before_provider')
  }
  service.log('resend', 'accepted', sourceHash)
  return respondAndRecord(200, {
    status: 'ok',
    requestId,
    challengeId: storedFields(peek).id
  })
}
