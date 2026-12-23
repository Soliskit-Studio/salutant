// Contract-parity tests for the real Resend adapter
// (docs/mail/mock-mail-adapter-contract.md). Same outcomes the mock
// proves locally: accepted / uncertain / failed, and reconcile states
// sent / absent / unknown. All network I/O is stubbed; no credentials.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ResendMailAdapter } from '../src/mail-resend.js'

const FROM = 'Salutant <no-reply@example.test>'
const KEY = 're_test_key'
const MSG = {
  requestId: 'req-1',
  to: 'owner@example.test',
  subject: 'Your sign-in code',
  text: 'Your sign-in code is 123456.'
}

/**
 * @typedef {{ status: number, body?: unknown, rawBody?: string }
 *   | { throw: string }} Handler
 */

// A fetch stand-in that answers from a queue of handlers with real
// Response objects. The adapter reads only ok, status and json(), and a
// real Response derives ok from status and fails json() on a non-JSON body.
// Each recorded call keeps the url, method, headers and string body.
/** @param {Handler[]} handlers */
function stubFetch(handlers) {
  /** @type {{ url: string, method: string | undefined, headers: Headers, body: string | undefined }[]} */
  const calls = []
  /** @type {typeof fetch} */
  const impl = (input, init = {}) => {
    try {
      assert.ok(typeof input === 'string', 'the adapter passes a string url')
      calls.push({
        url: input,
        method: init.method,
        headers: new Headers(init.headers),
        body: typeof init.body === 'string' ? init.body : undefined
      })
      const h = handlers.shift()
      if (!h) throw new Error(`unexpected fetch to ${input}`)
      if ('throw' in h) throw new Error(h.throw)
      return Promise.resolve(
        new Response(h.rawBody ?? JSON.stringify(h.body), { status: h.status })
      )
    } catch (error) {
      assert.ok(error instanceof Error)
      return Promise.reject(error)
    }
  }
  return Object.assign(impl, { calls })
}

/** @param {typeof fetch} fetchImpl */
function adapter(fetchImpl) {
  return new ResendMailAdapter({ apiKey: KEY, from: FROM, fetchImpl })
}

void test('constructor requires apiKey and from', () => {
  assert.throws(
    () => new ResendMailAdapter({ from: FROM }),
    /apiKey is required/
  )
  assert.throws(
    () => new ResendMailAdapter({ apiKey: KEY }),
    /from is required/
  )
})

void test('send requires requestId', async () => {
  const a = adapter(stubFetch([]))
  await assert.rejects(
    () => a.send({ to: MSG.to, subject: MSG.subject, text: MSG.text }),
    /requestId is required/
  )
  await assert.rejects(() => a.reconcile(''), /requestId is required/)
})

void test('accepted send: returns providerId, sends idempotency key and plain-text payload', async () => {
  const f = stubFetch([{ status: 200, body: { id: 'prov-1' } }])
  const a = adapter(f)
  const r = await a.send(MSG)
  assert.deepEqual(r, { outcome: 'accepted', providerId: 'prov-1' })
  const call = f.calls[0]
  assert.equal(call.url, 'https://api.resend.com/emails')
  assert.equal(call.method, 'POST')
  assert.equal(call.headers.get('idempotency-key'), 'req-1')
  assert.equal(call.headers.get('authorization'), `Bearer ${KEY}`)
  assert.ok(call.body !== undefined, 'the send carries a string body')
  /** @type {unknown} */
  const body = JSON.parse(call.body)
  assert.deepEqual(body, {
    from: FROM,
    to: [MSG.to],
    subject: MSG.subject,
    text: MSG.text
  })
})

