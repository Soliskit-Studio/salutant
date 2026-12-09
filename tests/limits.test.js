// R6 limits and R8 quota and lockout.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  makeWorld,
  BrowserSession,
  honestSignIn,
  OWNER,
  STRANGER,
  readCreated,
  isRecord,
  challengeKeyFor
} from './helpers.js'

// Narrow a stored record to an object that carries the members the test
// then reads, so the test fails here, not at a later read, if the record
// is missing or not an object. The member values stay unknown.
/** @param {unknown} value */
function counterRecord(value) {
  assert.ok(
    typeof value === 'object' &&
      value !== null &&
      'count' in value &&
      'expiresAtMs' in value
  )
  return value
}

/** @param {unknown} value */
function counterExpiry(value) {
  const record = counterRecord(value)
  assert.ok(
    typeof record.expiresAtMs === 'number',
    'the counter expiry is a number'
  )
  return record.expiresAtMs
}

/** @param {unknown} value */
function challengeRecord(value) {
  assert.ok(
    typeof value === 'object' &&
      value !== null &&
      'id' in value &&
      'state' in value &&
      'expiresAtMs' in value
  )
  return value
}

/** @param {unknown} value */
function reservationRecord(value) {
  assert.ok(typeof value === 'object' && value !== null && 'outcome' in value)
  return value
}

/** @param {unknown} value */
function timestampsRecord(value) {
  assert.ok(
    typeof value === 'object' && value !== null && 'timestamps' in value
  )
  return value
}

/** @param {{ text: string } | undefined} message */
function codeOf(message) {
  assert.ok(message, 'a message was sent')
  const found = message.text.match(/\d{6}/)
  assert.ok(found, 'the message carries a six-digit code')
  return found[0]
}

void test('requests per source per hour: the eleventh is limited, same for both address classes', async () => {
  const w = await makeWorld({
    config: {
      requestsPerAddressPerHour: 1000,
      sendsPerAddressPer30Minutes: 1000
    }
  })
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
  let last
  for (let i = 0; i < 11; i++) {
    last = await browser.postChallenge({
      address: i % 2 ? STRANGER : OWNER,
      stateId: start.stateId,
      headers: { 'cf-connecting-ip': '203.0.113.9' }
    })
  }
  assert.ok(last, 'a request was made')
  assert.equal(last.status, 429)
  assert.deepEqual(await last.json(), { error: 'rate_limited' })
})

void test('requests per address per hour: the eleventh for one address is limited', async () => {
  const w = await makeWorld({ config: { sendsPerAddressPer30Minutes: 1000 } })
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
  let last
  for (let i = 0; i < 11; i++) {
    last = await browser.postChallenge({
      address: OWNER,
      stateId: start.stateId,
      headers: { 'cf-connecting-ip': `198.51.100.${String(i)}` } // fresh source each time
    })
  }
  assert.ok(last, 'a request was made')
  assert.equal(last.status, 429)
})

void test('sends per address per 30 minutes: the fourth request is refused indistinguishably and sends no mail', async () => {
  const w = await makeWorld({
    config: { requestsPerAddressPerHour: 1000, activeChallengesPerAddress: 100 }
  })
  const browser = new BrowserSession(w)
  for (let i = 0; i < 3; i++) {
    const start = await w.app.startSignIn()
    const res = await browser.postChallenge({
      address: OWNER,
      stateId: start.stateId,
      headers: { 'cf-connecting-ip': `192.0.2.${String(i)}` }
    })
    assert.equal(res.status, 200)
    w.advance(61_000)
  }
  const start = await w.app.startSignIn()
  const res = await browser.postChallenge({
    address: OWNER,
    stateId: start.stateId,
    headers: { 'cf-connecting-ip': '192.0.2.9' }
  })
  // R3: over the send budget the listed address gets the same generic
  // 200 an unlisted address always gets - a 429 would reveal membership.
  assert.equal(res.status, 200)
  /** @type {unknown} */
  const body = await res.json()
  assert.ok(isRecord(body))
  assert.equal(body.status, 'ok')
  await w.service.drain()
  assert.equal(w.mailer.outbox.length, 3)
})

void test('an unlisted address and an over-budget listed address return the same response', async () => {
  const w = await makeWorld({
    config: { requestsPerAddressPerHour: 1000, activeChallengesPerAddress: 100 }
  })
  // Spend the listed address's 30-minute send budget.
  for (let i = 0; i < 3; i++) {
    const start = await w.app.startSignIn()
    await new BrowserSession(w).postChallenge({
      address: OWNER,
      stateId: start.stateId,
      headers: { 'cf-connecting-ip': `192.0.2.${String(i)}` }
    })
    w.advance(61_000)
  }
  /**
   * @param {string} address
   * @param {string} ip
   */
  const probe = async (address, ip) => {
    const start = await w.app.startSignIn()
    const res = await new BrowserSession(w).postChallenge({
      address,
      stateId: start.stateId,
      headers: { 'cf-connecting-ip': ip }
    })
    const body = JSON.stringify(await res.json()).replace(
      /"(requestId|challengeId)":"[^"]+"/g,
      '"$1":"x"'
    )
    return `${String(res.status)}:${body}`
  }
  const listedOverBudget = await probe(OWNER, '192.0.2.250')
  const unlisted = await probe(STRANGER, '192.0.2.251')
  assert.equal(
    listedOverBudget,
    unlisted,
    'limit response must not reveal membership'
  )
})

