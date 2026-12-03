// Sign-in flow guards: the fail-closed epoch check (R14), challenge
// request validation (R2/R6), send reconciliation (R5: acceptance is
// not delivery), the attempt budget, and the app's pre-auth cookie
// binding. Guards only - no sign-in behavior is changed by these tests.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  makeWorld,
  BrowserSession,
  OWNER,
  APP_ORIGIN,
  SERVICE_ORIGIN,
  readCreated,
  readVerified,
  keyIds,
  isRecord
} from './helpers.js'
import { generateSigningKeyPair } from '../src/crypto.js'

// Narrow a stored sign-in state to an object that carries the members the
// test reads. Its writer (stub-app.js startSignIn) always writes stateId,
// cookieHmac, createdAtMs, verifiedSub and consumed. The test fails here,
// not at a later read, if the record is missing or not an object.
/** @param {unknown} value */
function stateRecord(value) {
  assert.ok(
    typeof value === 'object' &&
      value !== null &&
      'verifiedSub' in value &&
      'consumed' in value
  )
  return value
}

void test('an epoch value that is not a safe non-negative integer keeps the service closed', async () => {
  // Distinct from the restore drills: the source answers, but its value
  // cannot be trusted (R14 - fail closed, 500, nothing else disclosed).
  for (const bad of [1.5, -2]) {
    const w = await makeWorld()
    w.epoch.value = bad
    const browser = new BrowserSession(w)
    const start = await w.app.startSignIn(null)
    const res = await browser.postChallenge({
      address: OWNER,
      stateId: start.stateId
    })
    assert.equal(res.status, 500, `epoch ${String(bad)}`)
    assert.deepEqual(await res.json(), { error: 'unavailable' })
    assert.ok(
      w.logSink.some(
        (e) => e.event === 'internal_error' && e.outcome === 'closed'
      ),
      `epoch ${String(bad)}: the closure is logged without detail`
    )
  }
})

void test('a challenge request with a non-string address is rejected as a bad request', async () => {
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn(null)
  const res = await browser.postChallenge({
    address: 42,
    stateId: start.stateId
  })
  assert.equal(res.status, 400)
  assert.deepEqual(await res.json(), { error: 'bad_request' })
  assert.ok(
    w.logSink.some(
      (e) => e.event === 'challenge' && e.outcome === 'rejected_request'
    )
  )
  assert.equal(
    w.mailer.attempts.length,
    0,
    'no mail is attempted for a malformed request'
  )
})

void test('an uncertain send that the provider did accept reconciles to sent, and the code then verifies', async () => {
  // The provider accepted the message but its answer was lost: the send
  // reports uncertain while the provider record holds it (R5).
  /** @type {Awaited<ReturnType<typeof makeWorld>>['mailer'] | null} */
  let mailer = null
  const w = await makeWorld({
    mailerBehavior: (m) => {
      assert.ok(mailer)
      mailer.outbox.push({
        ...m,
        providerId: `mock-late-${String(mailer.outbox.length + 1)}`,
        acceptedAt: Date.now()
      })
      return 'uncertain'
    }
  })
  mailer = w.mailer
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn(null)
  /** @type {unknown} */
  const created = await (
    await browser.postChallenge({ address: OWNER, stateId: start.stateId })
  ).json()
  assert.ok(isRecord(created))
  const { requestId, challengeId } = created
  assert.ok(typeof requestId === 'string' && typeof challengeId === 'string')
  await w.service.drain()
  assert.equal(
    w.mailer.reconciliations.length,
    1,
    'uncertain send is reconciled'
  )
  const reservation = w.store.transact((s) =>
    s.getRef(`reservation:${requestId}`)
  )
  assert.ok(
    typeof reservation === 'object' &&
      reservation !== null &&
      'outcome' in reservation &&
      'reconciled' in reservation
  )
  assert.equal(reservation.outcome, 'uncertain')
  assert.equal(
    reservation.reconciled,
    'sent',
    'provider record wins over the lost answer'
  )
  // A code known to be delivered may be tried (R5): sign-in completes.
  const verify = await browser.verify({
    challengeId,
    code: w.mailer.lastCode(),
    address: OWNER
  })
  const verified = await readVerified(verify)
  assert.ok(verified.proof, 'proof issued for the reconciled send')
  assert.equal(verified.callbackUrl, `${APP_ORIGIN}/auth/callback`)
})

void test('a zero attempt budget refuses even the right code and kills the challenge on first contact', async () => {
  const w = await makeWorld({ config: { maxAttempts: 0 } })
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn(null)
  const created = await readCreated(
    await browser.postChallenge({ address: OWNER, stateId: start.stateId })
  )
  await w.service.drain()
  const res = await browser.verify({
    challengeId: created.challengeId,
    code: w.mailer.lastCode(),
    address: OWNER
  })
  // R2: the refusal is the same generic answer as any failed verify.
  assert.deepEqual(await res.json(), { error: 'invalid_or_expired_code' })
  const challenge = w.store.transact((s) =>
    s.getRef(`challenge:${created.challengeId}`)
  )
  assert.ok(
    typeof challenge === 'object' &&
      challenge !== null &&
      'state' in challenge &&
      'attempts' in challenge
  )
  assert.equal(challenge.state, 'dead')
  assert.equal(challenge.attempts, 0, 'the budget, not a wrong try, ended it')
  assert.ok(
    w.logSink.some((e) => e.event === 'verify' && e.outcome === 'rejected')
  )
  assert.ok(
    !w.logSink.some((e) => e.event === 'verify' && e.outcome === 'proof_issued')
  )
})