void test('default fetch keeps the adapter out of the receiver on send and both reads', async (t) => {
  const now = new Date().toISOString()
  const f = stubFetch([
    { status: 200, body: { id: 'prov-1' } },
    { status: 200, body: { id: 'prov-1' } },
    { status: 503, body: {} },
    {
      status: 200,
      body: {
        data: [
          { id: 'prov-2', subject: MSG.subject, to: [MSG.to], created_at: now }
        ]
      }
    }
  ])
  t.mock.method(
    globalThis,
    'fetch',
    /**
     * @this {unknown}
     * @param {Parameters<typeof fetch>[0]} input
     * @param {Parameters<typeof fetch>[1]} [init]
     */
    function (input, init) {
      if (this !== undefined && this !== globalThis)
        throw new TypeError('Illegal invocation')
      return f(input, init)
    }
  )
  const a = new ResendMailAdapter({ apiKey: KEY, from: FROM })
  assert.deepEqual(await a.send(MSG), {
    outcome: 'accepted',
    providerId: 'prov-1'
  })
  assert.deepEqual(await a.reconcile('req-1'), {
    state: 'sent',
    providerId: 'prov-1'
  })
  assert.deepEqual(await a.send({ ...MSG, requestId: 'req-2' }), {
    outcome: 'uncertain',
    reason: 'provider_server_error'
  })
  assert.deepEqual(await a.reconcile('req-2'), {
    state: 'sent',
    providerId: 'prov-2'
  })
  assert.deepEqual(
    f.calls.map(({ method, url }) => [
      method ?? 'GET',
      new URL(url).pathname + new URL(url).search
    ]),
    [
      ['POST', '/emails'],
      ['GET', '/emails/prov-1'],
      ['POST', '/emails'],
      ['GET', '/emails?limit=100']
    ]
  )
})

void test('provider refusal (4xx) is failed, not retried', async () => {
  const f = stubFetch([{ status: 422, body: { message: 'invalid' } }])
  const a = adapter(f)
  assert.deepEqual(await a.send(MSG), {
    outcome: 'failed',
    reason: 'provider_rejected'
  })
  assert.equal(f.calls.length, 1)
})

void test('5xx and network failure are uncertain', async () => {
  const f1 = stubFetch([{ status: 500, body: {} }])
  assert.deepEqual(await adapter(f1).send(MSG), {
    outcome: 'uncertain',
    reason: 'provider_server_error'
  })
  const f2 = stubFetch([{ throw: 'socket hangup' }])
  assert.deepEqual(await adapter(f2).send(MSG), {
    outcome: 'uncertain',
    reason: 'provider_transport_error'
  })
})

void test('timeout construction failure remains uncertain without a provider call', async () => {
  const f = stubFetch([])
  const a = new ResendMailAdapter({
    apiKey: KEY,
    from: FROM,
    fetchImpl: f,
    timeoutMs: -1
  })
  assert.deepEqual(await a.send(MSG), {
    outcome: 'uncertain',
    reason: 'provider_transport_error'
  })
  assert.equal(f.calls.length, 0)
})

void test('2xx without a provider id is uncertain', async () => {
  const f = stubFetch([{ status: 200, body: {} }])
  assert.deepEqual(await adapter(f).send(MSG), {
    outcome: 'uncertain',
    reason: 'provider_invalid_receipt'
  })
})

void test('reconcile after accepted reads the provider record', async () => {
  const f = stubFetch([
    { status: 200, body: { id: 'prov-1' } },
    { status: 200, body: { id: 'prov-1', last_event: 'delivered' } }
  ])
  const a = adapter(f)
  await a.send(MSG)
  const r = await a.reconcile('req-1')
  assert.deepEqual(r, { state: 'sent', providerId: 'prov-1' })
  assert.equal(f.calls[1].url, 'https://api.resend.com/emails/prov-1')
  assert.equal(f.calls[1].method, undefined)
})

void test('reconcile of accepted send: 404 is absent, 5xx and network failure are unknown', async () => {
  /** @type {[Handler, { state: string }][]} */
  const cases = [
    [{ status: 404, body: {} }, { state: 'absent' }],
    [{ status: 500, body: {} }, { state: 'unknown' }],
    [{ throw: 'reset' }, { state: 'unknown' }]
  ]
  for (const [h, want] of cases) {
    const f = stubFetch([{ status: 200, body: { id: 'prov-1' } }, h])
    const a = adapter(f)
    await a.send(MSG)
    assert.deepEqual(await a.reconcile('req-1'), want)
  }
})

void test('reconcile after uncertain with no providerId reads the sent list and never re-sends', async () => {
  const f = stubFetch([
    { throw: 'timeout' },
    { status: 200, body: { object: 'list', data: [] } }
  ])
  const a = adapter(f)
  assert.deepEqual(await a.send(MSG), {
    outcome: 'uncertain',
    reason: 'provider_transport_error'
  })
  // The provider's sent list has no match for the attempt, so the send
  // stays unknown: an empty list can be list lag.
  assert.deepEqual(await a.reconcile('req-1'), { state: 'unknown' })
  // Contract: reconcile settles without resending. The only POST ever
  // issued is the original send; the settle call is a read.
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[0].method, 'POST')
  assert.equal(f.calls[0].headers.get('idempotency-key'), 'req-1')
  assert.notEqual(f.calls[1].method, 'POST')
  assert.match(f.calls[1].url, /\/emails\?limit=100$/)
})

