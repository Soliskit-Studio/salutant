// Create-path cost on the Durable Object store: a new sign-in request
// writes only its own rows, and a prefix listing is a key range the
// SQLite index can answer, not a LIKE over every row.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DurableObjectStore } from '../src/do-store.js'
import { makeDOStorage, makeWorld, BrowserSession, OWNER } from './helpers.js'

void test('a new sign-in request writes the same number of rows however many challenges are stored', async () => {
  const storage = makeDOStorage()
  const w = await makeWorld({
    storeFactory: () => new DurableObjectStore(storage),
    config: {
      requestsPerSourcePerHour: 1000,
      requestsPerAddressPerHour: 1000,
      activeChallengesPerAddress: 1000,
      sendsPerAddressPer30Minutes: 1000,
      sendsPerDay: 1000
    }
  })
  /** @param {number} n */
  async function startOne(n) {
    const browser = new BrowserSession(w)
    const start = await w.app.startSignIn()
    storage.writes = 0
    const res = await browser.postChallenge({
      address: n % 2 ? OWNER : 'unlisted@example.test',
      stateId: start.stateId
    })
    assert.equal(res.status, 200)
    return storage.writes
  }
  await startOne(1) // first requests create the counters
  const few = await startOne(3)
  for (let n = 4; n <= 12; n++) await startOne(n)
  const many = await startOne(13)
  assert.equal(many, few, 'writes do not grow with the stored challenges')
})

void test('a prefix listing is a key range query, never LIKE', () => {
  const storage = makeDOStorage()
  /** @type {string[]} */
  const queries = []
  const run = storage.sql.exec
  storage.sql.exec = (query, ...params) => {
    queries.push(query)
    return run(query, ...params)
  }
  const store = new DurableObjectStore(storage)
  store.set('a%b:1', 1)
  store.set('a%b:2', 2)
  store.set('axb:1', 3)
  store.set('a_b:1', 4)
  assert.deepEqual(store.keysWithPrefix('a%b:').sort(), ['a%b:1', 'a%b:2'])
  assert.deepEqual(store.keysWithPrefix('a_b:'), ['a_b:1'])
  assert.deepEqual(store.keysWithPrefix('a').length, 4)
  assert.equal(store.keysWithPrefix('').length, 4, 'the empty prefix lists all')
  assert.ok(
    queries.filter((q) => /SELECT key/.test(q)).every((q) => !/LIKE/i.test(q)),
    'no LIKE in any listing query'
  )
})
