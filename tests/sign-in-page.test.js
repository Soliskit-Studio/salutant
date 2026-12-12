// R5 and the page side of the sign-in flow: the page's own script is run
// against a small fake document and a fake fetch, so the requests it makes
// can be counted without a browser.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { PAGE_HTML, PAGE_JS } from '../src/assets.js'
import { isRecord } from './helpers.js'

class FakeElement {
  constructor() {
    this.hidden = false
    this.disabled = false
    this.textContent = ''
    this.value = ''
    this.focused = false
    /** @type {Record<string, (event: { preventDefault(): void }) => unknown>} */
    this.handlers = {}
  }
  /**
   * @param {string} type
   * @param {(event: { preventDefault(): void }) => unknown} handler
   */
  addEventListener(type, handler) {
    this.handlers[type] = handler
  }
  /** @param {string} type */
  fire(type) {
    return this.handlers[type]({ preventDefault() {} })
  }
  focus() {
    this.focused = true
  }
}

/**
 * @param {unknown} body
 * @param {number} [status]
 */
function ok(body, status = 200) {
  return { ok: status < 400, status, json: () => Promise.resolve(body) }
}

function deferred() {
  /** @type {(value?: unknown) => void} */
  let finish = () => {}
  const promise = new Promise((resolve) => {
    finish = resolve
  })
  return { promise, resolve: finish }
}

/** @param {(url: string, n: number) => unknown} respond */
function loadPage(respond) {
  /** @type {Record<string, FakeElement>} */
  const elements = {}
  for (const id of [
    'address-form',
    'code-form',
    'message',
    'resend',
    'restart',
    'address',
    'code'
  ]) {
    elements[id] = new FakeElement()
  }
  elements['code-form'].hidden = true
  /** @type {{ url: string, key: string, body: Record<string, unknown> }[]} */
  const calls = []
  /** @type {string[]} */
  const assigned = []
  let keyCount = 0
  const context = vm.createContext({
    document: {
      /** @param {string} id */
      getElementById: (id) => elements[id]
    },
    location: {
      search: '?app=https%3A%2F%2Fapp.example.test&state=s',
      /** @param {string} url */
      assign: (url) => assigned.push(url)
    },
    crypto: { randomUUID: () => `key-${String(++keyCount)}` },
    URLSearchParams,
    URL,
    encodeURIComponent,
    JSON,
    /**
     * @param {string} url
     * @param {{ headers: Record<string, string>, body: string }} init
     */
    fetch: (url, init) => {
      /** @type {unknown} */
      const body = JSON.parse(init.body)
      assert.ok(isRecord(body))
      calls.push({ url, key: init.headers['idempotency-key'], body })
      return respond(url, calls.length)
    }
  })
  vm.runInContext(PAGE_JS, context)
  return { elements, calls, assigned }
}

/** @param {ReturnType<typeof loadPage>} page */
async function reachCodeStage(page) {
  page.elements.address.value = 'owner@example.test'
  await page.elements['address-form'].fire('submit')
}

void test('the first send carries an idempotency key and a network failure retries with the same key', async () => {
  let attempt = 0
  const page = loadPage(() => {
    attempt += 1
    if (attempt === 1) return Promise.reject(new Error('network'))
    return Promise.resolve(ok({ challengeId: 'c1' }))
  })
  page.elements.address.value = 'owner@example.test'
  await page.elements['address-form'].fire('submit')
  assert.equal(page.elements['code-form'].hidden, true, 'still on stage one')
  await page.elements['address-form'].fire('submit')
  assert.equal(page.calls.length, 2)
  assert.ok(page.calls[0].key, 'the first request has a key')
  assert.equal(page.calls[1].key, page.calls[0].key, 'the retry reuses it')
  assert.equal(page.elements['code-form'].hidden, false)
})

void test('a changed address or any received response gets a new key', async () => {
  let attempt = 0
  const page = loadPage(() => {
    attempt += 1
    if (attempt === 1) return Promise.reject(new Error('network'))
    return Promise.resolve(
      ok({ challengeId: `c${String(attempt)}` }, attempt === 2 ? 500 : 200)
    )
  })
  page.elements.address.value = 'owner@example.test'
  await page.elements['address-form'].fire('submit')
  page.elements.address.value = 'other@example.test'
  await page.elements['address-form'].fire('submit')
  assert.notEqual(page.calls[1].key, page.calls[0].key, 'new address')
  await page.elements['address-form'].fire('submit')
  assert.notEqual(
    page.calls[2].key,
    page.calls[1].key,
    'a received response, even an error, drops the key'
  )
})