void test('reconcile after uncertain settles on exactly one matching sent email', async () => {
  const f = stubFetch([
    { throw: 'timeout' },
    {
      status: 200,
      body: {
        object: 'list',
        data: [
          {
            id: 'prov-9',
            to: [MSG.to],
            subject: MSG.subject,
            created_at: new Date().toISOString()
          }
        ]
      }
    }
  ])
  const a = adapter(f)
  assert.deepEqual(await a.send(MSG), {
    outcome: 'uncertain',
    reason: 'provider_transport_error'
  })
  assert.deepEqual(await a.reconcile('req-1'), {
    state: 'sent',
    providerId: 'prov-9'
  })
  assert.notEqual(f.calls[1].method, 'POST')
})

void test('reconcile after uncertain stays unknown when the list is ambiguous or mismatched', async () => {
  const recent = new Date().toISOString()
  const old = new Date(Date.now() - 2 * 3_600_000).toISOString()
  const match = {
    id: 'prov-1',
    to: [MSG.to],
    subject: MSG.subject,
    created_at: recent
  }
  for (const data of [
    [match, { ...match, id: 'prov-2' }],
    [{ ...match, subject: 'Another subject' }],
    [{ ...match, to: ['someone-else@example.test'] }],
    [{ ...match, created_at: old }],
    [{ ...match, created_at: 'not-a-date' }],
    [{ ...match, id: 7 }],
    [null],
    'not-an-array'
  ]) {
    const f = stubFetch([
      { throw: 'timeout' },
      { status: 200, body: { object: 'list', data } }
    ])
    const a = adapter(f)
    assert.deepEqual(await a.send(MSG), {
      outcome: 'uncertain',
      reason: 'provider_transport_error'
    })
    assert.deepEqual(await a.reconcile('req-1'), { state: 'unknown' })
  }
})

void test('reconcile after uncertain stays unknown when the list read fails', async () => {
  for (const handler of [
    { status: 500, body: {} },
    { throw: 'reset' },
    { status: 200, rawBody: '<html>Bad Gateway</html>' }
  ]) {
    const f = stubFetch([{ throw: 'timeout' }, handler])
    const a = adapter(f)
    assert.deepEqual(await a.send(MSG), {
      outcome: 'uncertain',
      reason: 'provider_transport_error'
    })
    assert.deepEqual(await a.reconcile('req-1'), { state: 'unknown' })
  }
})

void test('reconcile after accepted reads the provider record and never POSTs', async () => {
  const f = stubFetch([
    { status: 200, body: { id: 'prov-1' } },
    { status: 200, body: {} }
  ])
  const a = adapter(f)
  assert.deepEqual(await a.send(MSG), {
    outcome: 'accepted',
    providerId: 'prov-1'
  })
  assert.deepEqual(await a.reconcile('req-1'), {
    state: 'sent',
    providerId: 'prov-1'
  })
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[0].method, 'POST')
  assert.notEqual(f.calls[1].method, 'POST')
  assert.match(f.calls[1].url, /\/emails\/prov-1$/)
})

void test('reconcile of an unknown requestId is unknown', async () => {
  const a = adapter(stubFetch([]))
  assert.deepEqual(await a.reconcile('nope'), { state: 'unknown' })
})

void test('a non-JSON provider body is uncertain, not accepted', async () => {
  // The provider answered 200 but the body is not JSON (a proxy or
  // outage page): no provider id can be read, so the send is uncertain
  // and reconcile has no record to settle it.
  const f = stubFetch([
    { status: 200, rawBody: '<html>Bad Gateway</html>' },
    { status: 200, body: { object: 'list', data: [] } }
  ])
  const a = adapter(f)
  assert.deepEqual(await a.send(MSG), {
    outcome: 'uncertain',
    reason: 'provider_invalid_receipt'
  })
  assert.deepEqual(await a.reconcile('req-1'), { state: 'unknown' })
  assert.notEqual(f.calls[1].method, 'POST')
})

void test('an accepted response rejects if the send record disappeared while awaiting fetch', async () => {
  const f = stubFetch([{ status: 200, body: { id: 'prov-1' } }])
  const a = adapter(async (url, opts) => {
    assert.equal(a.sends.delete(MSG.requestId), true)
    return f(url, opts)
  })
  await assert.rejects(() => a.send(MSG), TypeError)
  assert.equal(f.calls.length, 1)
})

