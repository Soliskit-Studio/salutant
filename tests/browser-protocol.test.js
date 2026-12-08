// R16 browser protocol and the required cross-site login-CSRF mock test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import https from 'node:https'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  makeWorld,
  BrowserSession,
  honestSignIn,
  OWNER,
  STRANGER,
  SERVICE_ORIGIN,
  APP_ORIGIN,
  readCreated,
  readVerified
} from './helpers.js'

// The browser type named by SALUTANT_BROWSER. An unknown name fails here with
// the same message as before.
/**
 * @param {typeof import('playwright')} playwright
 * @param {string} engine
 */
function launcherFor(playwright, engine) {
  const launcher =
    engine === 'webkit'
      ? playwright.webkit
      : engine === 'chromium'
        ? playwright.chromium
        : engine === 'firefox'
          ? playwright.firefox
          : undefined
  assert.ok(launcher, `unknown engine: ${engine}`)
  return launcher
}

// The code in the last mail. A mailer that sent nothing fails here as an
// assertion, where the missing code reached the page as undefined.
/** @param {{ lastCode(): string | undefined }} mailer */
function sentCode(mailer) {
  const code = mailer.lastCode()
  assert.ok(code, 'a sign-in code was mailed')
  return code
}

// The TCP port of the page server. A server that is missing or has no TCP
// address fails here as an assertion, where reading the port was a TypeError.
/** @param {import('node:https').Server | undefined} server */
function portOf(server) {
  assert.ok(server, 'the page server was created')
  const address = server.address()
  assert.ok(
    address !== null && typeof address === 'object',
    'the page server has a TCP address'
  )
  return address.port
}

void test('end to end: address, code, redeem, session - with only first-party cookies in play', async () => {
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const r = await honestSignIn(w, { browser })
  assert.equal(r.page.status, 200)
  assert.ok(r.complete, 'honest sign-in reached the callback')
  assert.equal(r.complete.status, 200)
  assert.equal(r.complete.body.sub, OWNER)
  // Every cookie set anywhere in the flow is first-party and host-only.
  const serviceCookies = r.create.headers.getSetCookie()
  for (const line of serviceCookies) {
    assert.ok(
      line.includes('HttpOnly') &&
        line.includes('Secure') &&
        line.includes('SameSite=Strict')
    )
    assert.ok(!line.toLowerCase().includes('domain='), 'host-only')
  }
  assert.ok(
    r.complete.setCookie.includes('SameSite=Lax') &&
      !r.complete.setCookie.toLowerCase().includes('domain=')
  )
  assert.ok(
    r.start.setCookie.includes('HttpOnly') &&
      r.start.setCookie.includes('Secure') &&
      r.start.setCookie.includes('SameSite=Lax') &&
      !r.start.setCookie.toLowerCase().includes('domain='),
    'the app secret cookie is host-only'
  )
})

void test('the binding cookie dies with the code', async () => {
  // Created and refused starts both set the binding cookie with a
  // Max-Age matching the 30-minute code life.
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
  for (const address of [OWNER, STRANGER]) {
    const res = await browser.postChallenge({
      address,
      stateId: start.stateId
    })
    const lines = res.headers.getSetCookie()
    assert.equal(lines.length, 1)
    assert.ok(lines[0].includes('Max-Age=1800'), lines[0])
  }
})

void test('wrong and sibling origins are not served and cannot start challenges', async () => {
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  for (const origin of [
    'https://evil.example.test',
    'https://evil.app.example.test',
    'https://app.example.test.evil.test'
  ]) {
    const page = await browser.getPage(origin, 'x'.repeat(43))
    assert.equal(page.status, 400, origin)
    const res = await browser.postChallenge({
      address: OWNER,
      appOrigin: origin,
      stateId: 'x'.repeat(43)
    })
    assert.equal(res.status, 400, origin)
  }
})

void test('the verify response returns only the registered callback and a short code', async () => {
  const w = await makeWorld()
  const r = await honestSignIn(w)
  assert.equal(r.verified.callbackUrl, `${APP_ORIGIN}/auth/callback`)
  assert.equal(
    new URL(r.verified.callbackUrl).search,
    '',
    'no token in the URL'
  )
  assert.deepEqual(Object.keys(r.verified).sort(), ['callbackUrl', 'code'])
})

