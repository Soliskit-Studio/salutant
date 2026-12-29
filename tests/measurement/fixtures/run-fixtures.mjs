// Proves the measurement harness behaviors the plan requires, including
// proving each run-failing check by making it fail. Fixtures live outside the
// production file lists, so they never enter the inventory or the baseline.
// Re-run these after any upgrade to a tool in the measuring setup.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import libCoverage from 'istanbul-lib-coverage'
import { chromium } from 'playwright'
import { PAGE_HTML, PAGE_JS } from '../../../src/assets.js'
import { isRecord } from '../../helpers.js'
import { CoverageConflict, mergeV8Entries, uncovered } from '../v8merge.mjs'
import { toFileCoverage, summarize } from '../convert.mjs'
import {
  MeasurementFailure,
  validateBrowserDir,
  validateServerDir
} from '../validate.mjs'
import { checkServedScripts, findInlineScripts } from '../checks.mjs'
import { pageScriptLineShift, shiftCoverageLines, root } from '../filelists.mjs'

const { createFileCoverage } = libCoverage
const here = fileURLToPath(new URL('.', import.meta.url))
/** @type {string[]} */
const results = []
/**
 * @param {string} name
 * @param {() => unknown} fn
 */
async function proof(name, fn) {
  try {
    await fn()
    results.push(`ok - ${name}`)
  } catch (error) {
    results.push(
      `FAIL - ${name}: ${error instanceof Error ? error.message : String(error)}`
    )
    process.exitCode = 1
  }
}

/** @param {Awaited<ReturnType<typeof toFileCoverage>>} cov */
const lineHits = (cov) => createFileCoverage(cov).getLineCoverage()

// Runs a fixture program with coverage on and returns its converted coverage.
/** @param {string} fileAbs */
async function nodeCoverageFor(fileAbs) {
  const dir = mkdtempSync(join(tmpdir(), 'fx-cov-'))
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileAbs], {
      env: { ...process.env, NODE_V8_COVERAGE: dir },
      stdio: 'ignore'
    })
    child.on('exit', (code) => {
      if (code === 0) {
        resolve(undefined)
      } else {
        reject(new Error(`fixture exited ${String(code)}`))
      }
    })
  })
  const url = 'file://' + fileAbs
  /** @type {Array<Record<string, unknown>>} */
  const entries = []
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
    /** @type {unknown} */
    const d = JSON.parse(readFileSync(join(dir, f), 'utf8'))
    assert(isRecord(d) && Array.isArray(d.result))
    for (const r of d.result) {
      assert(isRecord(r))
      if (r.url === url) entries.push(r)
    }
  }
  assert(entries.length > 0, `no coverage entry for ${url}`)
  const source = readFileSync(fileAbs, 'utf8')
  const merged = mergeV8Entries(
    entries.map((e) => ({ url: e.url, source, functions: e.functions }))
  )
  return toFileCoverage(coverageOf(merged, url), fileAbs)
}

// A temp file with fixture content, so the converter reads real paths.
/**
 * @param {string} name
 * @param {string} content
 */
function tempScript(name, content) {
  const dir = mkdtempSync(join(tmpdir(), 'fx-js-'))
  const abs = join(dir, name)
  writeFileSync(abs, content)
  return abs
}

// The TCP port of a listening server. A server without a TCP address fails
// here as an assertion, where reading the port from it was a TypeError.
/** @param {import('node:http').Server} server */
function portOf(server) {
  const address = server.address()
  assert.ok(
    address !== null && typeof address === 'object',
    'the fixture server has a TCP address'
  )
  return address.port
}

// A merged entry the test then converts. A missing entry fails here as an
// assertion, where it reached the converter as undefined.
/**
 * @param {Map<unknown, import('../v8merge.mjs').MergedCoverage>} merged
 * @param {string} key
 */
function coverageOf(merged, key) {
  const entry = merged.get(key)
  assert.ok(entry, `coverage was merged for ${key}`)
  return entry
}

/**
 * @param {Partial<Record<string, { type: string, body: string }>>} routes
 * @param {(base: string) => unknown} fn
 */