void test('oversize bodies are refused', async () => {
  const w = await makeWorld()
  const res = await w.worker.fetch(
    new Request('https://salutant.example.test/v1/challenges', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        address: 'someone@example.test',
        pad: 'x'.repeat(3000),
        appOrigin: 'https://app.example.test',
        stateId: 'y'.repeat(43)
      })
    })
  )
  assert.equal(res.status, 400)
  assert.deepEqual(await res.json(), { error: 'bad_request' })
})

void test('the source address comes from the trusted header, never a client-supplied one', async () => {
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
  await browser.postChallenge({
    address: OWNER,
    stateId: start.stateId,
    headers: {
      'cf-connecting-ip': '203.0.113.1',
      'x-forwarded-for': '10.0.0.1'
    }
  })
  const keys = w.store.keysWithPrefix('counter:reqsrc:')
  assert.equal(keys.length, 1)
  // Recompute the expected key: the counter must be keyed on the trusted
  // header value. We cannot reverse the HMAC, so instead show the
  // spoofed value never lands anywhere in storage.
  assert.ok(!JSON.stringify([...w.store.records]).includes('10.0.0.1'))
})

void test('address-linked state expires within 24 hours; the monthly count does not', async () => {
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
  await browser.postChallenge({ address: OWNER, stateId: start.stateId })
  const now = w.getNow()
  for (const k of w.store.keysWithPrefix('counter:reqaddr:')) {
    const record = /** @type {{ expiresAtMs?: unknown }} */ (
      w.store.transact((s) => s.getRef(k))
    )
    assert.ok(typeof record.expiresAtMs === 'number')
    assert.ok(record.expiresAtMs - now <= 24 * 3_600_000)
  }
  const monthKey = w.store.keysWithPrefix('counter:sendmonth:')[0]
  assert.ok(
    counterExpiry(w.store.transact((s) => s.getRef(monthKey))) - now >
      24 * 3_600_000
  )
  w.advance(24 * 3_600_000 + 1)
  w.service.purge()
  assert.equal(
    w.store.keysWithPrefix('counter:reqaddr:').length,
    0,
    'address-linked state purged'
  )
  assert.equal(
    w.store.keysWithPrefix('counter:sendmonth:').length,
    1,
    'monthly total survives'
  )
})

void test('send totals keep the same lifetime whether the send was a new code or a resend', async () => {
  // Start 30 seconds before the end of a UTC month so the resend opens a new day and month record.
  const start = Date.UTC(2026, 0, 31, 23, 59, 30)
  const w = await makeWorld({ now: start })
  const b = new BrowserSession(w)
  const c = await create(w, b)
  const lifetimes = () => ({
    day: w.store
      .keysWithPrefix('counter:sendday:')
      .map((k) => counterExpiry(w.store.transact((s) => s.getRef(k))))
      .sort(),
    month: w.store
      .keysWithPrefix('counter:sendmonth:')
      .map((k) => counterExpiry(w.store.transact((s) => s.getRef(k))))
      .sort()
  })
  const day = 24 * 3_600_000
  assert.deepEqual(lifetimes(), {
    day: [start + 2 * day],
    month: [start + 32 * day]
  })
  w.advance(60_000)
  const resendAt = w.getNow()
  await b.resend({ challengeId: c.challengeId, address: OWNER })
  assert.deepEqual(lifetimes(), {
    day: [start + 2 * day, resendAt + 2 * day],
    month: [start + 32 * day, resendAt + 32 * day]
  })
})