void test('extra fields naming an outside address do not change the registered callback', async () => {
  const w = await makeWorld()
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
  const res = await w.worker.fetch(
    new Request(`${SERVICE_ORIGIN}/v1/challenges`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        address: OWNER,
        appOrigin: APP_ORIGIN,
        stateId: start.stateId,
        callbackUrl: 'https://evil.example.test/steal',
        redirect: 'https://evil.example.test/',
        redirectUri: 'https://evil.example.test/'
      })
    })
  )
  browser._storeCookies(res)
  const created = await readCreated(res)
  await w.service.drain()
  const verify = await browser.verify({
    challengeId: created.challengeId,
    code: w.mailer.lastCode(),
    address: OWNER
  })
  const verified = await readVerified(verify)
  assert.equal(
    verified.callbackUrl,
    `${APP_ORIGIN}/auth/callback`,
    'only the registered callback is returned'
  )
  assert.ok(
    !JSON.stringify(verified).includes('evil.example.test'),
    'no outside address anywhere in the response'
  )
})

void test('the state in the link is a hash of the app secret, never the secret', async () => {
  const w = await makeWorld()
  const start = await w.app.startSignIn()
  assert.notEqual(start.stateId, start.cookieValue)
  assert.ok(start.pageUrl.includes(encodeURIComponent(start.stateId)))
  assert.ok(!start.pageUrl.includes(start.cookieValue))
  assert.ok(start.setCookie.startsWith(`pre=${start.cookieValue};`))
})

void test("login CSRF: a link started by the attacker cannot log the victim into the attacker's session", async () => {
  const w = await makeWorld()
  // The attacker starts a sign-in in their own browser, so the secret
  // cookie is theirs, and sends the victim the page link.
  const attack = await honestSignIn(w, { redeem: false })
  // The victim opens the link and verifies their own address's code. The
  // short code comes back to the victim's browser, which has no matching
  // secret cookie at the app.
  const victimStart = await w.app.startSignIn()
  const victimComplete = await w.app.handleCallback(
    attack.verified.code,
    `pre=${victimStart.cookieValue}`
  )
  assert.equal(victimComplete.status, 401)
  assert.equal(w.appStore.keysWithPrefix('session:').length, 0, 'no session')
  // The burned code is dead for the attacker too.
  const ownComplete = await w.app.handleCallback(
    attack.verified.code,
    `pre=${attack.start.cookieValue}`
  )
  assert.equal(ownComplete.status, 401)
})

void test('the callback without the secret cookie or the code is refused before any call to the service', async () => {
  const w = await makeWorld()
  const r = await honestSignIn(w, { redeem: false })
  for (const [code, header] of [
    [r.verified.code, null],
    [r.verified.code, 'sess=abcdef'],
    [null, `pre=${r.start.cookieValue}`]
  ]) {
    const res = await w.app.handleCallback(code, header)
    assert.equal(res.status, 401)
    assert.deepEqual(res.body, { error: 'no_session' })
  }
  // The refused attempts did not use the code.
  const ok = await w.app.handleCallback(
    r.verified.code,
    `pre=${r.start.cookieValue}`
  )
  assert.equal(ok.status, 200)
})

