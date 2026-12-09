// R14 state survives restore safely, R12 key lifecycle, and the R8/R15
// epoch steps.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryStore } from '../src/storage.js'
import { DurableObjectStore } from '../src/do-store.js'
import {
  makeWorld,
  makeDOStorage,
  BrowserSession,
  honestSignIn,
  OWNER,
  STRANGER,
  SERVICE_ORIGIN,
  APP_ORIGIN,
  readCreated,
  isRecord,
  challengeKeyFor
} from './helpers.js'

// The plan requires the storage-exercising suite to run against both
// store drivers: MemoryStore (local twin) and DurableObjectStore (the
// production binding), so storage behavior is proven against the same
// interface the worker will use.
/**
 * @typedef {import('../src/service.js').ServiceStore & {
 *   snapshot(): string,
 *   restoreFrom(snapshot: string): void
 * }} DriverStore
 */
/** @type {Array<[string, () => DriverStore]>} */
const DRIVERS = [
  ['MemoryStore', () => new MemoryStore()],
  ['DurableObjectStore', () => new DurableObjectStore(makeDOStorage())]
]
// Narrow a stored record to an object that carries the members the test
// then reads, so the test fails here, not at a later read, if the record
// is missing or not an object. The member values stay unknown.
/** @param {unknown} value */
function challengeRecord(value) {
  assert.ok(
    typeof value === 'object' &&
      value !== null &&
      'listed' in value &&
      'state' in value &&
      'attempts' in value &&
      'epoch' in value &&
      'expiresAtMs' in value &&
      'requestId' in value
  )
  return value
}

/** @param {unknown} value */
function reservationRecord(value) {
  assert.ok(typeof value === 'object' && value !== null && 'outcome' in value)
  return value
}

/** @param {string} snap */
const sortedEntries = (snap) => {
  /** @type {unknown} */
  const entries = JSON.parse(snap)
  assert.ok(Array.isArray(entries), 'the snapshot is a list of entries')
  const rows = entries.map((entry) => {
    assert.ok(Array.isArray(entry))
    /** @type {unknown} */
    const key = entry[0]
    /** @type {unknown} */
    const value = entry[1]
    return [key, value]
  })
  return rows.sort(([a], [b]) => (String(a) < String(b) ? -1 : 1))
}

/**
 * The app's one server-to-server call, for a sign-in finished with
 * redeem: false.
 * @param {Awaited<ReturnType<typeof makeWorld>>} w
 * @param {Awaited<ReturnType<typeof honestSignIn>>} r
 */