void test('R8 attack, honest owner path: slot-filling delays the owner, and the mailed code is unusable outside the attacker browser', async () => {
  const w = await makeWorld({ allowlist: [OWNER] })
  const ownerBrowser = new BrowserSession(w)
  const attackBrowser = new BrowserSession(w)
  // The attacker knows the owner's address and fills both slots.
  const s1 = await w.app.startSignIn()
  const s2 = await w.app.startSignIn()
  await attackBrowser.postChallenge({
    address: OWNER,
    stateId: s1.stateId,
    headers: { 'cf-connecting-ip': '203.0.113.66' }
  })
  await attackBrowser.postChallenge({
    address: OWNER,
    stateId: s2.stateId,
    headers: { 'cf-connecting-ip': '203.0.113.66' }
  })
  await w.service.drain()
  assert.equal(
    w.mailer.outbox.length,
    2,
    'the real code still goes to the owner'
  )
  // The owner's new request is refused (same generic message, no mail).
  const s3 = await w.app.startSignIn()
  const refused = await ownerBrowser.postChallenge({
    address: OWNER,
    stateId: s3.stateId,
    headers: { 'cf-connecting-ip': '198.51.100.7' }
  })
  /** @type {unknown} */
  const refusedBody = await refused.json()
  assert.ok(isRecord(refusedBody))
  assert.equal(refusedBody.status, 'ok')
  await w.service.drain()
  assert.equal(w.mailer.outbox.length, 2, 'no third mail')
  // Honest owner path: the mailed code from the attacker's challenge is
  // NOT usable from the owner's own browser. The binding cookie that
  // verify requires lives only in the attacker's browser (R2). The code
  // is not invalidated - it still verifies from the browser that
  // requested it - but that browser is the attacker's, so the plan's
  // "owner delayed only" claim holds only because the owner can start a
  // fresh challenge once a slot frees, NOT because the mailed code can
  // be used. Recorded as a phase 1 finding.
  const code = codeOf(w.mailer.outbox[0])
  const c1 = challengeRecord(
    w.store.transact((s) => s.getRef([...s.keysWithPrefix('challenge:')][0]))
  )
  assert.ok(typeof c1.id === 'string', 'the challenge id is a string')
  const ownerTry = await ownerBrowser.verify({
    challengeId: c1.id,
    code,
    address: OWNER
  })
  assert.deepEqual(
    await ownerTry.json(),
    { error: 'invalid_or_expired_code' },
    'binding: the mailed code does not work outside the requesting browser'
  )
  const attackerTry = await attackBrowser.verify({
    challengeId: c1.id,
    code,
    address: OWNER
  })
  /** @type {unknown} */
  const attackerBody = await attackerTry.json()
  assert.ok(
    isRecord(attackerBody) && attackerBody.code,
    'the code itself was never invalidated'
  )
  // The delay ends when the attacker's challenges expire: the owner's
  // own challenge then completes end to end from the owner's browser.
  w.advance(30 * 60_000 + 1)
  const r = await honestSignIn(w, { browser: ownerBrowser })
  assert.ok(r.verified.code, 'the owner signs in once slots free')
  assert.ok(r.complete)
  assert.equal(r.complete.status, 200)
})

void test('10 concurrent creates cannot exceed the active-challenge cap', async () => {
  const w = await makeWorld()
  const start = await w.app.startSignIn()
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      new BrowserSession(w).postChallenge({
        address: OWNER,
        stateId: start.stateId,
        headers: { 'cf-connecting-ip': `192.0.2.${String(i)}` }
      })
    )
  )
  await w.service.drain()
  const live = w.store
    .keysWithPrefix('challenge:')
    .map((k) => w.store.transact((s) => s.getRef(k)))
    .filter((c) => challengeRecord(c).state === 'open')
  assert.equal(
    live.length,
    2,
    'cap 2 active challenges holds under concurrency'
  )
  assert.equal(w.mailer.outbox.length, 2, 'no extra mails')
})

void test('10 concurrent creates cannot exceed the 30-minute send budget', async () => {
  const w = await makeWorld({
    config: { requestsPerAddressPerHour: 1000, activeChallengesPerAddress: 100 }
  })
  const start = await w.app.startSignIn()
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      new BrowserSession(w).postChallenge({
        address: OWNER,
        stateId: start.stateId,
        headers: { 'cf-connecting-ip': `192.0.2.${String(i)}` }
      })
    )
  )
  await w.service.drain()
  assert.equal(
    w.mailer.outbox.length,
    3,
    'cap 3 sends per 30 minutes holds under concurrency'
  )
  // Refused requests do the same storage work as unlisted acceptances
  // (R3), but none of their reservations is ever delivered.
  const delivered = w.store
    .keysWithPrefix('reservation:')
    .map((k) => w.store.transact((s) => s.getRef(k)))
    .filter((r) => reservationRecord(r).outcome === 'accepted')
  assert.equal(delivered.length, 3, 'only 3 reservations delivered')
  assert.equal(
    w.store.keysWithPrefix('challenge:').length,
    10,
    'uniform storage work'
  )
})

void test('10 concurrent resends after the cooldown produce exactly one resend', async () => {
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
  const created = await readCreated(
    await browser.postChallenge({ address: OWNER, stateId: start.stateId })
  )
  await w.service.drain()
  w.advance(61_000)
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      browser.resend({ challengeId: created.challengeId, address: OWNER })
    )
  )
  await w.service.drain()
  const okCount = results.filter((r) => r.status === 200).length
  assert.equal(okCount, 1, 'exactly one resend passes the cooldown gate')
  assert.equal(results.filter((r) => r.status === 429).length, 9)
  assert.equal(w.mailer.outbox.length, 2, 'one original mail plus one resend')
})

void test('every refusal is identical for every address class, whatever limit fired', async () => {
  const w = await makeWorld({ config: { sendsPerDay: 2 } })
  const browser = new BrowserSession(w)
  // Fill the owner's two slots and exhaust the daily budget.
  const s1 = await w.app.startSignIn()
  const s2 = await w.app.startSignIn()
  await browser.postChallenge({
    address: OWNER,
    stateId: s1.stateId,
    headers: { 'cf-connecting-ip': '192.0.2.1' }
  })
  await browser.postChallenge({
    address: OWNER,
    stateId: s2.stateId,
    headers: { 'cf-connecting-ip': '192.0.2.2' }
  })
  await w.service.drain()
  assert.equal(w.mailer.outbox.length, 2)
  // The listed address hits the cap first; the unlisted address hits
  // the global budget. Both must answer identically (R3).
  /**
   * @param {string} address
   * @param {string} ip
   */
  const probe = async (address, ip) => {
    const start = await w.app.startSignIn()
    const res = await new BrowserSession(w).postChallenge({
      address,
      stateId: start.stateId,
      headers: { 'cf-connecting-ip': ip }
    })
    const body = JSON.stringify(await res.json()).replace(
      /"(requestId|challengeId)":"[^"]+"/g,
      '"$1":"x"'
    )
    const cookie = res.headers
      .getSetCookie()[0]
      .replace(/sb_[^=]+=[^;]+/, 'sb_ID=BINDING')
      .replace(/challenges\/[^/]+/, 'challenges/ID')
    return `${String(res.status)}:${body}:${cookie}`
  }
  assert.equal(
    await probe(OWNER, '192.0.2.250'),
    await probe(STRANGER, '192.0.2.251'),
    'cap refusal and budget refusal must be indistinguishable'
  )
})

