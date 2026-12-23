// Run the public challenge handler through the real provider adapter
// and production console sink, replacing only network I/O and time.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers/promises'
import { ConsoleLogSink } from '../src/entry.js'
import { ResendMailAdapter } from '../src/mail-resend.js'
import { BrowserSession, OWNER, makeWorld, readCreated } from './helpers.js'

/** @typedef {import('../src/service.js').ServiceLogEntry} ServiceLogEntry */

const scenarios = [
  'accepted',
  'withheld',
  'rejected',
  'unauthorized',
  'forbidden',
  'throttled',
  'timeout',
  'bodyTimeout',
  'resolved',
  'resend'
]

for (const scenario of scenarios) {
  void test(`private mail traces distinguish ${scenario} without changing the public response`, async (t) => {
    const w = await makeWorld({
      allowlist: scenario === 'withheld' ? [] : [OWNER],
      config: { reconcileRetryDelayMs: 1 }
    })
    /** @type {ServiceLogEntry[]} */
    const captured = []
    const consoleLog = t.mock.method(
      console,
      'log',
      (/** @type {ServiceLogEntry} */ entry) => {
        captured.push(entry)
      }
    )
    w.service.logSink = new ConsoleLogSink()
    /** @type {string[]} */
    const methods = []
    w.service.mailer = new ResendMailAdapter({
      apiKey: 'test-key-not-real',
      from: 'Salutant <nobody@example.test>',
      timeoutMs: 5,
      async fetchImpl(_url, init) {
        const method = init?.method ?? 'GET'
        methods.push(method)
        if (method === 'GET') {
          w.advance(125)
          const data =
            scenario === 'resolved'
              ? [
                  {
                    id: 'test-provider-receipt',
                    to: [OWNER],
                    subject: 'Your sign-in code',
                    created_at: new Date().toISOString()
                  }
                ]
              : []
          return Response.json({ object: 'list', data })
        }
        w.advance(125)
        switch (scenario) {
          case 'resend':
          case 'accepted':
            return Response.json({ id: 'test-provider-receipt' })
          case 'rejected':
            return Response.json(
              { message: 'private mock provider payload' },
              { status: 422 }
            )
          case 'unauthorized':
            return Response.json({}, { status: 401 })
          case 'forbidden':
            return Response.json({}, { status: 403 })
          case 'throttled':
            return Response.json({}, { status: 429 })
          case 'bodyTimeout': {
            const signal = init?.signal
            assert.ok(signal)
            return new Response(
              new ReadableStream({
                async pull(controller) {
                  try {
                    await setTimeout(1000, undefined, { signal })
                  } catch {
                    controller.error(new Error('test body timeout'))
                  }
                }
              })
            )
          }
          case 'resolved':
          case 'timeout':
            assert.ok(init?.signal)
            await setTimeout(1000, undefined, { signal: init.signal })
            return assert.fail('timeout signal must abort the mock send')
          default:
            return assert.fail('withheld challenge must not call the provider')
        }
      }
    })
    const browser = new BrowserSession(w)
    const { stateId } = await w.app.startSignIn()
    let response = await browser.postChallenge({ address: OWNER, stateId })
    let mailEvent = 'challenge_mail'
    if (scenario === 'resend') {
      const initial = await readCreated(response)
      assert.ok(typeof initial.challengeId === 'string')
      await w.service.drain()
      w.advance(60_000)
      methods.length = 0
      mailEvent = 'resend_mail'
      response = await browser.resend({
        challengeId: initial.challengeId,
        address: OWNER
      })
    }
    assert.equal(response.status, 200)
    const created = await readCreated(response)
    assert.deepEqual(Object.keys(created).sort(), [
      'challengeId',
      'requestId',
      'status'
    ])
    assert.equal(created.status, 'ok')
    assert.ok(typeof created.challengeId === 'string')
    assert.ok(typeof created.requestId === 'string')
    await w.service.drain()
    const reservation = w.store.get(`reservation:${created.requestId}`)
    assert.ok(
      typeof reservation === 'object' &&
        reservation !== null &&
        'outcome' in reservation
    )
    const expectedStored =
      scenario === 'withheld'
        ? 'withheld_unlisted'
        : scenario === 'accepted' || scenario === 'resend'
          ? 'accepted'
          : scenario === 'timeout' ||
              scenario === 'bodyTimeout' ||
              scenario === 'resolved'
            ? 'uncertain'
            : 'failed'
    assert.equal(reservation.outcome, expectedStored)
    if (expectedStored === 'uncertain') {
      assert.ok('reconciled' in reservation)
      assert.equal(
        reservation.reconciled,
        scenario === 'resolved' ? 'sent' : 'unknown'
      )
    }
    consoleLog.mock.restore()
    const mail = captured.filter((entry) => entry.event === mailEvent)
    const timed = (
      /** @type {string} */ outcome,
      /** @type {number} */ elapsedMs
    ) => ({ outcome, elapsedMs })
    const start = { outcome: 'adapter_started' }
    const expected = {
      accepted: [start, timed('provider_accepted', 100)],
      withheld: [{ outcome: 'withheld_before_provider' }],
      rejected: [start, timed('provider_rejected', 100)],
      unauthorized: [start, timed('provider_credentials_rejected', 100)],
      forbidden: [start, timed('provider_credentials_rejected', 100)],
      throttled: [start, timed('provider_throttled', 100)],
      resend: [start, timed('provider_accepted', 100)],
      resolved: [
        start,
        timed('provider_timeout', 100),
        { outcome: 'reconcile_started' },
        timed('reconcile_sent', 100)
      ],
      bodyTimeout: [
        start,
        timed('provider_body_timeout', 100),
        { outcome: 'reconcile_started' },
        timed('reconcile_retry', 100),
        timed('reconcile_unknown', 300)
      ],
      timeout: [
        start,
        timed('provider_timeout', 100),
        { outcome: 'reconcile_started' },
        timed('reconcile_retry', 100),
        timed('reconcile_unknown', 300)
      ]
    }
    const expectedMail =
      expected[/** @type {keyof typeof expected} */ (scenario)]
    assert.deepEqual(
      mail.map(({ time, event, source, ...result }) => {
        assert.match(time, /^\d{4}-\d{2}-\d{2}T/)
        assert.equal(event, mailEvent)
        assert.equal(source, 'none')
        return result
      }),
      expectedMail
    )
    assert.deepEqual(
      methods,
      scenario === 'withheld'
        ? []
        : scenario === 'timeout' || scenario === 'bodyTimeout'
          ? ['POST', 'GET', 'GET']
          : scenario === 'resolved'
            ? ['POST', 'GET']
            : ['POST']
    )
    const serialized = JSON.stringify(mail)
    for (const forbidden of [
      OWNER,
      created.challengeId,
      created.requestId,
      'test-key-not-real',
      'test-provider-receipt',
      'private mock provider payload'
    ]) {
      assert.ok(!serialized.includes(forbidden))
    }
    t.diagnostic(
      JSON.stringify({
        scenario,
        responseStatus: response.status,
        methods,
        events: mail
      })
    )
  })
}

void test('a diagnostic sink failure does not stop an allowed send', async () => {
  const w = await makeWorld()
  w.service.logSink = {
    push(...entries) {
      if (entries.some((entry) => entry.event === 'challenge_mail')) {
        throw new Error('private mock log failure')
      }
    }
  }
  const browser = new BrowserSession(w)
  const { stateId } = await w.app.startSignIn()
  const response = await browser.postChallenge({ address: OWNER, stateId })
  assert.equal(response.status, 200)
  await w.service.drain()
  assert.equal(w.mailer.outbox.length, 1)
})