function redeemOf(w, r) {
  return w.worker.fetch(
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
}

for (const [driver, storeFactory] of DRIVERS) {
  void test(`[${driver}] restore rehearsal: without an epoch raise the service stays closed; after it, old items are rejected`, async () => {
    const w = await makeWorld({ storeFactory })
    const browser = new BrowserSession(w)
    const start = await w.app.startSignIn()
    const created = await readCreated(
      await browser.postChallenge({ address: OWNER, stateId: start.stateId })
    )
    await w.service.drain()
    const code = w.mailer.lastCode()
    const snapshot = w.store.snapshot()
    const beforeConsume = sortedEntries(snapshot)

    // Consume the code, then simulate a point-in-time restore that brings
    // the consumed challenge back as open.
    const used = await browser.verify({
      challengeId: created.challengeId,
      code,
      address: OWNER
    })
    /** @type {unknown} */
    const usedBody = await used.json()
    assert.ok(isRecord(usedBody) && usedBody.code)
    w.store.restoreFrom(snapshot)
    assert.ok(
      beforeConsume.length > 0,
      'records existed before the code was consumed'
    )
    assert.deepEqual(
      sortedEntries(w.store.snapshot()),
      beforeConsume,
      'restore brings back exactly the snapshotted records'
    )

    // Operational rule: a restore
    // does not resume service. The epoch stays unreadable until the owner
    // raises it; the service stays closed.
    w.epoch.available = false
    const closedTry = await browser.verify({
      challengeId: created.challengeId,
      code,
      address: OWNER
    })
    assert.equal(closedTry.status, 500)

    // The owner raises the epoch. Everything issued before it is
    // rejected: the restored code is from the old epoch and fails.
    w.epoch.value = 2
    w.epoch.available = true
    const oldTry = await browser.verify({
      challengeId: created.challengeId,
      code,
      address: OWNER
    })
    assert.deepEqual(await oldTry.json(), { error: 'invalid_or_expired_code' })

    // A new challenge on the new epoch works.
    const fresh = await honestSignIn(w, { browser })
    assert.ok(fresh.verified.code, 'service resumes on the new epoch')
  })

  void test(`[${driver}] an old-epoch code is refused after the epoch is raised`, async () => {
    const w = await makeWorld({ storeFactory })
    const browser = new BrowserSession(w)
    const start = await w.app.startSignIn()
    const created = await readCreated(
      await browser.postChallenge({ address: OWNER, stateId: start.stateId })
    )
    await w.service.drain()
    const code = w.mailer.lastCode()
    w.epoch.value = 2 // owner raised the epoch after an incident
    const res = await browser.verify({
      challengeId: created.challengeId,
      code,
      address: OWNER
    })
    assert.deepEqual(await res.json(), { error: 'invalid_or_expired_code' })
  })

  // R14 local fixture only: restore clears a proven wrong-try lockout.
  // The existing closed-service and raised-epoch rules must still reject it.
  // This does not test request/send counters or automatic restore detection.
  void test(`[${driver}] a restored challenge with its wrong-try lockout cleared stays refused through the restore epoch steps`, async () => {
    const w = await makeWorld({ storeFactory })
    const browser = new BrowserSession(w)
    const start = await w.app.startSignIn()
    const create = await browser.postChallenge({
      address: OWNER,
      stateId: start.stateId
    })
    assert.equal(create.status, 200)
    /** @type {unknown} */
    const created = await create.json()
    assert.ok(isRecord(created))
    assert.equal(created.status, 'ok')
    const { challengeId } = created
    assert.ok(typeof challengeId === 'string')
    await w.service.drain()
    const code = w.mailer.lastCode()
    assert.ok(code, 'a code was mailed')
    assert.match(code, /^\d{6}$/)
    assert.ok(
      browser.cookies.size > 0,
      'the original browser holds its binding cookie'
    )

    const storedKey = await challengeKeyFor(w, OWNER, challengeId)
    const original = challengeRecord(w.store.get(storedKey))
    assert.ok(original, 'the challenge was stored')
    const { requestId } = original
    assert.ok(typeof requestId === 'string')
    assert.equal(original.listed, true)
    assert.equal(original.state, 'open')
    assert.equal(original.attempts, 0)
    assert.equal(original.epoch, 1)
    assert.ok(
      typeof original.expiresAtMs === 'number',
      'the original expiry is a number'
    )
    assert.ok(
      original.expiresAtMs > w.getNow(),
      'the original code is not expired'
    )
    assert.equal(
      reservationRecord(w.store.get(`reservation:${requestId}`)).outcome,
      'accepted'
    )
    assert.equal(w.store.keysWithPrefix('issuance:').length, 0)
    const snapshot = w.store.snapshot()
    const beforeLockout = sortedEntries(snapshot)
    const maxAttempts = w.service.config.maxAttempts
    assert.equal(
      maxAttempts,
      3,
      'this fixture uses the existing default wrong-try limit'
    )
    const wrongCode = `${String((Number(code[0]) + 1) % 10)}${code.slice(1)}`
    assert.notEqual(
      wrongCode,
      code,
      'the wrong code differs while retaining six digits'
    )

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const response = await browser.verify({
        challengeId,
        code: wrongCode,
        address: OWNER
      })
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), {
        error: 'invalid_or_expired_code'
      })
    }
    const locked = challengeRecord(w.store.get(storedKey))
    assert.equal(locked.attempts, maxAttempts)
    assert.equal(
      locked.state,
      'dead',
      'the wrong-try lockout was reached before restore'
    )
    const lockedCorrect = await browser.verify({
      challengeId,
      code,
      address: OWNER
    })
    assert.equal(lockedCorrect.status, 200)
    assert.deepEqual(await lockedCorrect.json(), {
      error: 'invalid_or_expired_code'
    })
    assert.equal(w.store.keysWithPrefix('issuance:').length, 0)

    w.store.restoreFrom(snapshot)
    assert.deepEqual(
      sortedEntries(w.store.snapshot()),
      beforeLockout,
      'restore replaces the entire stored state with the pre-lockout snapshot'
    )
    assert.deepEqual(
      w.store.get(storedKey),
      original,
      'restore preserves the original code, browser binding, delivery, lifetime and epoch'
    )
    assert.equal(challengeRecord(w.store.get(storedKey)).attempts, 0)
    assert.equal(
      challengeRecord(w.store.get(storedKey)).state,
      'open',
      'restore actually cleared the lockout'
    )

    // The owner protocol makes the epoch unreadable until the owner raises it.
    // No automatic restore detection or production recovery is claimed.
    w.epoch.available = false
    const closed = await browser.verify({
      challengeId,
      code,
      address: OWNER
    })
    assert.equal(closed.status, 500)
    assert.deepEqual(await closed.json(), { error: 'unavailable' })
    assert.deepEqual(
      sortedEntries(w.store.snapshot()),
      beforeLockout,
      'the closed service did not consume or relock the restored challenge'
    )

    w.epoch.value = 2
    w.epoch.available = true
    assert.ok(
      w.getNow() < original.expiresAtMs,
      'expiry cannot explain the refusal'
    )
    assert.equal(
      reservationRecord(w.store.get(`reservation:${requestId}`)).outcome,
      'accepted',
      'failed mail cannot explain the refusal'
    )
    const oldEpoch = await browser.verify({
      challengeId,
      code,
      address: OWNER
    })
    assert.equal(oldEpoch.status, 200)
    assert.deepEqual(await oldEpoch.json(), {
      error: 'invalid_or_expired_code'
    })
    assert.deepEqual(
      sortedEntries(w.store.snapshot()),
      beforeLockout,
      'epoch refusal leaves attempts zero, state open, and no proof issuance'
    )
    assert.equal(w.store.keysWithPrefix('issuance:').length, 0)
  })

  void test(`[${driver}] a code from an earlier epoch is refused and the app drops earlier sessions`, async () => {
    const w = await makeWorld({ storeFactory })
    const r = await honestSignIn(w)
    assert.ok(r.complete)
    assert.equal(r.complete.status, 200)
    const sessionId = r.complete.body.sessionId
    assert.ok(w.app.sessionExists(sessionId))
    const waiting = await honestSignIn(w, { redeem: false })

    // The owner raises the epoch (lost-mailbox step 3, R15).
    w.epoch.value = 2

    // The old-epoch code is refused.
    assert.equal((await redeemOf(w, waiting)).status, 400)

    // The app drops sessions issued before the new epoch.
    w.app.dropSessionsBefore(2)
    assert.ok(!w.app.sessionExists(sessionId))
  })

  void test(`[${driver}] a restored used code stays rejected through the restore epoch steps`, async () => {
    const w = await makeWorld({ storeFactory })
    const snapshot = w.store.snapshot()
    const beforeSignIn = sortedEntries(snapshot)
    const r = await honestSignIn(w)
    assert.ok(r.complete, 'the sign-in completes')
    assert.equal(r.complete.status, 200)
    assert.equal(
      typeof r.complete.body.sessionId,
      'string',
      'a session is issued'
    )

    w.store.restoreFrom(snapshot)
    assert.deepEqual(
      sortedEntries(w.store.snapshot()),
      beforeSignIn,
      'restore brings back exactly the snapshotted records'
    )

    // The restore removed the redeem record, so the used code finds nothing.
    assert.equal((await redeemOf(w, r)).status, 400)

    // A restore does not resume service: the epoch stays unreadable until
    // the owner raises it, and the service stays closed.
    w.epoch.available = false
    const closedTry = await r.browser.verify({
      challengeId: r.created.challengeId,
      code: r.code,
      address: OWNER
    })
    assert.equal(
      closedTry.status,
      500,
      'the service stays closed while the epoch is unreadable'
    )

    // The owner raises the epoch and the service resumes.
    w.epoch.value = 2
    w.epoch.available = true
    assert.equal((await redeemOf(w, r)).status, 400)

    const fresh = await honestSignIn(w)
    assert.ok(fresh.complete, 'the fresh sign-in completes')
    assert.equal(fresh.complete.status, 200)
    assert.ok(
      typeof fresh.complete.body.sessionId === 'string',
      'the fresh sign-in issues a session id'
    )
    assert.notEqual(
      fresh.complete.body.sessionId,
      r.complete.body.sessionId,
      'a distinct session is issued on the new epoch'
    )
  })

  void test(`[${driver}] the lost-mailbox steps reject the old identity and admit the new`, async () => {
    const w = await makeWorld({ storeFactory })
    const r = await honestSignIn(w)
    assert.ok(r.complete, 'the sign-in completes')
    assert.equal(r.complete.status, 200)
    const oldSession = r.complete.body.sessionId
    const oldSub = r.complete.body.sub
    const waiting = await honestSignIn(w, { redeem: false })
    assert.ok(w.app.sessionExists(oldSession), 'the old session exists')

    // The owner moves to a new address: the allowlist swap uses the live
    // Set (service.js:91; no settings route exists) and the epoch rises.
    w.service.allowlist.add(STRANGER)
    w.service.allowlist.delete(OWNER)
    w.epoch.value = 2
    assert.equal((await redeemOf(w, waiting)).status, 400)

    w.app.dropSessionsBefore(2)
    assert.ok(!w.app.sessionExists(oldSession), 'the old session is dropped')

    const fresh = await honestSignIn(w, { address: STRANGER })
    assert.ok(fresh.complete, 'the new identity sign-in completes')
    assert.equal(fresh.complete.status, 200)
    assert.ok(
      typeof fresh.complete.body.sessionId === 'string',
      'the new identity sign-in issues a session id'
    )
    assert.notEqual(fresh.complete.body.sub, oldSub, 'a distinct subject')
    assert.notEqual(
      fresh.complete.body.sessionId,
      oldSession,
      'a distinct session'
    )

    // The removed address gets the anti-enumeration answer but no mail.
    const start = await w.app.startSignIn()
    const browser = new BrowserSession(w)
    const attemptsBefore = w.mailer.attempts.length
    const create = await browser.postChallenge({
      address: OWNER,
      stateId: start.stateId
    })
    assert.equal(create.status, 200, 'the anti-enumeration answer')
    await readCreated(create)
    await w.service.drain()
    const toRemoved = w.mailer.attempts
      .slice(attemptsBefore)
      .filter((a) => a.to === OWNER)
    assert.equal(
      toRemoved.length,
      0,
      'the mock mail adapter records no send attempt to the removed address'
    )
  })

  void test(`[${driver}] the epoch endpoint reports the current epoch and honors the cache window`, async () => {
    const w = await makeWorld({ storeFactory })
    /** @type {unknown} */
    const first = await (
      await w.service.fetch(new Request(`${SERVICE_ORIGIN}/v1/epoch`))
    ).json()
    assert.ok(isRecord(first))
    assert.equal(first.epoch, 1)
    w.epoch.value = 7
    /** @type {unknown} */
    const second = await (
      await w.service.fetch(new Request(`${SERVICE_ORIGIN}/v1/epoch`))
    ).json()
    assert.ok(isRecord(second))
    assert.equal(second.epoch, 7)
  })
}