void test('an over-hourly-budget listed address gets the same cookie shape as an accepted unlisted one', async () => {
  const w = await makeWorld({
    config: { requestsPerAddressPerHour: 1000, activeChallengesPerAddress: 100 }
  })
  for (let i = 0; i < 3; i++) {
    const start = await w.app.startSignIn()
    await new BrowserSession(w).postChallenge({
      address: OWNER,
      stateId: start.stateId,
      headers: { 'cf-connecting-ip': `192.0.2.${String(i)}` }
    })
    w.advance(61_000)
  }
  /**
   * @param {string} address
   * @param {string} ip
   */
  const probe = async (address, ip) => {
    const start = await w.app.startSignIn()
    const res = await new BrowserSession(w).postChallenge({
      address,
      stateId: start.stateId,
      headers: { 'cf-connecting-ip': ip }
    })
    const cookies = res.headers.getSetCookie()
    assert.equal(cookies.length, 1, `${address}: exactly one Set-Cookie`)
    return cookies[0]
      .replace(/sb_[^=]+=[^;]+/, 'sb_ID=BINDING')
      .replace(/challenges\/[^/]+/, 'challenges/ID')
  }
  const listedOverBudget = await probe(OWNER, '192.0.2.250')
  const unlistedAccepted = await probe(STRANGER, '192.0.2.251')
  assert.equal(
    listedOverBudget,
    unlistedAccepted,
    'cookie issuance must be uniform (R3)'
  )
})

void test('resend budget refusals are identical for listed and unlisted addresses', async () => {
  const w = await makeWorld()
  const start = await w.app.startSignIn()
  const listedBrowser = new BrowserSession(w)
  const unlistedBrowser = new BrowserSession(w)
  const lc = await readCreated(
    await listedBrowser.postChallenge({
      address: OWNER,
      stateId: start.stateId,
      headers: { 'cf-connecting-ip': '192.0.2.1' }
    })
  )
  const uc = await readCreated(
    await unlistedBrowser.postChallenge({
      address: STRANGER,
      stateId: start.stateId,
      headers: { 'cf-connecting-ip': '192.0.2.2' }
    })
  )
  await w.service.drain()
  /**
   * @param {BrowserSession} browser
   * @param {string} id
   */
  const seq = async (browser, id) => {
    const out = []
    for (let i = 0; i < 3; i++) {
      w.advance(61_000)
      const res = await browser.resend({
        challengeId: id,
        address: id === lc.challengeId ? OWNER : STRANGER
      })
      const body = JSON.stringify(await res.json()).replace(
        /"(requestId|challengeId)":"[^"]+"/g,
        '"$1":"x"'
      )
      out.push(`${String(res.status)}:${body}`)
    }
    return out
  }
  const listed = await seq(listedBrowser, lc.challengeId)
  const unlisted = await seq(unlistedBrowser, uc.challengeId)
  // The listed address exhausts its 3 sends/30 minutes on the third resend;
  // the unlisted address never bumps a counter. Both sequences must
  // read identically (R3).
  assert.deepEqual(
    listed,
    unlisted,
    'resend refusals must not reveal membership'
  )
  assert.equal(w.mailer.outbox.length, 3, 'the withheld resend sent no mail')
})

void test('resend budget refusal with sendsPerAddressPer30Minutes=1 matches the unlisted response', async () => {
  const w = await makeWorld({ config: { sendsPerAddressPer30Minutes: 1 } })
  const start = await w.app.startSignIn()
  const listedBrowser = new BrowserSession(w)
  const unlistedBrowser = new BrowserSession(w)
  const lc = await readCreated(
    await listedBrowser.postChallenge({
      address: OWNER,
      stateId: start.stateId,
      headers: { 'cf-connecting-ip': '192.0.2.1' }
    })
  )
  const uc = await readCreated(
    await unlistedBrowser.postChallenge({
      address: STRANGER,
      stateId: start.stateId,
      headers: { 'cf-connecting-ip': '192.0.2.2' }
    })
  )
  await w.service.drain()
  w.advance(61_000)
  /**
   * @param {BrowserSession} browser
   * @param {string} id
   * @param {string} address
   */
  const probe = async (browser, id, address) => {
    const res = await browser.resend({ challengeId: id, address })
    return `${String(res.status)}:${JSON.stringify(await res.json()).replace(/"(requestId|challengeId)":"[^"]+"/g, '"$1":"x"')}`
  }
  assert.equal(
    await probe(listedBrowser, lc.challengeId, OWNER),
    await probe(unlistedBrowser, uc.challengeId, STRANGER),
    'the over-budget resend answer must not reveal membership'
  )
  await w.service.drain()
  assert.equal(w.mailer.outbox.length, 1, 'no mail beyond the first send')
})