void test('a resend names its challenge, has its own key and shows the wait message on a refusal', async () => {
  const page = loadPage((_url, n) => {
    if (n === 1) return Promise.resolve(ok({ challengeId: 'c1' }))
    return Promise.resolve(
      n === 2 ? ok({ error: 'cooldown' }, 429) : ok({}, 200)
    )
  })
  await reachCodeStage(page)
  await page.elements.resend.fire('click')
  const first = page.calls[1]
  assert.equal(first.body.resendOf, 'c1')
  assert.equal(first.body.address, 'owner@example.test')
  assert.ok(first.key && first.key !== page.calls[0].key)
  assert.match(page.elements.message.textContent, /wait a little/)
  assert.equal(page.elements.resend.disabled, false, 'button is usable again')
  await page.elements.resend.fire('click')
  assert.notEqual(page.calls[2].key, first.key, 'a new request, a new key')
  assert.match(page.elements.message.textContent, /new code is on its way/)
})

void test('a double-click on Continue sends one verify and resend is blocked while it runs', async () => {
  const verify = deferred()
  const page = loadPage((url) =>
    url.includes('/verify') ? verify.promise : ok({ challengeId: 'c1' })
  )
  await reachCodeStage(page)
  page.elements.code.value = '123456'
  const first = page.elements['code-form'].fire('submit')
  const second = page.elements['code-form'].fire('submit')
  await second
  await page.elements.resend.fire('click')
  const verifies = page.calls.filter((c) => c.url.includes('/verify'))
  assert.equal(verifies.length, 1, 'one verify request')
  assert.equal(page.calls.length, 2, 'no resend went out during the verify')
  assert.equal(page.elements.resend.disabled, true)
  verify.resolve(ok({ error: 'invalid_or_expired_code' }, 200))
  await first
  assert.equal(page.elements.resend.disabled, false)
  assert.match(page.elements.message.textContent, /did not work/)
})

void test('the address step sends the app and state, shows the same message and sends one request on a double-click', async () => {
  const start = deferred()
  const page = loadPage(() => start.promise)
  page.elements.address.value = 'owner@example.test'
  const first = page.elements['address-form'].fire('submit')
  const second = page.elements['address-form'].fire('submit')
  assert.equal(page.calls.length, 1, 'the second submit is ignored')
  start.resolve(ok({}, 200))
  await Promise.all([first, second])
  assert.equal(page.calls[0].body.appOrigin, 'https://app.example.test')
  assert.equal(page.calls[0].body.stateId, 's')
  assert.equal(page.elements['address-form'].hidden, true)
  assert.equal(page.elements['code-form'].hidden, false)
  assert.match(page.elements.message.textContent, /If we can sign you in/)
})

void test('a failed address request shows the error and keeps the address form', async () => {
  const page = loadPage(() => Promise.reject(new Error('network')))
  await reachCodeStage(page)
  assert.match(page.elements.message.textContent, /Something went wrong/)
  assert.equal(page.elements['address-form'].hidden, false)
  assert.equal(page.elements['code-form'].hidden, true)
})

void test('a resend that fails shows the error and the button works again', async () => {
  const page = loadPage((_url, n) => {
    if (n === 1) return Promise.resolve(ok({ challengeId: 'c1' }))
    return n === 2
      ? Promise.resolve(ok({}, 500))
      : Promise.reject(new Error('network'))
  })
  await reachCodeStage(page)
  await page.elements.resend.fire('click')
  assert.match(page.elements.message.textContent, /Something went wrong/)
  assert.equal(page.elements.resend.disabled, false)
  page.elements.message.textContent = ''
  await page.elements.resend.fire('click')
  assert.equal(page.calls.length, 3, 'a second resend is allowed')
  assert.match(page.elements.message.textContent, /Something went wrong/)
  assert.equal(page.elements.resend.disabled, false)
})

void test('a failed verify request shows the error and can be tried again', async () => {
  const page = loadPage((url) =>
    url.includes('/verify')
      ? Promise.reject(new Error('network'))
      : Promise.resolve(ok({ challengeId: 'a/b c' }))
  )
  await reachCodeStage(page)
  page.elements.code.value = '123456'
  await page.elements['code-form'].fire('submit')
  assert.match(page.elements.message.textContent, /Something went wrong/)
  assert.equal(page.elements.resend.disabled, false)
  await page.elements['code-form'].fire('submit')
  const verifies = page.calls.filter((c) => c.url.includes('/verify'))
  assert.equal(verifies.length, 2, 'not stuck busy')
  assert.equal(verifies[0].url, '/v1/challenges/a%2Fb%20c/verify')
  assert.equal(verifies[0].body.code, '123456')
  assert.equal(verifies[0].body.address, 'owner@example.test')
})

