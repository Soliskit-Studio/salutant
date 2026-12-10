// Entry and Durable Object wiring: the worker forwards to the one named
// object, and the object builds the service once and serves it. Local
// only: a fake object namespace and the same in-memory SQLite storage
// shim the store tests use. Requests are static page assets, which are
// answered before any mail call, so nothing leaves the process.
import { test, mock } from 'node:test'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import entry, { SalutantStoreDO, ConsoleLogSink } from '../src/entry.js'
import { createWorker } from '../src/worker.js'
import { toBase64Url } from '../src/crypto.js'
import { makeDOStorage, SERVICE_ORIGIN, APP_ORIGIN, OWNER } from './helpers.js'

function makeCtx() {
  return { storage: makeDOStorage() }
}

// A response header the test then reads as text. A missing header fails
// here as an assertion, where a null read failed later.
/**
 * @param {Response} response
 * @param {string} name
 */
function headerOf(response, name) {
  const value = response.headers.get(name)
  assert.ok(value !== null, `the response has a ${name} header`)
  return value
}

// A worker over a registry of apps. The page route answers before any
// call to the service, so a forwarded request fails the test.
/** @param {{ origin: string }[]} apps */
function pageOnlyWorker(apps) {
  return createWorker({
    apps,
    fetch() {
      assert.fail('the code-entry page does not reach the service')
    }
  })
}

function makeEnv() {
  const bytes = () =>
    toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)))
  return {
    RESEND_API_KEY: 'test-key-not-real',
    MAIL_FROM: 'Salutant <no-reply@example.test>',
    CODE_HMAC_KEY: bytes(),
    STATE_HMAC_KEY: bytes(),
    EPOCH: JSON.stringify({ value: 1 }),
    ALLOWLIST: JSON.stringify([OWNER]),
    APPS: JSON.stringify([
      { origin: APP_ORIGIN, callbackUrl: `${APP_ORIGIN}/auth/callback` }
    ]),
    SERVICE_ORIGIN
  }
}

void test('the worker forwards every request to the one named object', async () => {
  /** @type {string[]} */
  const names = []
  /** @type {[unknown, string][]} */
  const seen = []
  const env = {
    SALUTANT_STORE: {
      /** @param {string} name */
      idFromName(name) {
        names.push(name)
        return `id:${name}`
      },
      /** @param {unknown} id */
      get(id) {
        return {
          /** @param {Request} request */
          fetch(request) {
            seen.push([id, request.url])
            return Promise.resolve(new Response('from the object'))
          }
        }
      }
    }
  }
  const request = new Request(`${SERVICE_ORIGIN}/app.js`)
  const res = await entry.fetch(request, env)
  assert.equal(await res.text(), 'from the object')
  assert.deepEqual(names, ['service'])
  const blocked = await entry.fetch(
    new Request('https://cleanup.invalid/'),
    env
  )
  assert.equal(blocked.status, 404)
  assert.deepEqual(seen, [['id:service', `${SERVICE_ORIGIN}/app.js`]])
})

void test('the object builds the service once and serves page assets through it', async () => {
  const object = new SalutantStoreDO(makeCtx(), makeEnv())
  assert.equal(
    object.workerPromise,
    null,
    'nothing is built before the first request'
  )
  const first = await object.fetch(new Request(`${SERVICE_ORIGIN}/app.js`))
  assert.equal(first.status, 200)
  assert.match(headerOf(first, 'content-type'), /^text\/javascript/)
  const built = object.workerPromise
  assert.ok(built, 'the first request builds the service')
  const second = await object.fetch(new Request(`${SERVICE_ORIGIN}/style.css`))
  assert.equal(second.status, 200)
  assert.match(headerOf(second, 'content-type'), /^text\/css/)
  assert.equal(
    object.workerPromise,
    built,
    'the second request reuses the same build'
  )
})

// Exercises the production wiring's epochSource.read through the existing
// public-key route, without a challenge, mail call or production service.
void test('the object key endpoint returns the epoch from its configured environment', async () => {
  const env = makeEnv()
  env.EPOCH = JSON.stringify({ value: 7 })
  const object = new SalutantStoreDO(makeCtx(), env)
  const response = await object.fetch(new Request(`${SERVICE_ORIGIN}/v1/epoch`))
  assert.equal(response.status, 200)
  assert.match(headerOf(response, 'content-type'), /^application\/json/)
  /** @type {unknown} */
  const body = await response.json()
  assert.ok(typeof body === 'object' && body !== null && 'epoch' in body)
  assert.equal(
    body.epoch,
    7,
    'the endpoint reads the configured epoch, not a fixed default'
  )
})

