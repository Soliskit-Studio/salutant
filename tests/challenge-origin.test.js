// Cross-site sign-in starts (R16): POST /v1/challenges is accepted only as
// application/json with no Origin, the service's own origin, or a registered
// app origin. Anything else is refused before any mail or limit is touched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeWorld, OWNER, SERVICE_ORIGIN, APP_ORIGIN } from './helpers.js'

/** @param {Awaited<ReturnType<typeof makeWorld>>} w @param {Record<string, string>} headers */
async function post(w, headers) {
  const start = await w.app.startSignIn()
  const res = await w.worker.fetch(
    new Request(`${SERVICE_ORIGIN}/v1/challenges`, {
      method: 'POST',
      headers,
      // Bytes, so the request carries exactly the content type given.
      body: new TextEncoder().encode(
        JSON.stringify({
          address: OWNER,
          appOrigin: APP_ORIGIN,
          stateId: start.stateId
        })
      )
    })
  )
  await w.service.drain()
  return res
}

const refused = [
  {
    why: 'a foreign origin',
    headers: {
      'content-type': 'application/json',
      origin: 'https://evil.example'
    }
  },
  {
    why: 'a sibling of the service origin',
    headers: {
      'content-type': 'application/json',
      origin: 'https://other.example.test'
    }
  },
  {
    why: 'the null origin',
    headers: { 'content-type': 'application/json', origin: 'null' }
  },
  {
    why: 'a form style text body from a foreign page',
    headers: { 'content-type': 'text/plain', origin: 'https://evil.example' }
  },
  {
    why: 'text/plain from the service origin',
    headers: { 'content-type': 'text/plain', origin: SERVICE_ORIGIN }
  },
  { why: 'no content type', headers: {} },
  {
    why: 'a lookalike of application/json',
    headers: { 'content-type': 'application/jsonp' }
  }
]
for (const { why, headers } of refused) {
  void test(`a sign-in start with ${why} is refused with no mail and no count`, async () => {
    const w = await makeWorld()
    const res = await post(w, headers)
    assert.equal(res.status, 400)
    assert.deepEqual(await res.json(), { error: 'bad_request' })
    assert.equal(w.mailer.attempts.length, 0)
    assert.deepEqual(
      w.store.transact((s) => [...s.keysWithPrefix('counter:')]),
      []
    )
    assert.ok(
      w.logSink.some(
        (e) => e.event === 'challenge' && e.outcome === 'rejected_origin'
      )
    )
  })
}

const accepted = [
  { why: 'no Origin header', headers: { 'content-type': 'application/json' } },
  {
    why: 'the service origin',
    headers: { 'content-type': 'application/json', origin: SERVICE_ORIGIN }
  },
  {
    why: 'a registered app origin',
    headers: { 'content-type': 'application/json', origin: APP_ORIGIN }
  },
  {
    why: 'a charset parameter and capitals',
    headers: { 'content-type': 'Application/JSON; charset=utf-8' }
  }
]
for (const { why, headers } of accepted) {
  void test(`a sign-in start with ${why} is accepted`, async () => {
    const w = await makeWorld()
    const res = await post(w, headers)
    assert.equal(res.status, 200)
    assert.equal(w.mailer.attempts.length, 1)
  })
}