async function withFixtureServer(routes, fn) {
  const server = createServer((req, res) => {
    const pathname = new URL(String(req.url), 'http://x').pathname
    const route = routes[pathname]
    if (route === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': route.type })
    res.end(route.body)
  })
  await new Promise((resolve) => {
    server.listen(0, () => {
      resolve(undefined)
    })
  })
  try {
    await fn(`http://localhost:${String(portOf(server))}`)
  } finally {
    server.close()
  }
}

const FX_JS =
  'function f() {\n  return 7\n}\nif (location.search.includes("run")) {\n  f()\n}\n'
/** @param {string} src */
const PAGE = (src) => `<html><body><script src="${src}"></script></body></html>`
const routesFor = (extra = {}) => ({
  '/fx.js': { type: 'text/javascript', body: FX_JS },
  ...extra
})

// Captures each document's coverage separately (the preload's job is capture
// across navigation; these fixtures prove merge and conversion).
/** @param {string[]} pages */
async function capturePerDocument(pages) {
  const browser = await chromium.launch()
  const page = await browser.newPage()
  const all = []
  for (const url of pages) {
    await page.coverage.startJSCoverage({ resetOnNavigation: false })
    await page.goto(url)
    all.push(...(await page.coverage.stopJSCoverage()))
  }
  await browser.close()
  return all
}

// --- Exact-line proofs ------------------------------------------------------
await proof(
  'a JavaScript function that never runs shows uncovered at its exact line, and one that runs shows covered there',
  async () => {
    const prog = tempScript(
      'prog.js',
      'function neverRuns() {\n  return 42\n}\nfunction runs() {\n  return 1\n}\nruns()\n'
    )
    const cov = await nodeCoverageFor(prog)
    const lines = lineHits(cov)
    assert.equal(lines[2], 0, 'line 2 (neverRuns body) must be uncovered')
    assert(lines[5] > 0, 'line 5 (runs body) must be covered')
  }
)

// --- Merge and conversion proofs --------------------------------------------
await proof(
  'a load that never compiled a function cannot credit its body',
  async () => {
    // V8 compiles lazily. A load whose script instance never compiled f has no
    // entry for f; without the correction its body inherits the enclosing
    // range's count and the max-merge keeps that false credit. The merged
    // result must show f's body uncovered at its exact lines.
    const abs = join(here, 'fixture-src.js')
    writeFileSync(abs, FX_JS)
    const withEntry = [
      {
        functionName: '(anonymous)',
        ranges: [{ startOffset: 0, endOffset: FX_JS.length, count: 1 }],
        isBlockCoverage: true
      },
      {
        functionName: 'f',
        ranges: [{ startOffset: 0, endOffset: 31, count: 0 }],
        isBlockCoverage: true
      }
    ]
    const lazyLoad = [
      {
        functionName: '(anonymous)',
        ranges: [{ startOffset: 0, endOffset: FX_JS.length, count: 1 }],
        isBlockCoverage: true
      }
    ]
    const merged = mergeV8Entries([
      { url: '/fx.js', source: FX_JS, functions: withEntry },
      { url: '/fx.js', source: FX_JS, functions: lazyLoad }
    ])
    const cov = await toFileCoverage(coverageOf(merged, '/fx.js'), abs)
    const fc = createFileCoverage(cov)
    /** @type {Record<number, number | undefined>} */
    const lines = fc.getLineCoverage()
    assert.equal(
      lines[2] ?? 0,
      0,
      'the return line inside never-called f must be uncovered'
    )
    assert.equal(lines[4] ?? 0, 1, 'the top-level guard line stays covered')
  }
)

await proof(
  'a never-compiled outer function zeroes its nested functions too',
  async () => {
    // One load compiled outer (and so lists it, never run, count 0); another
    // load never compiled it and lists neither outer nor inner. The union must
    // still show both bodies uncovered: the zero-entry load keeps them honest
    // and the body zeroing removes the lazy load's false credit.
    const SRC =
      'function outer() {\n  function inner() {\n    return 1\n  }\n  return inner\n}\nouter\n'
    const abs = join(here, 'fixture-src.js')
    writeFileSync(abs, SRC)
    const withOuter = [
      {
        functionName: '(anonymous)',
        ranges: [{ startOffset: 0, endOffset: SRC.length, count: 1 }],
        isBlockCoverage: true
      },
      {
        functionName: 'outer',
        ranges: [{ startOffset: 0, endOffset: 73, count: 0 }],
        isBlockCoverage: true
      }
    ]
    const lazyLoad = [
      {
        functionName: '(anonymous)',
        ranges: [{ startOffset: 0, endOffset: SRC.length, count: 1 }],
        isBlockCoverage: true
      }
    ]
    const merged = mergeV8Entries([
      { url: '/n.js', source: SRC, functions: withOuter },
      { url: '/n.js', source: SRC, functions: lazyLoad }
    ])
    const cov = await toFileCoverage(coverageOf(merged, '/n.js'), abs)
    const fc = createFileCoverage(cov)
    /** @type {Record<number, number | undefined>} */
    const lines = fc.getLineCoverage()
    assert.equal(lines[3] ?? 0, 0, 'inner body must be uncovered')
    assert.equal(lines[5] ?? 0, 0, 'outer body statement must be uncovered')
    assert.equal(lines[7] ?? 0, 1, 'the top-level reference line stays covered')
    const outerEntry = Object.entries(cov.fnMap).find(
      ([, fn]) => fn.name === 'outer'
    )
    assert.ok(outerEntry, 'outer must appear in the function map')
    assert.equal(cov.f[outerEntry[0]], 0, 'outer must read as never invoked')
    for (const [k, fn] of Object.entries(cov.fnMap)) {
      if (fn.name === 'inner')
        assert.equal(cov.f[k], 0, 'inner must read as never invoked')
    }
  }
)

await proof(
  'a called outer keeps its coverage while its uncalled inner arrow is zeroed',
  async () => {
    const SRC =
      'function outer() {\n  const inner = () => 1\n  return 2\n}\nouter()\n'
    const abs = join(here, 'fixture-src.js')
    writeFileSync(abs, SRC)
    const load = [
      {
        functionName: '(anonymous)',
        ranges: [{ startOffset: 0, endOffset: SRC.length, count: 1 }],
        isBlockCoverage: true
      },
      {
        functionName: 'outer',
        ranges: [{ startOffset: 0, endOffset: 49, count: 1 }],
        isBlockCoverage: true
      },
      {
        functionName: 'inner',
        ranges: [{ startOffset: 21, endOffset: 39, count: 0 }],
        isBlockCoverage: true
      }
    ]
    const merged = mergeV8Entries([
      { url: '/o.js', source: SRC, functions: load }
    ])
    const cov = await toFileCoverage(coverageOf(merged, '/o.js'), abs)
    const fc = createFileCoverage(cov)
    /** @type {Record<number, number | undefined>} */
    const lines = fc.getLineCoverage()
    assert.equal(lines[3] ?? 0, 1, 'the executed return must stay covered')
    for (const [k, fn] of Object.entries(cov.fnMap)) {
      if (fn.name === 'outer')
        assert.ok(cov.f[k] > 0, 'outer must read as invoked')
      if (fn.name === 'inner')
        assert.equal(cov.f[k], 0, 'inner must read as never invoked')
    }
  }
)

await proof(
  'a function that runs only on a second load shows covered',
  async () => {
    await withFixtureServer(
      routesFor({
        '/p1': { type: 'text/html', body: PAGE('/fx.js') },
        '/p2': { type: 'text/html', body: PAGE('/fx.js') }
      }),
      async (base) => {
        const entries = await capturePerDocument([
          base + '/p1',
          base + '/p2?run=1'
        ])
        const js = entries.filter((e) => new URL(e.url).pathname === '/fx.js')
        assert.equal(js.length, 2, 'both loads captured')
        const abs = tempScript('fx.js', FX_JS)
        const merged = mergeV8Entries(
          js.map((e) => ({
            url: '/fx.js',
            source: e.source,
            functions: e.functions
          }))
        )
        const cov = await toFileCoverage(coverageOf(merged, '/fx.js'), abs)
        assert(
          lineHits(cov)[2] > 0,
          'f body line must be covered after the second load'
        )
      }
    )
  }
)

await proof(
  'two identical files where only one runs leave the other uncovered',
  async () => {
    await withFixtureServer(
      routesFor({
        '/b.js': { type: 'text/javascript', body: FX_JS },
        '/p': { type: 'text/html', body: PAGE('/fx.js?run=1') },
        '/q': { type: 'text/html', body: PAGE('/b.js') }
      }),
      async (base) => {
        const entries = await capturePerDocument([
          base + '/p?run=1',
          base + '/q'
        ])
        const abs = tempScript('fx.js', FX_JS)
        const merged = mergeV8Entries(
          entries
            .filter((e) =>
              ['/fx.js', '/b.js'].includes(new URL(e.url).pathname)
            )
            .map((e) => ({
              url: new URL(e.url).pathname,
              source: e.source,
              functions: e.functions
            }))
        )
        const a = await toFileCoverage(coverageOf(merged, '/fx.js'), abs)
        const b = await toFileCoverage(coverageOf(merged, '/b.js'), abs)
        assert(lineHits(a)[2] > 0, 'fx.js f must be covered')
        assert.equal(lineHits(b)[2], 0, 'b.js f must stay uncovered')
      }
    )
  }
)

await proof('a scope-listed file that never loads shows 0%', async () => {
  const abs = tempScript('never.js', FX_JS)
  const cov = await toFileCoverage(uncovered('file://' + abs, FX_JS), abs)
  const s = summarize([{ path: abs, coverage: cov }])[abs]
  assert.ok(s, 'the file has a summary')
  assert.equal(s.lines.covered, 0)
  assert(s.lines.total > 0, 'total lines must be counted')
  assert.equal(s.functions.covered, 0)
})

await proof(
  'with no reloads the merge gives the same counts as a single load',
  async () => {
    await withFixtureServer(
      routesFor({ '/p': { type: 'text/html', body: PAGE('/fx.js?run=1') } }),
      async (base) => {
        const entries = await capturePerDocument([base + '/p?run=1'])
        const js = entries.filter((e) => new URL(e.url).pathname === '/fx.js')
        const abs = tempScript('fx.js', FX_JS)
        const single = await toFileCoverage(
          {
            url: '/fx.js',
            source: js[0].source,
            coverageList: [js[0].functions]
          },
          abs
        )
        const merged = mergeV8Entries(
          js.map((e) => ({
            url: '/fx.js',
            source: e.source,
            functions: e.functions
          }))
        )
        const viaMerge = await toFileCoverage(coverageOf(merged, '/fx.js'), abs)
        assert.deepEqual(
          summarize([{ path: abs, coverage: viaMerge }]),
          summarize([{ path: abs, coverage: single }])
        )
      }
    )
  }
)

await proof(
  'a take whose source could not be retrieved keeps its coverage, and a real content conflict still fails',
  async () => {
    // Debugger.getScriptSource can fail on a live target. That take carries
    // source undefined: it must still join the file and contribute its runs,
    // never veto the content check and never drop its coverage.
    const abs = tempScript('fixture-src.js', FX_JS)
    const ran = {
      functionName: 'f',
      ranges: [{ startOffset: 0, endOffset: FX_JS.length, count: 1 }],
      isBlockCoverage: true
    }
    for (const order of [
      [
        { url: '/fx.js', source: FX_JS, functions: [] },
        { url: '/fx.js', source: undefined, functions: [ran] }
      ],
      [
        { url: '/fx.js', source: undefined, functions: [ran] },
        { url: '/fx.js', source: FX_JS, functions: [] }
      ]
    ]) {
      const merged = mergeV8Entries(order)
      const entry = coverageOf(merged, '/fx.js')
      assert.equal(entry.source, FX_JS)
      assert.equal(entry.coverageList.length, 2)
      const cov = await toFileCoverage(entry, abs)
      assert.ok(
        Object.values(cov.s).some((hits) => hits > 0),
        "the undefined-source take's execution counts must reach the file coverage"
      )
    }
    assert.throws(
      () =>
        mergeV8Entries([
          { url: '/fx.js', source: FX_JS, functions: [] },
          { url: '/fx.js', source: FX_JS + '// changed', functions: [] }
        ]),
      CoverageConflict
    )
  }
)

await proof(
  'a function that runs only before a navigation shows covered',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fx-nav-'))
    // The child must live under the repo so it resolves playwright.
    const child = join(here, '.child-nav.mjs')
    writeFileSync(
      child,
      `import { createServer } from 'node:http'
import { chromium } from 'playwright'
const server = createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  if (p === '/before.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end('function g() {\\n  return 1\\n}\\ng()\\n'); return }
  if (p === '/p') { res.end('<html><script src="/before.js"></script></html>'); return }
  res.end('<html></html>')
})
await new Promise((resolve) => server.listen(0, resolve))
const base = 'http://localhost:' + server.address().port
const browser = await chromium.launch()
const page = await browser.newPage()
await page.goto(base + '/p')
await page.goto(base + '/next')
await page.close()
await browser.close()
server.close()
console.log('child done')
`
    )
    try {
      await new Promise((resolve, reject) => {
        const proc = spawn(process.execPath, [child], {
          cwd: root,
          env: {
            ...process.env,
            SALUTANT_MEASURE: '1',
            SALUTANT_MEASURE_DIR: dir,
            NODE_OPTIONS: `--import ${join(here, '..', 'browser-preload.mjs')}`
          },
          stdio: ['ignore', 'pipe', 'pipe']
        })
        proc.on('exit', (code) => {
          if (code === 0) {
            resolve(undefined)
          } else {
            reject(new Error(`child exited ${String(code)}`))
          }
        })
        proc.on('error', reject)
      })
    } finally {
      rmSync(child, { force: true })
    }
    const captures = readdirSync(join(dir, 'browser')).filter((f) =>
      f.endsWith('.json')
    )
    assert(captures.length > 0, 'preload produced no captures')
    /** @type {Array<Record<string, unknown>>} */
    const entries = []
    for (const f of captures) {
      /** @type {unknown} */
      const d = JSON.parse(readFileSync(join(dir, 'browser', f), 'utf8'))
      assert(isRecord(d) && Array.isArray(d.entries))
      for (const e of d.entries) {
        assert(isRecord(e))
        entries.push(e)
      }
    }
    const js = entries.filter(
      (e) => typeof e.url === 'string' && e.url.endsWith('/before.js')
    )
    assert(js.length > 0, 'the pre-navigation document must be captured')
    const abs = tempScript('before.js', 'function g() {\n  return 1\n}\ng()\n')
    const merged = mergeV8Entries(
      js.map((e) => ({
        url: '/before.js',
        source: e.source,
        functions: e.functions
      }))
    )
    const cov = await toFileCoverage(coverageOf(merged, '/before.js'), abs)
    assert(lineHits(cov)[2] > 0, 'g body line must be covered')
  }
)

