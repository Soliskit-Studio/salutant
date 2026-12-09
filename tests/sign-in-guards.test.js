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
  readCreated,
  readVerified,
  isRecord,
  challengeKeyFor
} from './helpers.js'

void test('an epoch value that is not a safe non-negative integer keeps the service closed', async () => {
  // Distinct from the restore drills: the source answers, but its value
  // cannot be trusted (R14 - fail closed, 500, nothing else disclosed).
  for (const bad of [1.5, -2]) {
    const w = await makeWorld()
    w.epoch.value = bad
    const browser = new BrowserSession(w)
    const start = await w.app.startSignIn()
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
  const start = await w.app.startSignIn()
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
  const start = await w.app.startSignIn()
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
  assert.ok(verified.code, 'code issued for the reconciled send')
  assert.equal(verified.callbackUrl, `${APP_ORIGIN}/auth/callback`)
})

void test('a zero attempt budget refuses even the right code and kills the challenge on first contact', async () => {
  const w = await makeWorld({ config: { maxAttempts: 0 } })
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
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
  const key = await challengeKeyFor(w, OWNER, created.challengeId)
  const challenge = w.store.transact((s) => s.getRef(key))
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
    !w.logSink.some((e) => e.event === 'verify' && e.outcome === 'code_issued')
  )
})

void test('a resend naming a non-string address is answered like any resend, but sends nothing', async () => {
  // R2/R3: the response shape stays uniform with fabricated ids, and no
  // mail or state movement follows from the malformed field.
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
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
  const codeBody = await verify.json()
  assert.ok(isRecord(codeBody) && codeBody.code)
})

void test('a verify with non-string fields is answered generically, counting a try only when the address matches', async () => {
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
  const created = await readCreated(
    await browser.postChallenge({ address: OWNER, stateId: start.stateId })
  )
  await w.service.drain()
  // A non-string code under the right address is one counted wrong try.
  const res = await browser.verify({
    challengeId: created.challengeId,
    code: 123456,
    address: OWNER
  })
  assert.deepEqual(await res.json(), { error: 'invalid_or_expired_code' }) // R2 generic
  const key = await challengeKeyFor(w, OWNER, created.challengeId)
  const challenge = w.store.transact((s) => s.getRef(key))
  assert.ok(
    typeof challenge === 'object' &&
      challenge !== null &&
      'attempts' in challenge &&
      'state' in challenge
  )
  assert.equal(challenge.attempts, 1, 'one wrong try counted')
  assert.equal(challenge.state, 'open', 'one try does not kill the challenge')
  // A non-string address names no record's prefix, so it costs no try.
  const odd = await browser.verify({
    challengeId: created.challengeId,
    code: 123456,
    address: 42
  })
  assert.deepEqual(await odd.json(), { error: 'invalid_or_expired_code' }) // R2 generic
  assert.equal(challenge.attempts, 1, 'no further try counted')
})

void test('a correct code and cookie with a different address is refused without costing a try', async () => {
  // The verify body carries the address as well as the code: a code that
  // is right for the challenge does not verify for another address.
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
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
  const key = await challengeKeyFor(w, OWNER, created.challengeId)
  const challenge = w.store.transact((s) => s.getRef(key))
  assert.ok(
    typeof challenge === 'object' &&
      challenge !== null &&
      'attempts' in challenge &&
      'state' in challenge
  )
  // The record lives under the submitted address's prefix, so a verify
  // naming another address never reaches it: refusal costs no try.
  assert.equal(challenge.attempts, 0, 'no try counted')
  assert.equal(challenge.state, 'open', 'the challenge is not consumed')
})

void test('a case variation of a listed address still signs in', async () => {
  // The allowlist holds owner@example.test; the visitor types case
  // variations at the start, verify and resend steps.
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
  const created = await readCreated(
    await browser.postChallenge({
      address: 'Owner@Example.Test',
      stateId: start.stateId
    })
  )
  await w.service.drain()
  const code = w.mailer.lastCode()
  assert.ok(code, 'a code is sent for the case variation')
  const verified = await readVerified(
    await browser.verify({
      challengeId: created.challengeId,
      code,
      address: 'OWNER@example.test'
    })
  )
  assert.ok(verified.code, 'proof issued for the case variation')
})

void test('an unlisted address with a listed-looking case still gets no code', async () => {
  // Case folding never widens the list: a different address that only
  // shares letters is still unlisted.
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
  await browser.postChallenge({
    address: 'OWNER@example.test.evil',
    stateId: start.stateId
  })
  await w.service.drain()
  assert.equal(w.mailer.outbox.length, 0)
})

void test('a removed address stops verifying and getting mail at once', async () => {
  // The owner removes the address from the settings while a sign-in is
  // open (a redeploy stands in as clearing the live set): verify then
  // answers the generic rejection and resend mails nothing.
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
  const created = await readCreated(
    await browser.postChallenge({ address: OWNER, stateId: start.stateId })
  )
  await w.service.drain()
  const code = w.mailer.lastCode()
  assert.ok(code, 'a code was mailed while the address was listed')
  w.service.allowlist.clear()
  const res = await browser.verify({
    challengeId: created.challengeId,
    code,
    address: OWNER
  })
  assert.deepEqual(await res.json(), { error: 'invalid_or_expired_code' })
  w.advance(61_000)
  const before = w.mailer.outbox.length
  const resend = await browser.resend({
    challengeId: created.challengeId,
    address: OWNER
  })
  // An ok resend is the 200; every refusal is an error status.
  assert.equal(resend.status, 200)
  await w.service.drain()
  assert.equal(w.mailer.outbox.length, before, 'no mail to the removed address')
})

void test('a state id that is not 43 base64url characters is refused at the start and stores nothing', async () => {
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const refused = [
    'a'.repeat(42),
    'a'.repeat(44),
    `${'a'.repeat(42)}=`,
    `${'a'.repeat(42)}+`,
    `${'a'.repeat(42)}/`,
    `${'a'.repeat(42)}!`
  ]
  for (const stateId of refused) {
    const res = await browser.postChallenge({ address: OWNER, stateId })
    assert.equal(res.status, 400, stateId)
  }
  assert.equal(w.store.keysWithPrefix('challenge:').length, 0)
  const ok = await browser.postChallenge({
    address: OWNER,
    stateId: `${'a'.repeat(41)}-_`
  })
  assert.equal(ok.status, 200)
})