void test('reconcile stays unknown for a send record without a usable recipient hash or attempt time', async () => {
  const f = stubFetch([])
  const a = adapter(f)
  a.sends.set(
    'req-x',
    /** @type {{ toHash: string, subject: string, attemptedAtMs: number }} */ (
      /** @type {unknown} */ ({
        toHash: 5,
        subject: MSG.subject,
        attemptedAtMs: Date.now()
      })
    )
  )
  a.sends.set(
    'req-y',
    /** @type {{ toHash: string, subject: string, attemptedAtMs: number }} */ (
      /** @type {unknown} */ ({
        toHash: await a.addressHash(MSG.to),
        subject: MSG.subject
      })
    )
  )
  assert.deepEqual(await a.reconcile('req-x'), { state: 'unknown' })
  assert.deepEqual(await a.reconcile('req-y'), { state: 'unknown' })
  assert.equal(f.calls.length, 0)
})

void test('reconcile settles a match when recipient fields are plain strings', async () => {
  const f = stubFetch([
    {
      status: 200,
      body: {
        object: 'list',
        data: [
          {
            id: 'prov-3',
            to: MSG.to,
            subject: MSG.subject,
            created_at: new Date().toISOString()
          }
        ]
      }
    }
  ])
  const a = adapter(f)
  a.sends.set('req-z', {
    toHash: await a.addressHash(MSG.to),
    subject: MSG.subject,
    attemptedAtMs: Date.now()
  })
  assert.deepEqual(await a.reconcile('req-z'), {
    state: 'sent',
    providerId: 'prov-3'
  })
})

void test('a send record keeps no readable address or code', async () => {
  const f = stubFetch([{ status: 200, body: { id: 'prov-1' } }])
  const a = adapter(f)
  assert.deepEqual(await a.send(MSG), {
    outcome: 'accepted',
    providerId: 'prov-1'
  })
  const record = a.sends.get(MSG.requestId)
  assert.ok(record)
  const kept = JSON.stringify(record)
  assert.ok(!kept.includes(MSG.to), 'no readable address in the record')
  assert.ok(!kept.includes('123456'), 'no readable code in the record')
  // The provider call still carries the address and code; only the
  // record is stripped.
  assert.ok((f.calls[0].body ?? '').includes(MSG.to))
})

void test('a send drops records past the 24 hour address-linked state deadline', async () => {
  const f = stubFetch([{ status: 200, body: { id: 'prov-1' } }])
  const a = adapter(f)
  a.sends.set('req-old', {
    toHash: await a.addressHash(MSG.to),
    subject: MSG.subject,
    attemptedAtMs: Date.now() - 25 * 3_600_000
  })
  a.sends.set('req-fresh', {
    toHash: await a.addressHash(MSG.to),
    subject: MSG.subject,
    attemptedAtMs: Date.now()
  })
  await a.send({ ...MSG, requestId: 'req-new' })
  assert.equal(a.sends.has('req-old'), false)
  assert.equal(a.sends.has('req-fresh'), true)
  assert.equal(a.sends.has('req-new'), true)
})

void test('reconcile drops the record once the send is settled', async () => {
  const f = stubFetch([
    { status: 200, body: { id: 'prov-1' } },
    { status: 200, body: {} }
  ])
  const a = adapter(f)
  await a.send(MSG)
  assert.deepEqual(await a.reconcile('req-1'), {
    state: 'sent',
    providerId: 'prov-1'
  })
  assert.equal(a.sends.has('req-1'), false)
})

void test('reconcile drops the record when the provider record is absent', async () => {
  const f = stubFetch([
    { status: 200, body: { id: 'prov-1' } },
    { status: 404, body: {} }
  ])
  const a = adapter(f)
  await a.send(MSG)
  assert.deepEqual(await a.reconcile('req-1'), { state: 'absent' })
  assert.equal(a.sends.has('req-1'), false)
})

void test('reconcile drops the record when the sent list settles the send', async () => {
  const f = stubFetch([
    { throw: 'timeout' },
    {
      status: 200,
      body: {
        object: 'list',
        data: [
          {
            id: 'prov-9',
            to: [MSG.to],
            subject: MSG.subject,
            created_at: new Date().toISOString()
          }
        ]
      }
    }
  ])
  const a = adapter(f)
  assert.deepEqual(await a.send(MSG), {
    outcome: 'uncertain',
    reason: 'provider_transport_error'
  })
  assert.deepEqual(await a.reconcile('req-1'), {
    state: 'sent',
    providerId: 'prov-9'
  })
  assert.equal(a.sends.has('req-1'), false)
})
