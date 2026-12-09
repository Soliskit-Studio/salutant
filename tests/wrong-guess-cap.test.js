// The daily wrong-guess cap per address (R1, R3): wrong codes on any live
// challenge of one address share a daily total, and once it is used up every
// code for that address is refused until the next UTC day.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  makeWorld,
  BrowserSession,
  OWNER,
  STRANGER,
  readCreated,
  readVerified,
  challengeKeyFor
} from './helpers.js'
import { DEFAULT_CONFIG } from '../src/service.js'

const GENERIC = { error: 'invalid_or_expired_code' }

/** @param {Awaited<ReturnType<typeof makeWorld>>} w @param {string} address */
async function challengeFor(w, address) {
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
  const created = await readCreated(
    await browser.postChallenge({ address, stateId: start.stateId })
  )
  await w.service.drain()
  return { browser, created }
}

/** @param {BrowserSession} browser @param {string} id @param {string} code @param {string} address */
async function guess(browser, id, code, address) {
  const res = await browser.verify({ challengeId: id, code, address })
  return /** @type {unknown} */ (await res.json())
}

void test('the daily wrong-guess cap defaults to 30', () => {
  assert.equal(DEFAULT_CONFIG.wrongGuessesPerDay, 30)
})

void test('wrong guesses across challenges of one address share a daily total that refuses even the right code', async () => {
  const w = await makeWorld({ config: { wrongGuessesPerDay: 4 } })
  const first = await challengeFor(w, OWNER)
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(
      await guess(first.browser, first.created.challengeId, '000000', OWNER),
      GENERIC
    )
  }
  const second = await challengeFor(w, OWNER)
  const secondCode = w.mailer.lastCode() ?? ''
  assert.deepEqual(
    await guess(second.browser, second.created.challengeId, '000000', OWNER),
    GENERIC
  )
  // Four wrong guesses used up the day: the right code is now refused, and
  // the refusal costs the challenge no try.
  assert.deepEqual(
    await guess(second.browser, second.created.challengeId, secondCode, OWNER),
    GENERIC
  )
  const key = await challengeKeyFor(w, OWNER, second.created.challengeId)
  const challenge = w.store.transact((s) => s.getRef(key))
  assert.ok(typeof challenge === 'object' && challenge !== null)
  assert.equal('attempts' in challenge && challenge.attempts, 1)
  assert.equal('state' in challenge && challenge.state, 'open')
  // The next UTC day starts a fresh total: a new challenge works.
  w.advance(24 * 3_600_000)
  const third = await challengeFor(w, OWNER)
  const verified = await readVerified(
    await third.browser.verify({
      challengeId: third.created.challengeId,
      code: w.mailer.lastCode(),
      address: OWNER
    })
  )
  assert.ok(verified.code)
})

void test('one wrong guess short of the cap still accepts the right code', async () => {
  const w = await makeWorld({ config: { wrongGuessesPerDay: 4 } })
  const first = await challengeFor(w, OWNER)
  for (let i = 0; i < 3; i += 1) {
    await guess(first.browser, first.created.challengeId, '000000', OWNER)
  }
  const second = await challengeFor(w, OWNER)
  const verified = await readVerified(
    await second.browser.verify({
      challengeId: second.created.challengeId,
      code: w.mailer.lastCode(),
      address: OWNER
    })
  )
  assert.ok(verified.code)
})

void test('an unlisted address is counted and refused the same way (R3)', async () => {
  const w = await makeWorld({ config: { wrongGuessesPerDay: 2 } })
  /** @type {unknown[][]} */
  const seen = []
  for (const address of [OWNER, STRANGER]) {
    const first = await challengeFor(w, address)
    const answers = [
      await guess(first.browser, first.created.challengeId, '000000', address),
      await guess(first.browser, first.created.challengeId, '000001', address)
    ]
    const second = await challengeFor(w, address)
    answers.push(
      await guess(second.browser, second.created.challengeId, '000002', address)
    )
    seen.push(answers)
    // The counter exists for both under the same kind of key.
    const counters = w.store.transact((s) => [
      ...s.keysWithPrefix('counter:wrong:')
    ])
    assert.ok(counters.length >= 1)
  }
  assert.deepEqual(seen[0], seen[1])
  assert.deepEqual(seen[0], [GENERIC, GENERIC, GENERIC])
  const keys = w.store.transact((s) => [...s.keysWithPrefix('counter:wrong:')])
  assert.equal(keys.length, 2, 'one daily counter per address, listed or not')
  for (const key of keys) assert.ok(!key.includes('example.test'))
})

void test('the daily counter is purged with the other address-linked state', async () => {
  const w = await makeWorld({ config: { wrongGuessesPerDay: 4 } })
  const first = await challengeFor(w, OWNER)
  await guess(first.browser, first.created.challengeId, '000000', OWNER)
  assert.equal(
    w.store.transact((s) => [...s.keysWithPrefix('counter:wrong:')]).length,
    1
  )
  w.advance(DEFAULT_CONFIG.addressStateTtlMs + 1)
  await w.service.purge()
  assert.equal(
    w.store.transact((s) => [...s.keysWithPrefix('counter:wrong:')]).length,
    0
  )
})