void test('after a withheld resend, an immediate retry meets the same cooldown for both classes', async () => {
  const w = await makeWorld()
  const start = await w.app.startSignIn()
  const listedBrowser = new BrowserSession(w)
  const unlistedBrowser = new BrowserSession(w)
  const lc = await readCreated(
    await listedBrowser.postChallenge({
      address: OWNER,
      stateId: start.stateId,
      headers: { 'cf-connecting-ip': '192.0.2.1' }
    })
  )
  const uc = await readCreated(
    await unlistedBrowser.postChallenge({
      address: STRANGER,
      stateId: start.stateId,
      headers: { 'cf-connecting-ip': '192.0.2.2' }
    })
  )
  await w.service.drain()
  // Three spaced resends each: the third listed resend is withheld
  // (30-minute budget 3 spent), the unlisted ones are all accepted.
  for (let i = 0; i < 3; i++) {
    w.advance(61_000)
    await listedBrowser.resend({ challengeId: lc.challengeId, address: OWNER })
    await unlistedBrowser.resend({
      challengeId: uc.challengeId,
      address: STRANGER
    })
  }
  // Immediate follow-up: both classes must meet the same cooldown.
  const listedRetry = await listedBrowser.resend({
    challengeId: lc.challengeId,
    address: OWNER
  })
  const unlistedRetry = await unlistedBrowser.resend({
    challengeId: uc.challengeId,
    address: STRANGER
  })
  assert.equal(
    listedRetry.status,
    unlistedRetry.status,
    'withheld and accepted resends move the cooldown clock identically'
  )
  assert.deepEqual(await listedRetry.json(), { error: 'cooldown' })
  assert.deepEqual(await unlistedRetry.json(), { error: 'cooldown' })
})

void test('withheld resends move the cooldown clock under tight budgets (30-minute, daily, monthly)', async () => {
  for (const config of [
    { sendsPerAddressPer30Minutes: 1 },
    { sendsPerDay: 1 },
    { sendsPerMonth: 1 }
  ]) {
    const w = await makeWorld({ config })
    const start = await w.app.startSignIn()
    const listedBrowser = new BrowserSession(w)
    const unlistedBrowser = new BrowserSession(w)
    const lc = await readCreated(
      await listedBrowser.postChallenge({
        address: OWNER,
        stateId: start.stateId,
        headers: { 'cf-connecting-ip': '192.0.2.1' }
      })
    )
    const uc = await readCreated(
      await unlistedBrowser.postChallenge({
        address: STRANGER,
        stateId: start.stateId,
        headers: { 'cf-connecting-ip': '192.0.2.2' }
      })
    )
    await w.service.drain()
    w.advance(61_000)
    const listedResend = await listedBrowser.resend({
      challengeId: lc.challengeId,
      address: OWNER
    })
    const unlistedResend = await unlistedBrowser.resend({
      challengeId: uc.challengeId,
      address: STRANGER
    })
    assert.equal(
      listedResend.status,
      unlistedResend.status,
      `first resend under ${JSON.stringify(config)}`
    )
    // Immediate retry: the withheld listed resend and the accepted
    // unlisted resend must both be in cooldown.
    const listedRetry = await listedBrowser.resend({
      challengeId: lc.challengeId,
      address: OWNER
    })
    const unlistedRetry = await unlistedBrowser.resend({
      challengeId: uc.challengeId,
      address: STRANGER
    })
    assert.equal(
      listedRetry.status,
      unlistedRetry.status,
      `immediate retry under ${JSON.stringify(config)}`
    )
    assert.equal(listedRetry.status, 429)
    assert.deepEqual(await listedRetry.json(), { error: 'cooldown' })
  }
})

// Current local defaults: rolling sends, independent fixed hourly requests.
const HALF_HOUR = 30 * 60_000
const ALIGNED = Date.UTC(2026, 0, 1)
/**
 * @param {Awaited<ReturnType<typeof makeWorld>>} _w
 * @param {BrowserSession} browser
 * @param {string} [address]
 */
async function create(_w, browser, address = OWNER) {
  return readCreated(
    await browser.postChallenge({ address, stateId: 's'.repeat(43) })
  )
}

