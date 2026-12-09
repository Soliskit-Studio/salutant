// Verification part of the Salutant service: POST
// /v1/challenges/{id}/verify, POST /v1/redeem and the epoch endpoint.
// Part of the Salutant service, moved verbatim out of
// SalutantService in service.js. Behavior is unchanged; the class keeps
// its public API and delegates here.

import { respond } from './headers.js'
import {
  fromBase64Url,
  randomId,
  sha256Base64Url,
  timingSafeEqual
} from './crypto.js'
import {
  addStoredNumber,
  bump,
  codeHmacMessage,
  configuredAppOrigin,
  configuredApps,
  cookieNameFragment,
  dayWindow,
  fieldsOf,
  jsonBody,
  readCounter,
  sourceOf,
  storedFields,
  storedString,
  writeStoredField,
  challengeKey,
  foldAddress
} from './service-helpers.js'

const GENERIC_VERIFY_ERROR = 'invalid_or_expired_code'

// The daily wrong-guess count of one address, kept under the keyed hash the
// challenge holds, so a listed and an unlisted address are counted the same
// way (R3) and the record is purged with the other address-linked state.
/** @param {unknown} c a challenge record */
function wrongKind(c) {
  return `wrong:${storedString(storedFields(c).addressHash)}`
}

// POST /v1/challenges/{id}/verify   body: { code, address }
//
// One synchronous transaction does the whole state change: load,
// check, compare, and either consume or count a wrong try, with no wait in between.
// A rejected challenge or code gives one generic error (R2).
/**
 * A stored state that cannot be decoded is a mismatch, never an error, so
 * redeem answers 400 and not 500.
 * @param {string} verifierHash
 * @param {string} stored
 */
function sameState(verifierHash, stored) {
  try {
    return timingSafeEqual(fromBase64Url(verifierHash), fromBase64Url(stored))
  } catch {
    return false
  }
}

/**
 * @param {import('./service.js').SalutantService} service
 * @param {Request} request
 * @param {string} challengeId
 */