// Checks the worker fallback for a normal registry containing a non-empty
// app origin. It makes no policy claim about configuring an empty origin.
void test('the code-entry page rejects a missing app parameter for a registered non-empty origin', async () => {
  const worker = pageOnlyWorker([{ origin: APP_ORIGIN }])
  const response = await worker.fetch(new Request(`${SERVICE_ORIGIN}/`))
  assert.equal(response.status, 400)
  assert.match(headerOf(response, 'content-type'), /^text\/html/)
  const directives = headerOf(response, 'content-security-policy')
    .split(';')
    .map((part) => part.trim())
  assert.ok(directives.includes("connect-src 'self'"))
  assert.ok(directives.includes("form-action 'none'"))
  assert.ok(!headerOf(response, 'content-security-policy').includes(APP_ORIGIN))
})

// R16 / exact origin list: with several registered apps, the page is served
// for each registered origin and still refused for an unregistered one.
void test('the code-entry page is served for each registered app origin and refused for an unregistered one', async () => {
  const second = 'https://second.example.test'
  const worker = pageOnlyWorker([{ origin: APP_ORIGIN }, { origin: second }])
  for (const origin of [APP_ORIGIN, second]) {
    const response = await worker.fetch(
      new Request(`${SERVICE_ORIGIN}/?app=${encodeURIComponent(origin)}`)
    )
    assert.equal(response.status, 200, `${origin} is registered`)
    const directives = headerOf(response, 'content-security-policy')
      .split(';')
      .map((part) => part.trim())
    assert.ok(directives.includes("connect-src 'self'"))
  }
  const refused = await worker.fetch(
    new Request(
      `${SERVICE_ORIGIN}/?app=${encodeURIComponent('https://other.example.test')}`
    )
  )
  assert.equal(refused.status, 400)
})

/** @param {{ fetch(request: Request): Promise<Response> }} object */
function scheduledPurge(object) {
  /** @type {Promise<Response>[]} */
  const jobs = []
  entry.scheduled(
    {},
    {
      SALUTANT_STORE: {
        idFromName(name) {
          assert.equal(name, 'service')
          return 'service-id'
        },
        get(id) {
          assert.equal(id, 'service-id')
          return object
        }
      }
    },
    {
      waitUntil: (job) => {
        jobs.push(job)
      }
    }
  )
  assert.equal(jobs.length, 1)
  return Promise.all(jobs)
}

void test('hourly Cron purges expired records from the named object', async () => {
  const ctx = makeCtx()
  const object = new SalutantStoreDO(ctx, makeEnv())
  assert.equal(
    await ctx.storage.getAlarm(),
    null,
    'construction does not arm an alarm'
  )
  ctx.storage.sql.exec(
    "INSERT INTO records (key, value) VALUES ('challenge:seed', ?)",
    JSON.stringify({ expiresAtMs: Date.now() - 2 * 3_600_000 })
  )
  const fresh = JSON.stringify({ expiresAtMs: Date.now() + 3_600_000 })
  ctx.storage.sql.exec(
    "INSERT INTO records (key, value) VALUES ('challenge:fresh', ?)",
    fresh
  )
  await scheduledPurge(object)
  const remaining = ctx.storage.sql
    .exec("SELECT value FROM records WHERE key = 'challenge:seed'")
    .toArray()
  assert.deepEqual(remaining, [], 'the expired record is purged')
  assert.equal(
    ctx.storage.sql
      .exec("SELECT value FROM records WHERE key = 'challenge:fresh'")
      .toArray().length,
    1
  )
  assert.equal(
    await ctx.storage.getAlarm(),
    null,
    'Cron does not arm a second scheduler'
  )
  const page = await object.fetch(new Request(`${SERVICE_ORIGIN}/app.js`))
  assert.equal(page.status, 200, 'the same object keeps serving')
})

void test('a legacy alarm can still purge without rearming', async () => {
  const ctx = makeCtx()
  const object = new SalutantStoreDO(ctx, makeEnv())
  ctx.storage.sql.exec(
    "INSERT INTO records (key, value) VALUES ('challenge:old', ?)",
    JSON.stringify({ expiresAtMs: Date.now() - 2 * 3_600_000 })
  )
  await object.alarm()
  assert.deepEqual(
    ctx.storage.sql
      .exec("SELECT value FROM records WHERE key = 'challenge:old'")
      .toArray(),
    []
  )
  assert.equal(await ctx.storage.getAlarm(), null)
})