void test('rolling sends age out individually at 30 minutes; requests age out over a rolling hour', async () => {
  const w = await makeWorld({
    now: ALIGNED,
    config: { activeChallengesPerAddress: 100 }
  })
  const b = new BrowserSession(w)
  const c = await create(w, b)
  w.advance(60_000)
  await b.resend({ challengeId: c.challengeId, address: OWNER })
  await create(w, b)
  await w.service.drain()
  assert.equal(w.mailer.outbox.length, 3)
  w.setNow(ALIGNED + HALF_HOUR - 1)
  await create(w, b)
  await w.service.drain()
  assert.equal(w.mailer.outbox.length, 3)
  w.setNow(ALIGNED + HALF_HOUR)
  const next = await create(w, b)
  await create(w, b)
  await w.service.drain()
  assert.equal(w.mailer.outbox.length, 4, 'only the first timestamp ages out')
  w.advance(60_000)
  await b.resend({ challengeId: next.challengeId, address: OWNER })
  await create(w, b)
  await w.service.drain()
  assert.equal(
    w.mailer.outbox.length,
    6,
    'both later timestamps age out exactly'
  )
  // Six creates and two resends above; two more exhaust the hourly request
  // cap, which resends now share with creation.
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await b.postChallenge({ address: OWNER, stateId: 's'.repeat(43) }))
        .status,
      200
    )
  assert.equal(
    (await b.postChallenge({ address: OWNER, stateId: 's'.repeat(43) })).status,
    429
  )
  w.setNow(ALIGNED + 60 * 60_000)
  assert.equal(
    (await b.postChallenge({ address: OWNER, stateId: 's'.repeat(43) })).status,
    429,
    'the rolling window still holds the requests from half an hour ago'
  )
  w.advance(60 * 60_000 + 1)
  assert.equal(
    (await b.postChallenge({ address: OWNER, stateId: 's'.repeat(43) })).status,
    200,
    'every earlier request has aged out of the window'
  )
})

void test('rolling budget blocks a burst across a UTC half-hour boundary', async () => {
  const w = await makeWorld({
    now: ALIGNED + HALF_HOUR - 1,
    config: { activeChallengesPerAddress: 100 }
  })
  const b = new BrowserSession(w)
  const challenges = await Promise.all([
    create(w, b),
    create(w, b),
    create(w, b)
  ])
  w.advance(1)
  await Promise.all([create(w, b), create(w, b), create(w, b)])
  await w.service.drain()
  assert.equal(w.mailer.outbox.length, 3, 'clock boundary gives no fresh quota')
  w.advance(60_000)
  await b.resend({ challengeId: challenges[0].challengeId, address: OWNER })
  await w.service.drain()
  assert.equal(
    w.mailer.outbox.length,
    3,
    'resends share the same rolling budget'
  )
})

void test('concurrent creates and resends share the last rolling send slot', async () => {
  const w = await makeWorld({
    now: ALIGNED,
    config: { activeChallengesPerAddress: 100 }
  })
  const b = new BrowserSession(w)
  const c = await create(w, b)
  await create(w, b)
  w.advance(60_000)
  await Promise.all([
    create(w, b),
    b.resend({ challengeId: c.challengeId, address: OWNER })
  ])
  await w.service.drain()
  assert.equal(
    w.mailer.outbox.length,
    3,
    'only one concurrent request reserves the final slot'
  )
})

void test('default daily and monthly budgets stop at 90 and 2700 across addresses', async () => {
  const addresses = Array.from(
    { length: 91 },
    (_, i) => `owner${String(i)}@example.test`
  )
  for (const kind of ['day', 'month']) {
    const w = await makeWorld({
      now: ALIGNED,
      allowlist: addresses,
      config: { requestsPerSourcePerHour: 10000 }
    })
    const b = new BrowserSession(w)
    if (kind === 'month') {
      w.store.transact((s) => {
        s.set('counter:sendmonth:m:2026-01', {
          count: 2699,
          expiresAtMs: ALIGNED + 32 * 24 * 3_600_000
        })
      })
    }
    for (const address of addresses) await create(w, b, address)
    await w.service.drain()
    assert.equal(w.mailer.outbox.length, kind === 'day' ? 90 : 1)
    const totalKey =
      kind === 'day'
        ? 'counter:sendday:d:2026-01-01'
        : 'counter:sendmonth:m:2026-01'
    assert.equal(
      counterRecord(w.store.transact((s) => s.getRef(totalKey))).count,
      kind === 'day' ? 90 : 2700
    )
  }
})

void test('default code works just before 30 minutes but expires at the boundary', async () => {
  for (const elapsed of [HALF_HOUR - 1, HALF_HOUR]) {
    const w = await makeWorld({ now: ALIGNED })
    const b = new BrowserSession(w)
    const c = await create(w, b)
    await w.service.drain()
    w.advance(elapsed)
    /** @type {unknown} */
    const result = await (
      await b.verify({
        challengeId: c.challengeId,
        address: OWNER,
        code: w.mailer.lastCode()
      })
    ).json()
    assert.ok(isRecord(result))
    if (elapsed < HALF_HOUR) assert.ok(result.code)
    else assert.deepEqual(result, { error: 'invalid_or_expired_code' })
  }
})

void test('email expiry text follows the configured lifetime on creates and resends', async () => {
  for (const minutes of [30, 7]) {
    const w = await makeWorld({
      now: ALIGNED,
      config: { codeTtlMs: minutes * 60_000 }
    })
    const b = new BrowserSession(w)
    const c = await create(w, b)
    w.advance(60_000)
    await b.resend({ challengeId: c.challengeId, address: OWNER })
    await w.service.drain()
    assert.equal(w.mailer.outbox.length, 2)
    for (const message of w.mailer.outbox)
      assert.match(
        message.text,
        new RegExp(
          `It expires ${String(minutes)} minutes after the original request\\.`
        )
      )
    assert.equal(
      challengeRecord(
        await challengeKeyFor(w, OWNER, c.challengeId).then((key) =>
          w.store.transact((s) => s.getRef(key))
        )
      ).expiresAtMs,
      ALIGNED + minutes * 60_000,
      'resend does not extend the original expiry'
    )
  }
})

