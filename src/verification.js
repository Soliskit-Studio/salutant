// Verification part of the Salutant service: POST
// /v1/challenges/{id}/verify and the JWKS endpoint.
// Part of the Salutant service, moved verbatim out of
// SalutantService in service.js. Behavior is unchanged; the class keeps
// its public API and delegates here.

import { respond } from './headers.js'
import {
  exportPublicJwk,
  fromBase64Url,
  randomId,
  signProof,
  timingSafeEqual
} from './crypto.js'
import {
  addStoredNumber,
  codeHmacMessage,
  configuredAppOrigin,
  configuredApps,
  cookieNameFragment,
  fieldsOf,
  jsonBody,
  signingPrivateKey,
  sourceOf,
  storedFields,
  storedString,
  writeStoredField
} from './service-helpers.js'

const GENERIC_VERIFY_ERROR = 'invalid_or_expired_code'

// POST /v1/challenges/{id}/verify   body: { code, address }
//
// One synchronous transaction does the whole state change: load,
// check, compare, and either consume or count a wrong try, with no wait in between.
// A rejected challenge or code gives one generic error (R2).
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

  // Read-only step to learn the record's app origin so the keyed hash
  // of the submitted code can be computed outside the transaction.
  // The transaction below re-checks everything, so nothing here is
  // trusted.
  const peek = service.store.transact((s) => s.get(`challenge:${challengeId}`))
  const appOrigin =
    peek === null || peek === undefined
      ? 'none'
      : (storedFields(peek).appOrigin ?? 'none')
  if (body === null) throw new TypeError('request body is null')
  const fields = fieldsOf(body)
  const address =
    typeof fields.address === 'string' ? fields.address.trim() : ''
  const code = typeof fields.code === 'string' ? fields.code : ''
  const cookiePrefix = `sb_${cookieNameFragment(challengeId)}=`
  const cookie = (request.headers.get('cookie') ?? '')
    .split(';')
    .map((part) => part.trimStart())
    .find(
      (part) =>
        part.startsWith(cookiePrefix) && part.length > cookiePrefix.length
    )
  const binding = cookie === undefined ? '' : cookie.slice(cookiePrefix.length)
  const [codeHmac, bindingHmac, addressHash] = await Promise.all([
    service._hmac(
      service._codeKey,
      codeHmacMessage(appOrigin, 'signin', challengeId, code)
    ),
    service._hmac(service._codeKey, `binding:${challengeId}:${binding}`),
    service._hmac(service._stateKey, `addr:${address}`)
  ])

  const outcome = service.store.transact((s) => {
    const c = s.getRef(`challenge:${challengeId}`)
    if (
      !c ||
      !storedFields(c).listed ||
      storedFields(c).state !== 'open' ||
      Number(storedFields(c).expiresAtMs) <= now ||
      storedFields(c).epoch !== epoch
    ) {
      return { ok: false }
    }
    if (Number(storedFields(c).attempts) >= service.config.maxAttempts) {
      writeStoredField(c, 'state', 'dead')
      return { ok: false }
    }
    // R5: acceptance is not delivery. A challenge whose send failed,
    // was reconciled absent, or is still in flight verifies nothing -
    // the code it holds was never delivered. This check costs the
    // request no attempt: only a delivered code can be tried.
    const r = s.getRef(`reservation:${String(storedFields(c).requestId)}`)
    const delivered =
      r &&
      (storedFields(r).outcome === 'accepted' ||
        storedFields(r).reconciled === 'sent')
    if (!delivered) return { ok: false }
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
      if (Number(storedFields(c).attempts) >= service.config.maxAttempts)
        writeStoredField(c, 'state', 'dead')
      return { ok: false }
    }
    writeStoredField(c, 'state', 'consumed') // consumed in the same step that verified it
    writeStoredField(c, 'consumedAtMs', now)
    return {
      ok: true,
      appOrigin: storedFields(c).appOrigin,
      stateId: storedFields(c).stateId
    }
  })

  if (!outcome.ok) {
    service.log('verify', 'rejected', sourceHash)
    return respond(200, { error: GENERIC_VERIFY_ERROR })
  }

  const app = configuredApps(service.apps).find(
    (app) => configuredAppOrigin(app) === outcome.appOrigin
  )
  const nowSeconds = Math.floor(now / 1000)
  const key = service.signingKeys.get(service.currentKid)
  const jti = randomId(16)
  // R4: pinned algorithm, minimal claims. sub is the address the app
  // needs - it lives only inside this signed proof, never in storage
  // or logs. The nonce is the state id the app opened with, so the
  // proof is bound to the transaction that started the sign-in.
  const proof = await signProof(
    {
      iss: service.serviceOrigin,
      aud: outcome.appOrigin,
      sub: address,
      iat: nowSeconds,
      nbf: nowSeconds,
      exp: nowSeconds + service.config.proofTtlSeconds,
      kid: service.currentKid,
      jti,
      nonce: outcome.stateId,
      epoch
    },
    signingPrivateKey(key),
    service.currentKid
  )

  service.store.transact((s) => {
    const c = s.getRef(`challenge:${challengeId}`)
    if (c) writeStoredField(c, 'proofId', jti)
    s.set(`issuance:${jti}`, {
      jti,
      challengeId,
      epoch,
      issuedAtMs: now,
      expiresAtMs: now + service.config.proofTtlSeconds * 1000
    })
  })
  service.log('verify', 'proof_issued', sourceHash)
  return respond(200, {
    proof,
    state: outcome.stateId,
    callbackUrl: storedFields(app).callbackUrl
  })
}

// GET /.well-known/jwks.json - public keys and the current epoch.
// Cacheable for the endpoint-cache window and never longer (R12).
/**
 * @param {import('./service.js').SalutantService} service
 */
export async function jwks(service) {
  const epoch = await service._epochOrClosed()
  const now = service.clock()
  const keys = []
  for (const [kid, k] of service.signingKeys) {
    if (k.status === 'revoked') continue
    if (k.status === 'overlap' && Number(k.notAfterMs) <= now) continue
    keys.push(await exportPublicJwk(k.publicKey, kid))
  }
  return respond(
    200,
    { keys, epoch },
    { cache: { publicSeconds: service.config.endpointCacheSeconds } }
  )
}