await proof(
  'a mid-run snapshot and the exit write keep every path exactly once',
  async () => {
    // takeCoverage writes a snapshot and resets the counters; the exit write
    // then carries only what ran after. The merge must count each path once.
    const prog = tempScript(
      'prog.js',
      'function beforeSignal() {\n  return 1\n}\nfunction afterSignal() {\n  return 2\n}\nbeforeSignal()\nrequire("node:v8").takeCoverage()\nsetTimeout(() => {\n  afterSignal()\n}, 100)\n'
    )
    const cov = await nodeCoverageFor(prog)
    const lines = lineHits(cov)
    assert.equal(
      lines[2],
      1,
      'beforeSignal body counted exactly once across snapshot and exit'
    )
    assert.equal(
      lines[5],
      1,
      'afterSignal body counted exactly once across snapshot and exit'
    )
  }
)

// --- Run-failing checks, each proven by making it fail ----------------------
await proof(
  'one path loaded with two different contents fails the run and names the path',
  () => {
    assert.throws(
      () =>
        mergeV8Entries([
          { url: '/x.js', source: 'v1', functions: [] },
          { url: '/x.js', source: 'v2', functions: [] }
        ]),
      (e) => e instanceof CoverageConflict && e.message.includes('/x.js')
    )
  }
)