export async function verify(service, request, challengeId) {
  const epoch = await service._epochOrClosed()
  const { tooBig, bad, body } = await jsonBody(service, request)
  if (tooBig || bad) return respond(400, { error: 'bad_request' })
  const sourceHash = await service._hmac(
    service._stateKey,
    `source:${sourceOf(request)}`
  )
  const now = service.clock()

  if (body === null) throw new TypeError('request body is null')
  const fields = fieldsOf(body)
  const address =
    typeof fields.address === 'string' ? foldAddress(fields.address) : ''
  const code = typeof fields.code === 'string' ? fields.code : ''
  const addressHash = await service._hmac(service._stateKey, `addr:${address}`)
  // Read-only step to learn the record's app origin so the keyed hash
  // of the submitted code can be computed outside the transaction.
  // The transaction below re-checks everything, so nothing here is
  // trusted. The record lives under the submitted address's prefix, so
  // a challenge made for another address reads as absent, exactly like
  // a challenge that was never made.
  const peek = service.store.transact((s) =>
    s.get(challengeKey(addressHash, challengeId))
  )
  const appOrigin =
    peek === null || peek === undefined
      ? 'none'
      : (storedFields(peek).appOrigin ?? 'none')
  const cookiePrefix = `sb_${cookieNameFragment(challengeId)}=`
  const cookie = (request.headers.get('cookie') ?? '')
    .split(';')
    .map((part) => part.trimStart())
    .find(
      (part) =>
        part.startsWith(cookiePrefix) && part.length > cookiePrefix.length
    )
  const binding = cookie === undefined ? '' : cookie.slice(cookiePrefix.length)
  const [codeHmac, bindingHmac] = await Promise.all([
    service._hmac(
      service._codeKey,
      codeHmacMessage(appOrigin, 'signin', challengeId, code)
    ),
    service._hmac(service._codeKey, `binding:${challengeId}:${binding}`)
  ])

  const listedNow =
    peek !== null &&
    peek !== undefined &&
    (await service._listedAddress(
      storedString(storedFields(peek).addressHash)
    )) !== null

  const outcome = service.store.transact((s) => {
    const c = s.getRef(challengeKey(addressHash, challengeId))
    if (
      !c ||
      storedFields(c).state !== 'open' ||
      Number(storedFields(c).expiresAtMs) <= now ||
      storedFields(c).epoch !== epoch
    ) {
      return { ok: false }
    }
    // An app removed from the settings while a sign-in was open: refuse
    // without using the code or counting a try, so the person is not
    // left with a spent code and a failed sign-in.
    const appStillConfigured = configuredApps(service.apps).some(
      (app) => configuredAppOrigin(app) === storedFields(c).appOrigin
    )
    if (!appStillConfigured) return { ok: false }
    // The daily cap: once the address has used its wrong guesses for the
    // day, every code is refused, right or wrong, and costs no further try.
    if (
      readCounter(s, wrongKind(c), dayWindow(now)) >=
      service.config.wrongGuessesPerDay
    )
      return { ok: false }
    if (Number(storedFields(c).attempts) >= service.config.maxAttempts) {
      writeStoredField(c, 'state', 'dead')
      return { ok: false }
    }
    // R5: acceptance is not delivery. A challenge whose send failed, was
    // reconciled absent, or is still in flight holds a code that was never
    // delivered, so no code can be right.
    const r = s.getRef(`reservation:${String(storedFields(c).requestId)}`)
    const delivered =
      r &&
      (storedFields(r).outcome === 'accepted' ||
        storedFields(r).reconciled === 'sent')
    // R3: an unlisted or removed challenge counts every try as wrong,
    // so its life matches a listed challenge's: it dies after the same
    // number of guesses, and no later step can tell the two apart. A
    // listed challenge that was never delivered counts the same way, so
    // the allowlist and the send state cannot be told apart by how many
    // tries it takes to die or by what a resend answers afterwards.
    // Membership comes from the live allowlist, not the flag stored at
    // creation, so a removed address stops verifying at once.
    if (!listedNow || !delivered) {
      writeStoredField(
        c,
        'attempts',
        addStoredNumber(storedFields(c).attempts, 1)
      )
      bump(
        s,
        wrongKind(c),
        dayWindow(now),
        service.config.addressStateTtlMs,
        now
      )
      if (Number(storedFields(c).attempts) >= service.config.maxAttempts)
        writeStoredField(c, 'state', 'dead')
      return { ok: false }
    }
    const codeOk = timingSafeEqual(
      fromBase64Url(codeHmac),
      fromBase64Url(storedString(storedFields(c).codeHmac))
    )
    const bindingOk = timingSafeEqual(
      fromBase64Url(bindingHmac),
      fromBase64Url(storedString(storedFields(c).bindingHmac))
    )
    const addressOk = addressHash === storedFields(c).addressHash
    if (!codeOk || !bindingOk || !addressOk) {
      writeStoredField(
        c,
        'attempts',
        addStoredNumber(storedFields(c).attempts, 1)
      ) // a wrong try is counted in the same step
      bump(
        s,
        wrongKind(c),
        dayWindow(now),
        service.config.addressStateTtlMs,
        now
      )
      if (Number(storedFields(c).attempts) >= service.config.maxAttempts)
        writeStoredField(c, 'state', 'dead')
      return { ok: false }
    }
    writeStoredField(c, 'state', 'consumed') // consumed in the same step that verified it
    writeStoredField(c, 'consumedAtMs', now)
    return {
      ok: true,
      appOrigin: storedFields(c).appOrigin,
      stateId: storedFields(c).stateId,
      addressHash: storedFields(c).addressHash
    }
  })

  if (!outcome.ok) {
    service.log('verify', 'rejected', sourceHash)
    return respond(200, { error: GENERIC_VERIFY_ERROR })
  }

  const app = configuredApps(service.apps).find(
    (app) => configuredAppOrigin(app) === outcome.appOrigin
  )
  // R4: the browser that typed the right code gets a short single-use
  // code, good for one minute. It holds nothing about the address; the
  // app redeems it at POST /v1/redeem together with the secret it kept
  // in its own cookie. Only the keyed hash of the code is stored.
  const redeemCode = randomId(24)
  const redeemHmac = await service._hmac(
    service._codeKey,
    `redeem:${String(outcome.appOrigin)}:${redeemCode}`
  )
  service.store.transact((s) => {
    const c = s.getRef(challengeKey(addressHash, challengeId))
    if (c) writeStoredField(c, 'redeemId', redeemHmac)
    s.set(`redeem:${redeemHmac}`, {
      challengeId,
      appOrigin: outcome.appOrigin,
      stateId: outcome.stateId,
      addressHash: outcome.addressHash,
      epoch,
      used: false,
      issuedAtMs: now,
      expiresAtMs: now + service.config.redeemTtlMs
    })
  })
  service.log('verify', 'code_issued', sourceHash)
  return respond(200, {
    code: redeemCode,
    callbackUrl: storedFields(app).callbackUrl
  })
}

