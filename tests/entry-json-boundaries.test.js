// Local entry boundaries. The import tap returns real pre-generated keys,
// but does not prove native import accepts the deliberately malformed fields.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SalutantStoreDO } from '../src/entry.js'
import { toBase64Url } from '../src/crypto.js'
import { makeDOStorage, SERVICE_ORIGIN, OWNER } from './helpers.js'

/** @param {Record<string, string>} [overrides] */
function envFor(overrides = {}) {
  const bytes = () => toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  return {
    EPOCH: JSON.stringify({ value: 1 }),
    ALLOWLIST: JSON.stringify([OWNER]),
    APPS: '[]',
    RESEND_API_KEY: 'local-not-real',
    MAIL_FROM: 'local@example.test',
    CODE_HMAC_KEY: bytes(),
    STATE_HMAC_KEY: bytes(),
    SERVICE_ORIGIN,
    ...overrides
  }
}

/** @param {Awaited<ReturnType<typeof envFor>>} env */
function objectFor(env) {
  const storage = makeDOStorage()
  return new SalutantStoreDO(
    {
      storage,
      // No platform failure policy is simulated by this construction shim.
      /**
       * @template T
       * @param {() => Promise<T>} fn
       */
      blockConcurrencyWhile: (fn) => fn()
    },
    env
  )
}

void test('entry allowlist keeps null, string and array behavior and checks invalid iteration only inside service construction', async () => {
  for (const [value, expected] of [
    [null, []],
    ['ab', ['a', 'b']],
    [[OWNER], [OWNER]]
  ]) {
    const object = objectFor(envFor({ ALLOWLIST: JSON.stringify(value) }))
    const service = await object.service()
    assert.deepEqual([...service.allowlist], expected)
  }
  for (const value of [false, 3, {}]) {
    const object = objectFor(envFor({ ALLOWLIST: JSON.stringify(value) }))
    await assert.rejects(object.service(), /JSON value is not iterable/)
    const competing = objectFor(
      envFor({ ALLOWLIST: JSON.stringify(value), APPS: '{' })
    )
    await assert.rejects(
      competing.service(),
      SyntaxError,
      'APPS argument parses before Set consumes allowlist'
    )
  }
})

void test('entry epoch read evaluates now but always returns a promise, retaining unknown values and rejected null reads', async () => {
  /** @type {unknown[]} */
  const epochs = [{ value: { raw: true } }, {}, [], 7, 'text', false]
  for (const epoch of epochs) {
    const object = objectFor(envFor({ EPOCH: JSON.stringify(epoch) }))
    const service = await object.service()
    const result = service.epochSource.read()
    assert.ok(result instanceof Promise)
    assert.deepEqual(
      await result,
      typeof epoch === 'object' && epoch !== null && 'value' in epoch
        ? epoch.value
        : undefined
    )
  }
  const probeEnv = envFor({ EPOCH: '{"epochProbe":true}' })
  const originalParse = JSON.parse
  /** @type {unknown} */
  const thrown = { sentinel: 'uncoerced rejection' }
  const order = []
  const epochProbe = {
    get value() {
      order.push('read')
      throw thrown
    }
  }
  /** @type {unknown} */
  let rejected
  try {
    JSON.parse = (text, ...rest) => {
      /** @type {unknown} */
      const parsed =
        text === probeEnv.EPOCH ? epochProbe : originalParse(text, ...rest)
      return parsed
    }
    const probeService = await objectFor(probeEnv).service()
    assert.doesNotThrow(() => {
      rejected = probeService.epochSource.read()
    })
    order.push('returned')
  } finally {
    JSON.parse = originalParse
  }
  assert.deepEqual(order, ['read', 'returned'])
  assert.ok(rejected instanceof Promise)
  await assert.rejects(rejected, (reason) => reason === thrown)
  const object = objectFor(envFor({ EPOCH: 'null' }))
  const service = await object.service()
  /** @type {unknown} */
  let result
  assert.doesNotThrow(() => {
    result = service.epochSource.read()
  })
  assert.ok(result instanceof Promise)
  await assert.rejects(result, TypeError)
  const response = await service.fetch(
    new Request(`${SERVICE_ORIGIN}/v1/epoch`)
  )
  assert.equal(response.status, 500, 'unreadable epoch remains closed')
})