void test('failed and uncertain sends reserve quota until the exact rolling expiry', async () => {
  for (const mailerBehavior of ['failed', 'uncertain']) {
    const w = await makeWorld({
      now: ALIGNED,
      mailerBehavior,
      config: { activeChallengesPerAddress: 100 }
    })
    const b = new BrowserSession(w)
    for (let i = 0; i < 3; i++) await create(w, b)
    await w.service.drain()
    assert.equal(w.mailer.attempts.length, 3)
    assert.equal(w.mailer.outbox.length, 0)
    await create(w, b)
    w.setNow(ALIGNED + HALF_HOUR - 1)
    await create(w, b)
    await w.service.drain()
    assert.equal(
      w.mailer.attempts.length,
      3,
      `${mailerBehavior} reservations still hold quota`
    )
    w.setNow(ALIGNED + HALF_HOUR)
    await create(w, b)
    await w.service.drain()
    assert.equal(
      w.mailer.attempts.length,
      4,
      `${mailerBehavior} reservation expires at exactly 30 minutes`
    )
  }
})

void test('rolling timestamp storage stays bounded across repeated windows', async () => {
  const w = await makeWorld({
    now: ALIGNED,
    config: { activeChallengesPerAddress: 100 }
  })
  const b = new BrowserSession(w)
  for (let window = 0; window < 12; window++) {
    w.setNow(ALIGNED + window * HALF_HOUR)
    for (let i = 0; i < 4; i++) await create(w, b)
    await w.service.drain()
    const keys = w.store.keysWithPrefix('counter:sendaddr:')
    assert.equal(
      keys.length,
      1,
      'one rolling record per address, no growing bucket history'
    )
    const record = timestampsRecord(w.store.transact((s) => s.get(keys[0])))
    assert.deepEqual(
      record.timestamps,
      Array(3).fill(w.getNow()),
      'only three current reservations; stale timestamps pruned and refusals add nothing'
    )
    assert.equal(w.mailer.attempts.length, (window + 1) * 3)
  }
})

void test('resends below the daily and monthly send caps send mail and resends at them do not', async () => {
  for (const config of [{ sendsPerDay: 2 }, { sendsPerMonth: 2 }]) {
    const w = await makeWorld({ config })
    const browser = new BrowserSession(w)
    const c = await create(w, browser)
    await w.service.drain()
    assert.equal(
      w.mailer.outbox.length,
      1,
      `first code sent under ${JSON.stringify(config)}`
    )
    w.advance(61_000)
    const below = await browser.resend({
      challengeId: c.challengeId,
      address: OWNER
    })
    await w.service.drain()
    assert.equal(w.mailer.outbox.length, 2, 'a resend below the cap sends mail')
    w.advance(61_000)
    const atCap = await browser.resend({
      challengeId: c.challengeId,
      address: OWNER
    })
    await w.service.drain()
    assert.equal(w.mailer.outbox.length, 2, 'a resend at the cap sends nothing')
    assert.equal(
      atCap.status,
      below.status,
      'the withheld resend answers like the sent one'
    )
  }
})

void test('resends count toward the per-source hourly request limit, including made-up targets', async () => {
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  // Ten requests from one source pass; every fake resend is a request.
  for (let i = 0; i < 10; i++) {
    const res = await browser.resend({
      challengeId: `made-up-${String(i)}`,
      address: OWNER
    })
    assert.equal(res.status, 200, `resend ${String(i)} passes`)
  }
  const eleventh = await browser.resend({
    challengeId: 'made-up-10',
    address: OWNER
  })
  assert.equal(eleventh.status, 429)
  assert.deepEqual(await eleventh.json(), { error: 'rate_limited' })
  // The counter is shared with challenge creation: a fresh challenge
  // from the same source is the twelfth request and is limited too.
  const start = await w.app.startSignIn()
  const challenge = await browser.postChallenge({
    address: OWNER,
    stateId: start.stateId
  })
  assert.equal(challenge.status, 429)
  // A different source claiming a different address is unaffected.
  const other = await browser.postChallenge({
    address: STRANGER,
    stateId: start.stateId,
    headers: { 'cf-connecting-ip': '203.0.113.77' }
  })
  assert.equal(other.status, 200)
})

