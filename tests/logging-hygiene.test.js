// R13 logging and R10 clean public repo.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeWorld, honestSignIn, OWNER } from './helpers.js'

void test('logs hold no codes, proofs or addresses; subject lines carry no code', async () => {
  const w = await makeWorld()
  const r = await honestSignIn(w)
  const logText = JSON.stringify(w.logSink)
  assert.ok(!logText.includes(String(r.code)), 'no code in logs')
  assert.ok(!logText.includes(OWNER), 'no address in logs')
  assert.ok(!logText.includes(r.verified.code), 'no redeem code in logs')
  for (const entry of w.logSink) {
    assert.deepEqual(Object.keys(entry).sort(), [
      'event',
      'outcome',
      'source',
      'time'
    ])
  }
  for (const mail of w.mailer.outbox) {
    assert.equal(mail.subject, 'Your sign-in code')
    assert.ok(
      !mail.subject.includes(String(r.code)),
      'the code appears only in the body'
    )
  }
  // The store holds keyed hashes only.
  const dump = JSON.stringify([...w.store.records])
  assert.ok(!dump.includes(String(r.code)) && !dump.includes(OWNER))
})

// R10: scan the working tree for secrets. The scan is also a test so it
// runs in any future CI.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SKIP_DIRS = new Set(['.git', 'node_modules'])
const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /AKIA[0-9A-Z]{16}/, // AWS access key id
  /xox[baprs]-[0-9A-Za-z-]{10,}/, // Slack tokens
  /sk_live_[0-9a-zA-Z]{10,}/, // Stripe live key
  /re_[0-9a-zA-Z_-]{20,}/ // Resend API key shape (letters, digits, underscores, hyphens)
]

/** @param {string} dir @returns {Generator<string, void, unknown>} */
function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) yield* walk(p)
    else yield p
  }
}

/**
 * @param {Map<string, string>} files
 */
function scanPublicFiles(files) {
  const hits = []
  for (const [file, text] of files) {
    for (const pattern of PATTERNS) {
      if (new RegExp(pattern.source).test(text)) {
        hits.push(`${file}: ${String(pattern)}`)
      }
    }
  }
  return hits
}

void test('the working tree holds no secrets', () => {
  const files = new Map(
    [...walk(ROOT)].map((file) => [
      relative(ROOT, file).split(sep).join('/'),
      readFileSync(file, 'utf8')
    ])
  )
  assert.deepEqual(scanPublicFiles(files), [], 'scan must be clean')
})

void test('every secret pattern matches its shape and a clean file passes', () => {
  const samples = [
    '-----BEGIN ' + 'RSA PRIVATE KEY-----',
    'AKIA' + 'A'.repeat(16),
    'xoxb-' + 'a'.repeat(10),
    'sk_live_' + 'a'.repeat(10),
    're_' + 'a'.repeat(8) + '_' + 'b'.repeat(23) + '-c'
  ]
  assert.equal(samples.length, PATTERNS.length)
  for (const sample of samples) {
    assert.ok(
      scanPublicFiles(new Map([['probe.txt', sample]])).length > 0,
      sample
    )
  }
  assert.deepEqual(
    scanPublicFiles(new Map([['probe.txt', 'nothing here']])),
    []
  )
})

void test('a logged event drops entries older than 7 days and keeps newer ones', async () => {
  const w = await makeWorld()
  const day = 24 * 3_600_000
  w.service.log('challenge', 'accepted', 'old')
  w.advance(1 * day)
  w.service.log('challenge', 'accepted', 'recent')
  w.advance(7 * day - 1)
  // The first entry is now 8 days minus 1 ms old, the second is 7 days minus 1 ms old.
  w.service.log('verify', 'rejected', 'new')
  assert.deepEqual(
    w.logSink.map((e) => e.source),
    ['recent', 'new']
  )
  w.advance(2)
  w.service.log('verify', 'rejected', 'later')
  assert.deepEqual(
    w.logSink.map((e) => e.source),
    ['new', 'later']
  )
})

void test('a logged event drops the oldest entries beyond the entry cap', async () => {
  const w = await makeWorld({ config: { logEntryCap: 3 } })
  w.service.log('challenge', 'accepted', 'one')
  w.service.log('challenge', 'accepted', 'two')
  w.service.log('challenge', 'accepted', 'three')
  w.service.log('verify', 'rejected', 'four')
  assert.deepEqual(
    w.logSink.map((e) => e.source),
    ['two', 'three', 'four']
  )
})

void test('the default config sets an entry cap alongside the age trim', async () => {
  const w = await makeWorld()
  assert.equal(w.service.config.logEntryCap, 10_000)
})

void test('a non-positive or non-integer entry cap falls back to the default', async () => {
  for (const bad of [0, -4, 2.5, Number.NaN]) {
    const w = await makeWorld({ config: { logEntryCap: bad } })
    assert.equal(w.service.config.logEntryCap, 10_000)
    w.service.log('challenge', 'accepted', 'still')
    assert.deepEqual(
      w.logSink.map((e) => e.source),
      ['still']
    )
  }
})

void test('an entry exactly 7 days old is kept', async () => {
  const w = await makeWorld()
  w.service.log('challenge', 'accepted', 'edge')
  w.advance(7 * 24 * 3_600_000)
  w.service.log('verify', 'rejected', 'now')
  assert.deepEqual(
    w.logSink.map((e) => e.source),
    ['edge', 'now']
  )
})