await proof(
  'a served script differing from its checked-in source fails the run',
  () => {
    assert.throws(
      () => {
        checkServedScripts([
          { url: 'https://localhost:1/app.js', source: 'tampered()' }
        ])
      },
      (e) => e instanceof MeasurementFailure && e.message.includes('/app.js')
    )
  }
)

await proof('a cut-off report is rejected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fx-cut-'))
  writeFileSync(join(dir, 'coverage-1-1-0.json'), '{"result": [')
  assert.throws(
    () => validateServerDir(dir, Date.now() - 10000, new Set(['file:///x.js'])),
    (e) => e instanceof MeasurementFailure && e.message.includes('cut-off')
  )
})

await proof('a stale report left by an earlier run is rejected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fx-stale-'))
  const f = join(dir, 'coverage-1-1-0.json')
  writeFileSync(f, '{"result": []}')
  const old = new Date(Date.now() - 3600_000)
  utimesSync(f, old, old)
  assert.throws(
    () => validateServerDir(dir, Date.now(), new Set(['file:///x.js'])),
    (e) => e instanceof MeasurementFailure && e.message.includes('stale')
  )
})

await proof(
  'a page carrying script inside its HTML, including an event-handler attribute, is detected',
  () => {
    assert(
      findInlineScripts('<html><script>alert(1)</script></html>', 'p.html')
        .length > 0,
      'inline script tag'
    )
    assert(
      findInlineScripts('<html><div onclick="x()"></div></html>', 'p.html')
        .length > 0,
      'event-handler attribute'
    )
    assert.equal(
      findInlineScripts('<html><script src="/a.js"></script></html>', 'p.html')
        .length,
      0,
      'clean page passes'
    )
  }
)