void test('a returning browser keeps its pre-auth cookie: no fresh cookie is set', async () => {
  const w = await makeWorld()
  const start = await w.app.startSignIn('returning-cookie-value-0000')
  assert.equal(start.setCookie, null, 'an existing cookie is never replaced')
  assert.equal(
    start.cookieValue,
    'returning-cookie-value-0000',
    'the presented cookie binds the state'
  )
  const pending = w.appStore.get(`state:${start.stateId}`)
  assert.ok(pending, 'pending state stored for the returning cookie')
  assert.equal(stateRecord(pending).consumed, false)
  assert.equal(stateRecord(pending).verifiedSub, null)
})

void test('a resend naming a non-string address is answered like any resend, but sends nothing', async () => {
  // R2/R3: the response shape stays uniform with fabricated ids, and no
  // mail or state movement follows from the malformed field.
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn(null)
  const created = await readCreated(
    await browser.postChallenge({ address: OWNER, stateId: start.stateId })
  )
  await w.service.drain()
  const res = await browser.resend({
    challengeId: created.challengeId,
    address: 42
  })
  assert.equal(res.status, 200)
  /** @type {unknown} */
  const body = await res.json()
  assert.ok(isRecord(body))
  assert.equal(body.status, 'ok')
  assert.notEqual(
    body.challengeId,
    created.challengeId,
    'fabricated id, not the real challenge'
  )
  assert.equal(w.mailer.attempts.length, 1, 'only the original send happened')
  // The real challenge is untouched: its code still verifies.
  const verify = await browser.verify({
    challengeId: created.challengeId,
    code: w.mailer.lastCode(),
    address: OWNER
  })
  /** @type {unknown} */
  const proofBody = await verify.json()
  assert.ok(isRecord(proofBody) && proofBody.proof)
})

void test('a verify with non-string fields is one counted wrong try, answered generically', async () => {
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn(null)
  const created = await readCreated(
    await browser.postChallenge({ address: OWNER, stateId: start.stateId })
  )
  await w.service.drain()
  const res = await browser.verify({
    challengeId: created.challengeId,
    code: 123456,
    address: 42
  })
  assert.deepEqual(await res.json(), { error: 'invalid_or_expired_code' }) // R2 generic
  const challenge = w.store.transact((s) =>
    s.getRef(`challenge:${created.challengeId}`)
  )
  assert.ok(
    typeof challenge === 'object' &&
      challenge !== null &&
      'attempts' in challenge &&
      'state' in challenge
  )
  assert.equal(challenge.attempts, 1, 'one wrong try counted')
  assert.equal(challenge.state, 'open', 'one try does not kill the challenge')
})

void test('a correct code and cookie with a different address is refused and counted', async () => {
  // The verify body carries the address as well as the code: a code that
  // is right for the challenge does not verify for another address.
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn(null)
  const created = await readCreated(
    await browser.postChallenge({ address: OWNER, stateId: start.stateId })
  )
  await w.service.drain()
  const code = w.mailer.lastCode()
  const res = await browser.verify({
    challengeId: created.challengeId,
    code,
    address: 'other@example.test'
  })
  assert.deepEqual(await res.json(), { error: 'invalid_or_expired_code' }) // R2 generic
  const challenge = w.store.transact((s) =>
    s.getRef(`challenge:${created.challengeId}`)
  )
  assert.ok(
    typeof challenge === 'object' &&
      challenge !== null &&
      'attempts' in challenge &&
      'state' in challenge
  )
  assert.equal(challenge.attempts, 1, 'one wrong try counted')
  assert.equal(challenge.state, 'open', 'the challenge is not consumed')
})

void test('a revoked signing key is never published in the key listing', async () => {
  const w = await makeWorld()
  const revokedKey = w.service.signingKeys.get('k1')
  assert.ok(revokedKey, 'the k1 signing key is present')
  revokedKey.status = 'revoked'
  /** @type {unknown} */
  const bare = await (
    await w.service.fetch(
      new Request(`${SERVICE_ORIGIN}/.well-known/jwks.json`)
    )
  ).json()
  assert.deepEqual(keyIds(bare), [], 'the only key is revoked')
  // A current key still publishes; the revoked one stays absent.
  const k2 = await generateSigningKeyPair()
  w.service.signingKeys.set('k2', {
    ...k2,
    status: 'current',
    notAfterMs: null
  })
  /** @type {unknown} */
  const listed = await (
    await w.service.fetch(
      new Request(`${SERVICE_ORIGIN}/.well-known/jwks.json`)
    )
  ).json()
  assert.deepEqual(keyIds(listed), ['k2'])
})
