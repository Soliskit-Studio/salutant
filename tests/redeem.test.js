// R4 and R16: the short single-use redeem code and the epoch endpoint.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  makeWorld,
  honestSignIn,
  OWNER,
  SERVICE_ORIGIN,
  APP_ORIGIN
} from './helpers.js'
import { timingSafeEqual } from '../src/crypto.js'

/**
 * @param {Awaited<ReturnType<typeof makeWorld>>} w
 * @param {unknown} body
 */
async function postRedeem(w, body) {
  return w.worker.fetch(
    new Request(`${SERVICE_ORIGIN}/v1/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
  )
}

/** @param {Response} res */
async function expectRefused(res) {
  assert.equal(res.status, 400)
  assert.deepEqual(await res.json(), { error: 'invalid_redeem' })
}

/** @param {Awaited<ReturnType<typeof honestSignIn>>} r */
function goodBody(r) {
  return {
    code: r.verified.code,
    verifier: r.start.cookieValue,
    appOrigin: APP_ORIGIN
  }
}

void test('a correct code with the right secret redeems into the person and epoch', async () => {
  const w = await makeWorld()
  const r = await honestSignIn(w, { redeem: false })
  const res = await postRedeem(w, goodBody(r))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await res.json(), { epoch: 1, sub: OWNER })
})

void test('a redeem code works once, and a second try is refused', async () => {
  const w = await makeWorld()
  const r = await honestSignIn(w, { redeem: false })
  assert.equal((await postRedeem(w, goodBody(r))).status, 200)
  await expectRefused(await postRedeem(w, goodBody(r)))
})

void test('many parallel redemptions of one code give exactly one success', async () => {
  const w = await makeWorld()
  const r = await honestSignIn(w, { redeem: false })
  const results = await Promise.all(
    Array.from({ length: 8 }, () => postRedeem(w, goodBody(r)))
  )
  assert.equal(results.filter((x) => x.status === 200).length, 1)
})

void test('a wrong secret is refused and burns the code', async () => {
  const w = await makeWorld()
  const r = await honestSignIn(w, { redeem: false })
  const other = await w.app.startSignIn()
  await expectRefused(
    await postRedeem(w, { ...goodBody(r), verifier: other.cookieValue })
  )
  await expectRefused(await postRedeem(w, goodBody(r)))
})

void test('a code redeems only for the app origin it was issued to', async () => {
  const w = await makeWorld()
  const r = await honestSignIn(w, { redeem: false })
  await expectRefused(
    await postRedeem(w, {
      ...goodBody(r),
      appOrigin: 'https://other.example.test'
    })
  )
})

void test('a made-up code and malformed bodies are refused the same way', async () => {
  const w = await makeWorld()
  const r = await honestSignIn(w, { redeem: false })
  await expectRefused(await postRedeem(w, { ...goodBody(r), code: 'nope' }))
  await expectRefused(await postRedeem(w, {}))
  await expectRefused(
    await postRedeem(w, { code: 5, verifier: 6, appOrigin: 7 })
  )
  const bad = await w.worker.fetch(
    new Request(`${SERVICE_ORIGIN}/v1/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{'
    })
  )
  assert.equal(bad.status, 400)
  assert.deepEqual(await bad.json(), { error: 'bad_request' })
})

void test('the redeem window is 60 seconds: 59,999 ms works, 60,000 and 60,001 do not', async () => {
  for (const [offset, ok] of [
    [59_999, true],
    [60_000, false],
    [60_001, false]
  ]) {
    const w = await makeWorld()
    const r = await honestSignIn(w, { redeem: false })
    w.advance(Number(offset))
    const res = await postRedeem(w, goodBody(r))
    if (ok) assert.equal(res.status, 200, String(offset))
    else await expectRefused(res)
  }
})

void test('a raised epoch makes an outstanding code useless', async () => {
  const w = await makeWorld()
  const r = await honestSignIn(w, { redeem: false })
  w.epoch.value = 2
  await expectRefused(await postRedeem(w, goodBody(r)))
})

void test('an address that left the allowlist cannot redeem', async () => {
  const w = await makeWorld()
  const r = await honestSignIn(w, { redeem: false })
  w.service.allowlist = new Set()
  await expectRefused(await postRedeem(w, goodBody(r)))
})

void test('the app never sees the address, the mail code or the secret in the link', async () => {
  const w = await makeWorld()
  const r = await honestSignIn(w, { redeem: false })
  const seen = JSON.stringify([r.verified, r.start.pageUrl])
  assert.ok(!seen.includes(OWNER))
  assert.ok(!seen.includes(r.start.cookieValue))
  assert.ok(!seen.includes(String(r.code)))
})

void test('the stored redeem record holds no address and no readable secret', async () => {
  const w = await makeWorld()
  const r = await honestSignIn(w, { redeem: false })
  const keys = w.store.keysWithPrefix('redeem:')
  assert.equal(keys.length, 1)
  const text = JSON.stringify(w.store.get(keys[0]))
  assert.ok(!text.includes(OWNER))
  assert.ok(!text.includes(r.start.cookieValue))
  assert.ok(!text.includes(r.verified.code))
  assert.ok(!keys[0].includes(r.verified.code))
})

void test('the epoch endpoint returns the current epoch and is cacheable for five minutes', async () => {
  const w = await makeWorld()
  const res = await w.service.fetch(new Request(`${SERVICE_ORIGIN}/v1/epoch`))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300')
  assert.deepEqual(await res.json(), { epoch: 1 })
})

void test('timingSafeEqual refuses different-length inputs instead of comparing them', () => {
  assert.equal(
    timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2])),
    false
  )
  assert.equal(timingSafeEqual(new Uint8Array([]), new Uint8Array([1])), false)
  assert.equal(
    timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2])),
    true
  )
})

void test('a JSON null body fails closed without a redemption', async () => {
  const w = await makeWorld()
  const res = await w.worker.fetch(
    new Request(`${SERVICE_ORIGIN}/v1/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'null'
    })
  )
  assert.equal(res.status, 500)
  assert.deepEqual(await res.json(), { error: 'unavailable' })
})

void test('a stored state that cannot be decoded is a generic refusal, not a 500', async () => {
  const w = await makeWorld()
  const r = await honestSignIn(w, { redeem: false })
  const keys = w.store.keysWithPrefix('redeem:')
  assert.equal(keys.length, 1)
  w.store.transact((s) => {
    const record = s.getRef(keys[0])
    assert.ok(typeof record === 'object' && record !== null)
    Reflect.set(record, 'stateId', '!!!not base64url!!!')
    s.set(keys[0], record)
  })
  await expectRefused(await postRedeem(w, goodBody(r)))
})
