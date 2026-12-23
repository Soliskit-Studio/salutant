// Tests that pin behavior the mutation run found unchecked: how an unlisted
// challenge counts and ends its tries, which app a verify answers for, which
// cookie binds a verify, what verify and redeem log, and what the routing
// accepts. Each assertion names the exact value, so a changed constant or
// a skipped branch fails here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  makeWorld,
  BrowserSession,
  honestSignIn,
  readCreated,
  readVerified,
  OWNER,
  STRANGER,
  SERVICE_ORIGIN,
  APP_ORIGIN,
  challengeKeyFor
} from './helpers.js'

const OTHER_ORIGIN = 'https://second-app.example.test'
const OTHER_CALLBACK = `${OTHER_ORIGIN}/auth/callback`
const STATE_43 = 'b'.repeat(43)

/** @param {import('../src/service.js').SalutantService} service */
function addSecondApp(service) {
  const apps = service.apps
  assert.ok(Array.isArray(apps))
  apps.push({ origin: OTHER_ORIGIN, callbackUrl: OTHER_CALLBACK })
}

/**
 * @param {Awaited<ReturnType<typeof makeWorld>>} w
 * @param {string} address
 * @param {string} challengeId
 */
async function stored(w, address, challengeId) {
  const key = await challengeKeyFor(w, address, challengeId)
  const record = w.store.transact((s) => s.get(key))
  assert.ok(typeof record === 'object' && record !== null)
  return {
    state: Reflect.get(record, 'state'),
    attempts: Reflect.get(record, 'attempts')
  }
}

void test('an unlisted challenge stays open after one and two wrong codes and is dead on the third', async () => {
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const created = await readCreated(
    await browser.postChallenge({ address: STRANGER, stateId: STATE_43 })
  )
  await w.service.drain()
  for (const [tries, state] of [
    [1, 'open'],
    [2, 'open'],
    [3, 'dead']
  ]) {
    const res = await browser.verify({
      challengeId: created.challengeId,
      code: '000000',
      address: STRANGER
    })
    assert.deepEqual(await res.json(), { error: 'invalid_or_expired_code' })
    assert.deepEqual(await stored(w, STRANGER, created.challengeId), {
      state,
      attempts: tries
    })
  }
})

void test('verify returns the callback of the app the sign-in started for', async () => {
  const w = await makeWorld()
  addSecondApp(w.service)
  const browser = new BrowserSession(w)
  const created = await readCreated(
    await browser.postChallenge({
      address: OWNER,
      appOrigin: OTHER_ORIGIN,
      stateId: STATE_43
    })
  )
  await w.service.drain()
  const res = await browser.verify({
    challengeId: created.challengeId,
    code: w.mailer.lastCode(),
    address: OWNER
  })
  assert.equal(res.status, 200)
  const verified = await readVerified(res)
  assert.equal(verified.callbackUrl, OTHER_CALLBACK)
  assert.notEqual(verified.callbackUrl, `${APP_ORIGIN}/auth/callback`)
})

void test('verify reads the first binding cookie for the challenge and skips an empty one', async () => {
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const created = await readCreated(
    await browser.postChallenge({ address: OWNER, stateId: STATE_43 })
  )
  await w.service.drain()
  const [[name, cookie]] = [...browser.cookies.entries()]
  const path = `/v1/challenges/${encodeURIComponent(created.challengeId)}/verify`
  /** @param {string} header */
  const verifyWith = (header) =>
    w.worker.fetch(
      new Request(`${SERVICE_ORIGIN}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: header },
        body: JSON.stringify({ code: w.mailer.lastCode(), address: OWNER })
      })
    )
  const wrongFirst = await verifyWith(
    `other=1; ${name}=wrong; ${name}=${cookie.value}`
  )
  assert.deepEqual(await wrongFirst.json(), {
    error: 'invalid_or_expired_code'
  })
  const emptyFirst = await verifyWith(`${name}=; ${name}=${cookie.value}`)
  assert.equal(emptyFirst.status, 200)
})

void test('verify and redeem log their exact entries', async () => {
  const w = await makeWorld()
  const r = await honestSignIn(w, { redeem: false })
  const wrong = await r.browser.verify({
    challengeId: r.created.challengeId,
    code: '000000',
    address: OWNER
  })
  assert.equal(wrong.status, 200)
  const redeem = await w.worker.fetch(
    new Request(`${SERVICE_ORIGIN}/v1/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: r.verified.code,
        verifier: r.start.cookieValue,
        appOrigin: APP_ORIGIN
      })
    })
  )
  assert.equal(redeem.status, 200)
  const entries = w.logSink.map(({ event, outcome, source }) => ({
    event,
    outcome,
    sourceIsHash: source !== 'none'
  }))
  assert.deepEqual(
    entries.filter((e) => e.event === 'verify' || e.event === 'redeem'),
    [
      { event: 'verify', outcome: 'code_issued', sourceIsHash: true },
      { event: 'verify', outcome: 'rejected', sourceIsHash: true },
      { event: 'redeem', outcome: 'redeemed', sourceIsHash: false }
    ]
  )
  for (const entry of w.logSink.filter((e) => !e.event.endsWith('_mail'))) {
    assert.deepEqual(Object.keys(entry), ['time', 'event', 'outcome', 'source'])
  }
})

void test('a sign-in start accepts a mixed case content type with spaces and the second app Origin', async () => {
  const w = await makeWorld()
  addSecondApp(w.service)
  const start = await w.app.startSignIn()
  const res = await w.worker.fetch(
    new Request(`${SERVICE_ORIGIN}/v1/challenges`, {
      method: 'POST',
      headers: {
        'content-type': ' Application/JSON ; Charset=UTF-8',
        origin: OTHER_ORIGIN
      },
      body: new TextEncoder().encode(
        JSON.stringify({
          address: OWNER,
          appOrigin: OTHER_ORIGIN,
          stateId: start.stateId
        })
      )
    })
  )
  assert.equal(res.status, 200)
  const lookalike = await w.worker.fetch(
    new Request(`${SERVICE_ORIGIN}/v1/challenges`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `${OTHER_ORIGIN}.evil.example`
      },
      body: new TextEncoder().encode(
        JSON.stringify({
          address: OWNER,
          appOrigin: OTHER_ORIGIN,
          stateId: start.stateId
        })
      )
    })
  )
  assert.equal(lookalike.status, 400)
})