// Real-browser check. Skipped unless SALUTANT_BROWSER names an engine
// ("webkit" or "chromium"); when set, a missing Playwright, a missing
// engine or any failed step fails the test. The page is served over
// https from the same worker the other tests use, with a throwaway
// certificate made in a temporary folder at run time. Only the app's
// callback is stubbed. The service cookie goes through the real browser.
const ENGINE = process.env.SALUTANT_BROWSER
void test(
  'real browser: sign-in works and the browser keeps and returns the service cookie',
  { skip: ENGINE ? false : 'set SALUTANT_BROWSER=webkit or chromium to run' },
  async () => {
    const playwright = await import('playwright')
    assert.ok(ENGINE, 'SALUTANT_BROWSER names the engine')
    const launcher = launcherFor(playwright, ENGINE)
    const dir = mkdtempSync(join(tmpdir(), 'salutant-cert-'))
    const w = await makeWorld()
    /** @type {import('node:https').Server | undefined} */
    let server
    let browser
    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'ec',
          '-pkeyopt',
          'ec_paramgen_curve:prime256v1',
          '-nodes',
          '-keyout',
          join(dir, 'k.pem'),
          '-out',
          join(dir, 'c.pem'),
          '-days',
          '1',
          '-subj',
          '/CN=localhost',
          '-addext',
          'subjectAltName=DNS:localhost'
        ],
        { stdio: 'ignore' }
      )
      server = https.createServer(
        {
          key: readFileSync(join(dir, 'k.pem')),
          cert: readFileSync(join(dir, 'c.pem'))
        },
        (req, res) => {
          void (async () => {
            // The app's completion page is not the service's, and the app
            // callback is stubbed: answer it here with a plain page so the
            // browser's own handling of a JSON document is not under test.
            if (req.url === '/done') {
              res.setHeader('content-type', 'text/html; charset=utf-8')
              res.end('<!doctype html><title>done</title>')
              return
            }
            const chunks = []
            for await (const c of req) chunks.push(c)
            const hasBody = !['GET', 'HEAD'].includes(req.method ?? '')
            const out = await w.worker.fetch(
              new Request(
                `https://localhost:${String(portOf(server))}${String(req.url)}`,
                {
                  ...(req.method === undefined ? {} : { method: req.method }),
                  headers: Object.fromEntries(
                    Object.entries(req.headers).map(([name, value]) => [
                      name,
                      // The local server stands in for the service, so the
                      // browser's own origin is the service origin here.
                      name === 'origin' &&
                      String(value) ===
                        `https://localhost:${String(portOf(server))}`
                        ? SERVICE_ORIGIN
                        : String(value)
                    ])
                  ),
                  ...(hasBody ? { body: Buffer.concat(chunks) } : {})
                }
              )
            )
            const cookies = out.headers.getSetCookie()
            for (const [k, v] of out.headers)
              if (k !== 'set-cookie') res.setHeader(k, v)
            if (cookies.length) res.setHeader('set-cookie', cookies)
            res.statusCode = out.status
            res.end(Buffer.from(await out.arrayBuffer()))
          })()
        }
      )
      await new Promise((resolve) =>
        server?.listen(0, '127.0.0.1', () => {
          resolve(undefined)
        })
      )
      const origin = `https://localhost:${String(portOf(server))}`
      browser = await launcher.launch()
      const context = await browser.newContext({ ignoreHTTPSErrors: true })
      const page = await context.newPage()
      await page.route(`${APP_ORIGIN}/**`, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><title>app</title>'
        })
      )
      /** @type {string[]} */
      const problems = []
      page.on('console', (m) => {
        if (m.type() === 'error') problems.push(m.text())
      })
      await page.goto(
        `${origin}/?app=${encodeURIComponent(APP_ORIGIN)}&state=${'x'.repeat(43)}`
      )
      await page.fill('#address', OWNER)
      await page.click('#address-form button')
      await page.waitForSelector('#code-form:not([hidden])')
      await w.service.drain()
      const cookies = await context.cookies()
      const sb = cookies.filter((c) => c.name.startsWith('sb_'))
      assert.equal(sb.length, 1, 'the browser kept the service cookie')
      assert.equal(sb[0].secure, true)
      assert.equal(sb[0].httpOnly, true)
      assert.equal(sb[0].sameSite, 'Strict')
      assert.ok(sb[0].path.endsWith('/verify'))
      await page.fill('#code', sentCode(w.mailer))
      const verified = page.waitForResponse((r) => r.url().includes('/verify'))
      await page.click('#code-form button[type="submit"]')
      assert.equal(
        (await verified).status(),
        200,
        'verify only succeeds if the cookie came back'
      )
      await page.waitForURL(`${APP_ORIGIN}/auth/callback?code=*`)
      assert.deepEqual(
        problems.filter((t) => /content security policy/i.test(t)),
        [],
        'no policy violations'
      )
      // Same flow again, but the browser's cookies are dropped before
      // the code is entered: the right code alone is refused.
      await page.goto(
        `${origin}/?app=${encodeURIComponent(APP_ORIGIN)}&state=${'y'.repeat(43)}`
      )
      await page.fill('#address', OWNER)
      await page.click('#address-form button')
      await page.waitForSelector('#code-form:not([hidden])')
      await w.service.drain()
      await context.clearCookies()
      await page.fill('#code', sentCode(w.mailer))
      await page.click('#code-form button[type="submit"]')
      await page.waitForFunction(() => {
        const message = document.getElementById('message')
        if (message === null)
          throw new TypeError('the message element is missing')
        return message.textContent.includes('did not work')
      })
      assert.ok(
        page.url().startsWith(`${origin}/?app=`),
        'still on the sign-in page'
      )
    } finally {
      if (browser) await browser.close()
      if (server) server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

// The page shows its own message when the final step is refused: a wrong
// code, a refused creation and aborted requests each show a generic
// message, and the page never navigates away.
void test(
  'real browser: a refused final step shows the sign-in failed message and does not navigate',
  { skip: ENGINE ? false : 'set SALUTANT_BROWSER=webkit or chromium to run' },
  async () => {
    const playwright = await import('playwright')
    assert.ok(ENGINE, 'SALUTANT_BROWSER names the engine')
    const launcher = launcherFor(playwright, ENGINE)
    const dir = mkdtempSync(join(tmpdir(), 'salutant-cert-'))
    const w = await makeWorld()
    /** @type {import('node:https').Server | undefined} */
    let server
    let browser
    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'ec',
          '-pkeyopt',
          'ec_paramgen_curve:prime256v1',
          '-nodes',
          '-keyout',
          join(dir, 'k.pem'),
          '-out',
          join(dir, 'c.pem'),
          '-days',
          '1',
          '-subj',
          '/CN=localhost',
          '-addext',
          'subjectAltName=DNS:localhost'
        ],
        { stdio: 'ignore' }
      )
      server = https.createServer(
        {
          key: readFileSync(join(dir, 'k.pem')),
          cert: readFileSync(join(dir, 'c.pem'))
        },
        (req, res) => {
          void (async () => {
            const chunks = []
            for await (const c of req) chunks.push(c)
            const hasBody = !['GET', 'HEAD'].includes(req.method ?? '')
            const out = await w.worker.fetch(
              new Request(
                `https://localhost:${String(portOf(server))}${String(req.url)}`,
                {
                  ...(req.method === undefined ? {} : { method: req.method }),
                  headers: Object.fromEntries(
                    Object.entries(req.headers).map(([name, value]) => [
                      name,
                      // The local server stands in for the service, so the
                      // browser's own origin is the service origin here.
                      name === 'origin' &&
                      String(value) ===
                        `https://localhost:${String(portOf(server))}`
                        ? SERVICE_ORIGIN
                        : String(value)
                    ])
                  ),
                  ...(hasBody ? { body: Buffer.concat(chunks) } : {})
                }
              )
            )
            const cookies = out.headers.getSetCookie()
            for (const [k, v] of out.headers)
              if (k !== 'set-cookie') res.setHeader(k, v)
            if (cookies.length) res.setHeader('set-cookie', cookies)
            res.statusCode = out.status
            res.end(Buffer.from(await out.arrayBuffer()))
          })()
        }
      )
      await new Promise((resolve) =>
        server?.listen(0, '127.0.0.1', () => {
          resolve(undefined)
        })
      )
      const origin = `https://localhost:${String(portOf(server))}`
      browser = await launcher.launch()
      const context = await browser.newContext({ ignoreHTTPSErrors: true })
      const page = await context.newPage()
      const start = `${origin}/?app=${encodeURIComponent(APP_ORIGIN)}&state=${'x'.repeat(43)}`
      await page.goto(start)
      await page.fill('#address', OWNER)
      await page.click('#address-form button')
      await page.waitForSelector('#code-form:not([hidden])')
      await w.service.drain()
      await page.fill('#code', '000000')
      await page.click('#code-form button[type="submit"]')
      await page.waitForFunction(() => {
        const message = document.getElementById('message')
        if (message === null)
          throw new TypeError('the message element is missing')
        return (
          message.textContent ===
          'That code did not work. Check it and try again.'
        )
      })
      assert.equal(page.url(), start, 'the page did not navigate')
      // The page's two network failure paths: an aborted challenge request
      // and an aborted verify request each show the generic failure message
      // without navigating.
      await page.route('**/v1/challenges', (route) => route.abort())
      await page.goto(start)
      await page.fill('#address', OWNER)
      await page.click('#address-form button')
      await page.waitForFunction(() => {
        const message = document.getElementById('message')
        if (message === null)
          throw new TypeError('the message element is missing')
        return message.textContent === 'Something went wrong. Please try again.'
      })
      assert.equal(page.url(), start, 'the page did not navigate')
      await page.unroute('**/v1/challenges')
      // A refused creation response (rate limited) shows the wait message
      // and keeps the visitor on the start form, without navigating.
      await page.route('**/v1/challenges', (route) =>
        route.fulfill({
          status: 429,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'rate_limited' })
        })
      )
      await page.goto(start)
      await page.fill('#address', OWNER)
      await page.click('#address-form button')
      await page.waitForFunction(() => {
        const message = document.getElementById('message')
        if (message === null)
          throw new TypeError('the message element is missing')
        return (
          message.textContent ===
          'Please wait a little before asking for another code.'
        )
      })
      await page.waitForFunction(() => {
        const form = document.getElementById('code-form')
        if (form === null) throw new TypeError('the code form is missing')
        return form.hidden
      })
      assert.equal(page.url(), start, 'the page did not navigate')
      await page.unroute('**/v1/challenges')
      await page.goto(start)
      await page.fill('#address', OWNER)
      await page.click('#address-form button')
      await page.waitForSelector('#code-form:not([hidden])')
      await w.service.drain()
      await page.route('**/v1/challenges/*/verify', (route) => route.abort())
      await page.fill('#code', sentCode(w.mailer))
      await page.click('#code-form button[type="submit"]')
      await page.waitForFunction(() => {
        const message = document.getElementById('message')
        if (message === null)
          throw new TypeError('the message element is missing')
        return message.textContent === 'Something went wrong. Please try again.'
      })
      assert.equal(page.url(), start, 'the page did not navigate')
    } finally {
      if (browser) await browser.close()
      if (server) server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

// The page served without its launch parameters (a bookmark, a shared
// link, a stripped redirect) must still fail safe: the empty-parameter
// fallbacks run, the service refuses the parameterless request, and the
// page shows only its generic messages without navigating away.
void test(
  'real browser: the page without its launch parameters fails safe and stays on the page',
  { skip: ENGINE ? false : 'set SALUTANT_BROWSER=webkit or chromium to run' },
  async () => {
    const playwright = await import('playwright')
    assert.ok(ENGINE, 'SALUTANT_BROWSER names the engine')
    const launcher = launcherFor(playwright, ENGINE)
    const dir = mkdtempSync(join(tmpdir(), 'salutant-cert-'))
    const w = await makeWorld()
    /** @type {import('node:https').Server | undefined} */
    let server
    let browser
    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'ec',
          '-pkeyopt',
          'ec_paramgen_curve:prime256v1',
          '-nodes',
          '-keyout',
          join(dir, 'k.pem'),
          '-out',
          join(dir, 'c.pem'),
          '-days',
          '1',
          '-subj',
          '/CN=localhost',
          '-addext',
          'subjectAltName=DNS:localhost'
        ],
        { stdio: 'ignore' }
      )
      server = https.createServer(
        {
          key: readFileSync(join(dir, 'k.pem')),
          cert: readFileSync(join(dir, 'c.pem'))
        },
        (req, res) => {
          void (async () => {
            const chunks = []
            for await (const c of req) chunks.push(c)
            const hasBody = !['GET', 'HEAD'].includes(req.method ?? '')
            const out = await w.worker.fetch(
              new Request(
                `https://localhost:${String(portOf(server))}${String(req.url)}`,
                {
                  ...(req.method === undefined ? {} : { method: req.method }),
                  headers: Object.fromEntries(
                    Object.entries(req.headers).map(([name, value]) => [
                      name,
                      // The local server stands in for the service, so the
                      // browser's own origin is the service origin here.
                      name === 'origin' &&
                      String(value) ===
                        `https://localhost:${String(portOf(server))}`
                        ? SERVICE_ORIGIN
                        : String(value)
                    ])
                  ),
                  ...(hasBody ? { body: Buffer.concat(chunks) } : {})
                }
              )
            )
            const cookies = out.headers.getSetCookie()
            for (const [k, v] of out.headers)
              if (k !== 'set-cookie') res.setHeader(k, v)
            if (cookies.length) res.setHeader('set-cookie', cookies)
            res.statusCode = out.status
            res.end(Buffer.from(await out.arrayBuffer()))
          })()
        }
      )
      await new Promise((resolve) =>
        server?.listen(0, '127.0.0.1', () => {
          resolve(undefined)
        })
      )
      const origin = `https://localhost:${String(portOf(server))}`
      browser = await launcher.launch()
      const context = await browser.newContext({ ignoreHTTPSErrors: true })
      const page = await context.newPage()
      /** @type {string[]} */
      const problems = []
      page.on('console', (m) => {
        if (m.type() === 'error') problems.push(m.text())
      })
      // No app and no state parameters: the page is still served (with a
      // 400) and its script runs with both fallbacks.
      const bare = `${origin}/`
      await page.goto(bare)
      await page.fill('#address', OWNER)
      await page.click('#address-form button')
      // The service refuses the parameterless request with a 400, and the
      // page says something went wrong, stays on the start form and never
      // offers a code form for a challenge that does not exist.
      await page.waitForFunction(() => {
        const message = document.getElementById('message')
        if (message === null)
          throw new TypeError('the message element is missing')
        return message.textContent.includes('Something went wrong')
      })
      await page.waitForFunction(() => {
        const form = document.getElementById('code-form')
        if (form === null) throw new TypeError('the code form is missing')
        return form.hidden
      })
      assert.equal(page.url(), bare, 'the page never navigated')
      assert.equal(w.mailer.attempts.length, 0, 'no mail was attempted')
      assert.deepEqual(
        problems.filter((t) => /content security policy/i.test(t)),
        [],
        'no policy violations'
      )
    } finally {
      if (browser) await browser.close()
      if (server) server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
)