await proof('dropping one capture among many fails the run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fx-drop-'))
  writeFileSync(
    join(dir, 'captures.index'),
    'a.json\tpage.close\nb.json\tpage.close\nc.json\tpage.close\n'
  )
  writeFileSync(join(dir, 'a.json'), '{"entries":[]}')
  writeFileSync(join(dir, 'b.json'), '{"entries":[]}')
  assert.throws(
    () => validateBrowserDir(dir),
    (e) => e instanceof MeasurementFailure && e.message.includes('c.json')
  )
})

// --- Page-script mapping proofs, both directions -----------------------------
// Drives the real sign-in page so its address-stage failure branch fires,
// then converts the served script against its padded twin. The caught line
// must show covered and the never-fired code-stage catch must stay uncovered,
// each at its exact line in the checked-in src/assets.js.
/** @type {ReturnType<typeof lineHits> | null} */
let pageScriptLines = null
async function capturedPageScriptLines() {
  if (pageScriptLines) return pageScriptLines
  await withFixtureServer(
    {
      '/': { type: 'text/html', body: PAGE_HTML },
      '/app.js': { type: 'text/javascript', body: PAGE_JS },
      '/style.css': { type: 'text/css', body: '' }
    },
    async (base) => {
      const browser = await chromium.launch()
      const page = await browser.newPage()
      // Abort the challenge request so the address-stage catch branch fires.
      await page.route('**/v1/challenges', (route) => route.abort())
      await page.coverage.startJSCoverage({ resetOnNavigation: false })
      await page.goto(base + '/')
      await page.fill('#address', 'owner@example.test')
      await page.click('#address-form button')
      await page.waitForFunction(() => {
        const message = document.getElementById('message')
        if (message === null)
          throw new TypeError('the message element is missing')
        return message.textContent.includes('Something went wrong')
      })
      const entries = await page.coverage.stopJSCoverage()
      await browser.close()
      const js = entries.filter((e) => new URL(e.url).pathname === '/app.js')
      assert(js.length > 0, 'the page script must be captured')
      assert.equal(
        js[0].source,
        PAGE_JS,
        'the served source is the checked-in string'
      )
      const abs = tempScript('page-script.js', PAGE_JS)
      const merged = mergeV8Entries(
        js.map((e) => ({
          url: '/app.js',
          source: e.source,
          functions: e.functions
        }))
      )
      const cov = shiftCoverageLines(
        await toFileCoverage(coverageOf(merged, '/app.js'), abs),
        pageScriptLineShift()
      )
      pageScriptLines = lineHits(cov)
    }
  )
  // The callback above assigns it, which type narrowing cannot see.
  const captured = /** @type {ReturnType<typeof lineHits> | null} */ (
    pageScriptLines
  )
  assert.ok(captured, 'the page script coverage was captured')
  return captured
}