void test('Cron counts an unexpected purge response as a failure', async () => {
  await assert.rejects(
    scheduledPurge({
      fetch() {
        return Promise.resolve(
          new Response('not a cleanup response', { status: 200 })
        )
      }
    }),
    { message: 'Salutant cleanup failed' }
  )
})

void test('Cron reports a failed purge without exposing storage errors', async () => {
  const ctx = makeCtx()
  const object = new SalutantStoreDO(ctx, makeEnv())
  ctx.storage.sql.exec(
    "INSERT INTO records (key, value) VALUES ('challenge:bad', 'not json')"
  )
  await assert.rejects(scheduledPurge(object), {
    message: 'Salutant cleanup failed'
  })
  assert.equal(await ctx.storage.getAlarm(), null)
})

void test('a failed service build answers a closed 500 with the full headers and is not cached', async () => {
  const spy = mock.method(console, 'log', () => undefined)
  const env = makeEnv()
  env.CODE_HMAC_KEY = ''
  const object = new SalutantStoreDO(makeCtx(), env)
  for (const path of ['/', '/v1/challenges']) {
    const res = await object.fetch(
      new Request(`${SERVICE_ORIGIN}${path}`, { method: 'POST' })
    )
    assert.equal(res.status, 500, path)
    assert.deepEqual(await res.json(), { error: 'unavailable' })
    assert.ok(
      headerOf(res, 'content-security-policy').includes("form-action 'none'"),
      'the R9 headers are set'
    )
  }
  assert.equal(object.buildLog.length, 2)
  assert.equal(object.buildLog[0].event, 'internal_error')
  assert.equal(object.buildLog[0].outcome, 'closed')
  // The same entry also goes to the console, in the same shape.
  assert.equal(spy.mock.callCount(), 2)
  assert.deepEqual(spy.mock.calls[0].arguments, [object.buildLog[0]])
  assert.deepEqual(Object.keys(object.buildLog[0]), [
    'time',
    'event',
    'outcome',
    'source'
  ])
  spy.mock.restore()
  // The rejection is not cached: with the secret fixed, the next
  // request builds the service and answers normally.
  env.CODE_HMAC_KEY = makeEnv().CODE_HMAC_KEY
  const page = await object.fetch(new Request(`${SERVICE_ORIGIN}/app.js`))
  assert.equal(page.status, 200)
})

void test('the production log sink writes each entry to the console and keeps it', () => {
  const spy = mock.method(console, 'log', () => undefined)
  try {
    const sink = new ConsoleLogSink()
    const first = {
      time: 't1',
      event: 'verify',
      outcome: 'rejected',
      source: 'h1'
    }
    const second = {
      time: 't2',
      event: 'challenge',
      outcome: 'accepted',
      source: 'h2'
    }
    assert.equal(sink.push(first, second), 2)
    assert.deepEqual([...sink], [first, second])
    assert.deepEqual(
      spy.mock.calls.map((call) => call.arguments),
      [[first], [second]]
    )
    sink.shift()
    assert.equal(
      spy.mock.callCount(),
      2,
      'dropping an old entry writes nothing'
    )
  } finally {
    spy.mock.restore()
  }
})

void test('the entry builds the service with the console log sink and observability is on', async () => {
  const spy = mock.method(console, 'log', () => undefined)
  try {
    const object = new SalutantStoreDO(makeCtx(), makeEnv())
    const response = await object.fetch(
      new Request(`${SERVICE_ORIGIN}/v1/challenges`, {
        method: 'POST',
        headers: { origin: APP_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ address: 'nobody@example.test' })
      })
    )
    assert.ok(response.status > 0)
    const written = JSON.stringify(spy.mock.calls.map((c) => c.arguments))
    assert.ok(spy.mock.callCount() >= 1, 'the request wrote a log entry')
    assert.ok(!written.includes('nobody@example.test'), 'no address is logged')
  } finally {
    spy.mock.restore()
  }
  const config = readFileSync(
    new URL('../wrangler.jsonc', import.meta.url),
    'utf8'
  )
  assert.match(config, /"observability":\s*\{\s*"enabled":\s*true/)
})