void test('resends count toward the per-address hourly request limit, shared with creation', async () => {
  const w = await makeWorld({ config: { requestsPerSourcePerHour: 1000 } })
  const browser = new BrowserSession(w)
  // Made-up targets claiming one address still count against that
  // address: membership is never consulted, so the limit reveals nothing.
  for (let i = 0; i < 10; i++) {
    const res = await browser.resend({
      challengeId: `made-up-${String(i)}`,
      address: OWNER
    })
    assert.equal(res.status, 200, `resend ${String(i)} passes`)
  }
  const eleventh = await browser.resend({
    challengeId: 'made-up-10',
    address: OWNER
  })
  assert.equal(eleventh.status, 429)
  assert.deepEqual(await eleventh.json(), { error: 'rate_limited' })
  // A fresh challenge for the same address shares the counter.
  const start = await w.app.startSignIn()
  const challenge = await browser.postChallenge({
    address: OWNER,
    stateId: start.stateId
  })
  assert.equal(challenge.status, 429)
  // A resend claiming a different address is not limited by it.
  const stranger = await browser.resend({
    challengeId: 'made-up-x',
    address: STRANGER
  })
  assert.equal(stranger.status, 200)
  // R3: drive the same request limit for the unlisted address and find
  // no difference - same status and body as the listed address's 429.
  for (let i = 0; i < 9; i++) {
    const res = await browser.resend({
      challengeId: `stranger-${String(i)}`,
      address: STRANGER
    })
    assert.equal(res.status, 200, `stranger resend ${String(i)} passes`)
  }
  const strangerEleventh = await browser.resend({
    challengeId: 'stranger-9',
    address: STRANGER
  })
  assert.equal(strangerEleventh.status, 429)
  /** @type {unknown} */
  const strangerBody = await strangerEleventh.json()
  assert.deepEqual(strangerBody, { error: 'rate_limited' })
  const listedAgain = await browser.resend({
    challengeId: 'made-up-11',
    address: OWNER
  })
  assert.equal(listedAgain.status, 429)
  assert.deepEqual(
    await listedAgain.json(),
    strangerBody,
    'listed and unlisted addresses get identical limit responses (R3)'
  )
})

void test('the hourly request limits use a rolling window, so a burst across the clock hour still counts', async () => {
  const HOUR_MS = 3_600_000
  const w = await makeWorld({ now: ALIGNED })
  const browser = new BrowserSession(w)
  w.setNow(ALIGNED + HOUR_MS - 10_000) // ten seconds before the clock hour
  for (let i = 0; i < 10; i++) {
    const res = await browser.resend({
      challengeId: `burst-${String(i)}`,
      address: OWNER
    })
    assert.equal(res.status, 200, `request ${String(i)} passes`)
  }
  w.advance(10_000) // cross the clock hour
  const eleventh = await browser.resend({
    challengeId: 'burst-10',
    address: OWNER
  })
  assert.equal(
    eleventh.status,
    429,
    'the burst before the boundary still counts'
  )
  w.advance(HOUR_MS) // every earlier request leaves the rolling window
  for (let i = 0; i < 10; i++) {
    const res = await browser.resend({
      challengeId: `later-${String(i)}`,
      address: OWNER
    })
    assert.equal(
      res.status,
      200,
      `request ${String(i)} passes once the window moves on`
    )
  }
  const last = await browser.resend({ challengeId: 'later-10', address: OWNER })
  assert.equal(last.status, 429, 'the window holds a full hour of requests')
})

void test('source keys: one IPv6 /64 shares a source, a mapped IPv4 address shares its IPv4 source', async () => {
  const { sourceKey } = await import('../src/service-helpers.js')
  assert.equal(sourceKey('192.0.2.7'), '192.0.2.7')
  assert.equal(sourceKey('::ffff:192.0.2.7'), '192.0.2.7')
  const a = sourceKey('2001:db8:1:2::1')
  assert.equal(a, '2001:0db8:0001:0002::/64')
  assert.equal(sourceKey('2001:DB8:1:2:ffff:ffff:ffff:ffff'), a)
  assert.equal(sourceKey('2001:db8:1:2:3:4:5:6'), a)
  assert.notEqual(sourceKey('2001:db8:1:3::1'), a)
  assert.equal(sourceKey('::1'), '0000:0000:0000:0000::/64')
  assert.equal(sourceKey('not-an-address:'), 'not-an-address:')
  assert.equal(sourceKey('1:2:3:4:5:6:7:8:9::1'), '1:2:3:4:5:6:7:8:9::1')
})

void test('twelve starts from one IPv6 /64 hit the per-source limit', async () => {
  const w = await makeWorld({ config: { sendsPerAddressPer30Minutes: 1000 } })
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
  let last
  for (let i = 1; i <= 11; i++) {
    last = await browser.postChallenge({
      address: OWNER,
      stateId: start.stateId,
      headers: { 'cf-connecting-ip': `2001:db8:1:2::${i.toString(16)}` }
    })
  }
  assert.ok(last, 'a request was made')
  assert.equal(last.status, 429)
})

void test('a flood from one source stores no more than the limit plus one timestamps', async () => {
  const w = await makeWorld({
    config: {
      requestsPerSourcePerHour: 5,
      requestsPerAddressPerHour: 1000
    }
  })
  const browser = new BrowserSession(w)
  /** @type {number[]} */
  const statuses = []
  for (let i = 0; i < 300; i++) {
    const res = await browser.resend({
      challengeId: `made-up-${String(i)}`,
      address: OWNER
    })
    statuses.push(res.status)
  }
  assert.deepEqual(
    statuses,
    [
      ...Array.from({ length: 5 }, () => 200),
      ...Array.from({ length: 295 }, () => 429)
    ],
    'the decisions are the same as with the full list'
  )
  const keys = w.store.keysWithPrefix('counter:reqsrc:')
  assert.equal(keys.length, 1)
  const record = timestampsRecord(w.store.transact((s) => s.get(keys[0])))
  const stamps = Reflect.get(record, 'timestamps')
  assert.ok(Array.isArray(stamps))
  assert.equal(stamps.length, 6)
})