void test('a verified code carries the browser to the callback with the short code', async () => {
  const page = loadPage((url) => {
    if (url.includes('/verify')) {
      return Promise.resolve(
        ok({ callbackUrl: 'https://app.example.test/cb', code: 'a b+c' })
      )
    }
    return Promise.resolve(ok({ challengeId: 'c1' }))
  })
  await reachCodeStage(page)
  page.elements.code.value = '123456'
  await page.elements['code-form'].fire('submit')
  assert.equal(page.calls.length, 2, 'no call to the app from the page')
  assert.deepEqual(page.assigned, [
    'https://app.example.test/cb?code=a%20b%2Bc'
  ])
  assert.equal(page.elements.resend.disabled, false)
})

void test('the short code is added to a callback that already has a query or a fragment', async () => {
  for (const [callbackUrl, expected] of [
    [
      'https://app.example.test/cb?next=%2Fhome',
      'https://app.example.test/cb?next=%2Fhome&code=c1'
    ],
    [
      'https://app.example.test/cb#top',
      'https://app.example.test/cb?code=c1#top'
    ],
    [
      'https://app.example.test/cb?a=1#top',
      'https://app.example.test/cb?a=1&code=c1#top'
    ]
  ]) {
    const page = loadPage((url) =>
      url.includes('/verify')
        ? Promise.resolve(ok({ callbackUrl, code: 'c1' }))
        : Promise.resolve(ok({ challengeId: 'c1' }))
    )
    await reachCodeStage(page)
    page.elements.code.value = '123456'
    await page.elements['code-form'].fire('submit')
    assert.deepEqual(page.assigned, [expected])
  }
})

void test('a refused start keeps the visitor on the start form with the wait or try again message', async () => {
  for (const [status, text] of /** @type {[number, string][]} */ ([
    [429, 'Please wait a little before asking for another code.'],
    [500, 'Something went wrong. Please try again.']
  ])) {
    const page = loadPage(() => Promise.resolve(ok({}, status)))
    page.elements.address.value = 'owner@example.test'
    await page.elements['address-form'].fire('submit')
    assert.equal(page.elements['code-form'].hidden, true, 'no code form')
    assert.equal(page.elements['address-form'].hidden, false)
    assert.equal(page.elements.message.textContent, text)
  }
})

void test('Start over returns to the email step with a clean slate and is ignored while a request runs', async () => {
  const hold = deferred()
  let attempt = 0
  const page = loadPage(() => {
    attempt += 1
    if (attempt === 1) return Promise.resolve(ok({ challengeId: 'c1' }))
    return hold.promise
  })
  await reachCodeStage(page)
  assert.equal(page.elements['code-form'].hidden, false)
  page.elements.code.value = '123456'
  const pending = page.elements.resend.fire('click')
  page.elements.restart.fire('click')
  assert.equal(page.elements['code-form'].hidden, false, 'ignored while busy')
  hold.resolve(ok({ status: 'ok' }))
  await pending
  page.elements.restart.fire('click')
  assert.equal(page.elements['code-form'].hidden, true)
  assert.equal(page.elements['address-form'].hidden, false)
  assert.equal(page.elements.code.value, '')
  assert.equal(
    page.elements.address.focused,
    true,
    'focus returns to the address field'
  )
  assert.equal(page.elements.message.textContent, '')
  await page.elements['address-form'].fire('submit')
  assert.equal(page.calls.length, 3, 'a new start request is possible')
  assert.equal(page.calls[2].body.resendOf, undefined)
})

void test('the forms allow autofill and moving stages moves focus', async () => {
  assert.ok(PAGE_HTML.includes('autocomplete="email"'))
  assert.ok(PAGE_HTML.includes('autocomplete="one-time-code"'))
  assert.ok(!PAGE_HTML.includes('autocomplete="off"'))
  const page = loadPage(() => Promise.resolve(ok({ challengeId: 'c1' })))
  await reachCodeStage(page)
  assert.equal(
    page.elements.code.focused,
    true,
    'focus moves to the code field'
  )
})