// The line in src/assets.js carrying the nth (0-based) occurrence of a marker.
/**
 * @param {string} marker
 * @param {number} n
 */
function lineOfOccurrence(marker, n) {
  const fileSource = readFileSync(join(root, 'src', 'assets.js'), 'utf8')
  let at = -1
  for (let i = 0; i <= n; i++) {
    at = fileSource.indexOf(marker, at + 1)
    if (at === -1)
      throw new Error(`marker not found: ${marker} occurrence ${String(n)}`)
  }
  return fileSource.slice(0, at).split('\n').length
}

await proof(
  'a branch that runs in the served page script shows covered at its exact checked-in line',
  async () => {
    const lines = await capturedPageScriptLines()
    const firedCatch = lineOfOccurrence(
      "message.textContent = 'Something went wrong. Please try again.';",
      0
    )
    assert(
      lines[firedCatch] > 0,
      `line ${String(firedCatch)} (the fired catch) must be covered`
    )
  }
)

await proof(
  'an uncovered branch in the served page script stays uncovered at its exact checked-in line',
  async () => {
    const lines = await capturedPageScriptLines()
    const unfiredCatch = lineOfOccurrence(
      "message.textContent = 'Something went wrong. Please try again.';",
      1
    )
    assert.equal(
      lines[unfiredCatch] ?? 0,
      0,
      `line ${String(unfiredCatch)} (the never-fired catch) must stay uncovered`
    )
  }
)

console.log(results.join('\n'))
console.log(
  `${String(results.filter((r) => r.startsWith('ok')).length)}/${String(results.length)} fixture proofs passed`
)