const GENERIC_REDEEM_ERROR = 'invalid_redeem'

// POST /v1/redeem   body: { code, verifier, appOrigin }
//
// The app's server calls this with the short code from the callback and
// the secret it kept in its own cookie. The code works once, within a
// minute, only for the app it was issued to, and only with the secret
// whose SHA-256 the app gave when it started the sign-in. A person who
// started a sign-in and handed its link to someone else holds the secret
// but never sees the code, so nothing completes. Any failed redemption of
// a known code uses it up. Every failure gives one generic answer.
/**
 * @param {import('./service.js').SalutantService} service
 * @param {Request} request
 */
export async function redeem(service, request) {
  const epoch = await service._epochOrClosed()
  const { tooBig, bad, body } = await jsonBody(service, request)
  if (tooBig || bad) return respond(400, { error: 'bad_request' })
  if (body === null) throw new TypeError('request body is null')
  const fields = fieldsOf(body)
  const code = typeof fields.code === 'string' ? fields.code : ''
  const verifier = typeof fields.verifier === 'string' ? fields.verifier : ''
  const appOrigin = typeof fields.appOrigin === 'string' ? fields.appOrigin : ''
  const now = service.clock()
  const [redeemHmac, verifierHash] = await Promise.all([
    service._hmac(service._codeKey, `redeem:${appOrigin}:${code}`),
    sha256Base64Url(verifier)
  ])
  const outcome = service.store.transact((s) => {
    const r = s.getRef(`redeem:${redeemHmac}`)
    if (!r || storedFields(r).used) return { ok: false }
    writeStoredField(r, 'used', true) // used up by any attempt
    if (
      Number(storedFields(r).expiresAtMs) <= now ||
      storedFields(r).epoch !== epoch ||
      !sameState(verifierHash, storedString(storedFields(r).stateId))
    )
      return { ok: false }
    return { ok: true, addressHash: storedFields(r).addressHash }
  })
  if (!outcome.ok) {
    service.log('redeem', 'rejected', 'none')
    return respond(400, { error: GENERIC_REDEEM_ERROR })
  }
  // The address is not stored with the code. It is the listed address whose
  // keyed hash the challenge recorded; an address that has since left the
  // allowlist finds no match and gets the generic answer.
  const subject = await service._listedAddress(
    storedString(outcome.addressHash)
  )
  if (subject === null) {
    service.log('redeem', 'unlisted', 'none')
    return respond(400, { error: GENERIC_REDEEM_ERROR })
  }
  service.log('redeem', 'redeemed', 'none')
  /** @type {Record<string, unknown>} */
  const claims = { epoch }
  claims.sub = subject
  return respond(200, claims)
}

// GET /v1/epoch - the current epoch. Cacheable for the endpoint-cache
// window and never longer (R12).
/**
 * @param {import('./service.js').SalutantService} service
 */
export async function epochEndpoint(service) {
  const epoch = await service._epochOrClosed()
  return respond(
    200,
    { epoch },
    { cache: { publicSeconds: service.config.endpointCacheSeconds } }
  )
}
