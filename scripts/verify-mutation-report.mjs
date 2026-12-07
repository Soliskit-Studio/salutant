// Verify one mutation shard's report (a single file or a comma-separated
// group) against the mutants the pinned instrumenter generates, and print
// the shard's evidence table.
//
// Two checks run here:
// 1. Actual vs expected: every mutant the instrumenter generates for this
//    shard's range appears exactly once in the report produced by this job,
//    every reported mutant was generated, and no identity repeats inside the
//    report. A missing report, a missing or unexpected mutant, or a duplicate
//    fails the job.
// 2. Planned coverage (ranged shards only): the multiset union of all planned
//    ranges' generated mutants equals the whole file's generated mutants, so a
//    mutant spanning a range boundary - which Stryker assigns to neither range
//    - fails the job instead of being silently lost. Generation only; no extra
//    mutation runs.
//
// The shard also fails when no mutant has status Killed (a failing test killed
// it); Timeout, Survived, NoCoverage, CompileError, RuntimeError and Ignored do
// not count. Status counts and survivor identities go to the job summary and
// log. Unknown report shapes or statuses fail closed; nothing is normalized
// away.
//
// Usage: INSTRUMENTER_PREFIX=<path with node_modules> node scripts/verify-mutation-report.mjs <file> <report.json> [own-range [all planned ranges...]]
import { createRequire } from 'node:module'
import { existsSync, readFileSync, appendFileSync } from 'node:fs'

/**
 * @param {string} msg
 * @returns {never}
 */
const fail = (msg) => {
  console.error(`verify-mutation-report: FAIL: ${msg}`)
  process.exit(1)
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * @typedef {{ line: number, column: number }} Point
 * @typedef {{ start: Point, end: Point }} Location
 */

/**
 * @param {unknown} p
 * @returns {p is Point}
 */
const isPoint = (p) =>
  isRecord(p) && typeof p.line === 'number' && typeof p.column === 'number'

/**
 * Reads location.start and location.end when both are points.
 * @param {unknown} value
 * @returns {Location | undefined}
 */
const readLocation = (value) => {
  if (!isRecord(value)) return undefined
  const { start, end } = value
  return isPoint(start) && isPoint(end) ? { start, end } : undefined
}

/**
 * @param {string} mutatorName
 * @param {string} replacement
 * @param {Point} start
 * @param {Point} end
 * @returns {string}
 */
const keyOf = (mutatorName, replacement, start, end) =>
  `${mutatorName}|${replacement}|${start.line.toString()}:${start.column.toString()}-${end.line.toString()}:${end.column.toString()}`

const args = process.argv.slice(2)
const fileArg = args.at(0)
const reportPath = args.at(1)
const ownRange = args.at(2)
const plannedRanges = args.slice(3)
if (!fileArg || !reportPath) {
  fail(
    'usage: verify-mutation-report.mjs <file>[,<file>...] <report.json> [own-range [all planned ranges...]]'
  )
}
// A grouped shard lists its files comma-separated. Line ranges only make
// sense for one file, so a grouped shard never carries them.
const files = fileArg.split(',')
if (files.length > 1 && (ownRange !== undefined || plannedRanges.length > 0)) {
  fail('line ranges apply to single-file shards only')
}
for (const r of [ownRange, ...plannedRanges].filter(Boolean)) {
  if (!/^\d+-\d+$/.test(String(r))) fail(`bad range "${String(r)}"`)
}
if (!existsSync(reportPath)) {
  fail(
    `missing report ${reportPath} (a cancelled or interrupted run produces none)`
  )
}

// The report this job produced.
/** @type {unknown} */
let report
try {
  report = JSON.parse(readFileSync(reportPath, 'utf8'))
} catch (error) {
  fail(
    `report is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
  )
}
if (!isRecord(report)) {
  fail('report schema unsupported: top level is not an object')
}
if (!isRecord(report.files)) {
  fail('report schema unsupported: missing files object')
}
const reportFiles = report.files
// Expected mutants from the pinned instrumenter. Raw instrumenter locations
// are 0-based; the report is 1-based, so expected identities shift +1/+1.
const prefix = process.env.INSTRUMENTER_PREFIX
if (!prefix) fail('INSTRUMENTER_PREFIX is not set')
// The instrumenter packages are installed by CI at run time, so they are
// loaded as unknown values and checked before use.
const load = createRequire(`${prefix}/node_modules/x.js`)

/**
 * Reads a function member from a loaded package.
 * @param {unknown} owner
 * @param {string} name
 * @returns {Function}
 */
const functionMember = (owner, name) => {
  const member = isRecord(owner) ? owner[name] : undefined
  if (typeof member !== 'function') {
    return fail(`${name} is not exported by the pinned package`)
  }
  return member
}

/**
 * Calls a method on a value from a loaded package.
 * @param {unknown} owner
 * @param {string} name
 * @param {unknown[]} callArgs
 * @returns {unknown}
 */
const callMethod = (owner, name, callArgs) => {
  /** @type {unknown} */
  const result = Reflect.apply(functionMember(owner, name), owner, callArgs)
  return result
}

/** @type {unknown} */
const instrumenterPackage = load('@stryker-mutator/instrumenter')
/** @type {unknown} */
const injectorPackage = load('typed-inject')
const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  trace: () => undefined,
  fatal: () => undefined,
  isTraceEnabled: () => false,
  isDebugEnabled: () => false
}
/** @type {unknown} */
const injector = Reflect.apply(
  functionMember(injectorPackage, 'createInjector'),
  undefined,
  []
)
/** @type {unknown} */
const instrumenter = Reflect.apply(
  functionMember(instrumenterPackage, 'createInstrumenter'),
  undefined,
  [callMethod(injector, 'provideValue', ['logger', logger])]
)
/**
 * Verifies one mutated file's report entries against the pinned
 * instrumenter and prints its evidence table.
 * @param {string} file
 */
const verifyOne = async (file) => {
  const entry = reportFiles[file]
  if (!isRecord(entry)) fail(`report contains no entry for ${file}`)
  if (!Array.isArray(entry.mutants)) {
    fail(`report schema unsupported: files["${file}"].mutants is not an array`)
  }

  const TERMINAL = new Set([
    'Killed',
    'Survived',
    'NoCoverage',
    'Timeout',
    'CompileError',
    'RuntimeError',
    'Ignored'
  ])

  /** @type {Map<string, number>} */
  const reported = new Map() // key -> count
  /** @type {Map<string, string>} */
  const statusOf = new Map() // key -> status
  /** @type {Map<string, number>} */
  const statusCounts = new Map()
  /** @type {string[]} */
  const survivors = []
  /** @type {unknown[]} */
  const reportedMutants = entry.mutants
  for (const m of reportedMutants) {
    const location = isRecord(m) ? readLocation(m.location) : undefined
    if (
      !isRecord(m) ||
      typeof m.mutatorName !== 'string' ||
      typeof m.replacement !== 'string' ||
      !location ||
      typeof m.status !== 'string'
    ) {
      fail(
        `report schema unsupported: a mutant lacks mutatorName, replacement, location or status`
      )
    }
    if (!TERMINAL.has(m.status)) fail(`unsupported mutant status "${m.status}"`)
    const key = keyOf(
      m.mutatorName,
      m.replacement,
      location.start,
      location.end
    )
    if (reported.has(key)) fail(`duplicate mutant inside the report: ${key}`)
    reported.set(key, 1)
    statusOf.set(key, m.status)
    statusCounts.set(m.status, (statusCounts.get(m.status) ?? 0) + 1)
    if (m.status === 'Survived') survivors.push(key)
  }

  const content = readFileSync(file, 'utf8')
  const lineCount =
    content.split('\n').length - (content.endsWith('\n') ? 1 : 0)
  /** @type {unknown} */
  const result = await callMethod(instrumenter, 'instrument', [
    [{ name: file, mutate: true, content }],
    {
      mutate: [file],
      reporters: [],
      testRunner: 'command',
      plugins: [],
      allowEmpty: true,
      ignorers: [],
      excludedMutations: [],
      mutator: { name: 'DEFAULT', plugins: null, excludedMutations: [] }
    }
  ])
  if (!isRecord(result) || !Array.isArray(result.mutants)) {
    fail('instrumenter returned an unsupported result shape')
  }
  /** @type {unknown[]} */
  const generatedMutants = result.mutants
  /**
   * @param {Point} p
   * @returns {Point}
   */
  const oneBased = (p) => ({ line: p.line + 1, column: p.column + 1 })
  const all = generatedMutants.map((m) => {
    const location = isRecord(m) ? readLocation(m.location) : undefined
    if (
      !isRecord(m) ||
      typeof m.mutatorName !== 'string' ||
      typeof m.replacement !== 'string' ||
      !location
    ) {
      fail(
        'instrumenter mutant schema unsupported: missing mutatorName, replacement or location'
      )
    }
    const start = oneBased(location.start)
    const end = oneBased(location.end)
    return { key: keyOf(m.mutatorName, m.replacement, start, end), start, end }
  })

  // Stryker assigns a mutant to a line range only when its whole node is inside
  // (instrumenter shouldMutate), so the range's expected set is a line filter.
  /**
   * @param {{ start: Point, end: Point }} m
   * @param {string} range
   * @returns {boolean}
   */
  const inRange = (m, range) => {
    const [a, b] = range.split('-').map(Number)
    const end = Math.min(b, lineCount)
    return m.start.line >= a && m.end.line <= end
  }

  // Planned coverage for ranged shards: union of planned ranges == whole file.
  if (plannedRanges.length > 0) {
    /** @type {Map<string, number>} */
    const planned = new Map()
    for (const r of plannedRanges) {
      for (const m of all) {
        if (inRange(m, r)) planned.set(m.key, (planned.get(m.key) ?? 0) + 1)
      }
    }
    const missing = all.filter((m) => !planned.has(m.key))
    const doubled = [...planned.entries()].filter(([, n]) => n > 1)
    if (missing.length > 0) {
      fail(
        `planned ranges lose ${missing.length.toString()} mutant(s) (spanning a boundary?): ${missing
          .slice(0, 5)
          .map((m) => m.key)
          .join(' ; ')}`
      )
    }
    const firstDoubled = doubled.at(0)
    if (firstDoubled) {
      fail(
        `planned ranges generate ${doubled.length.toString()} mutant(s) more than once: ${firstDoubled[0]}`
      )
    }
  }

  // Actual vs expected for this shard's own range (or the whole file).
  const expected = ownRange ? all.filter((m) => inRange(m, ownRange)) : all
  /** @type {Map<string, number>} */
  const expectedKeys = new Map()
  for (const m of expected)
    expectedKeys.set(m.key, (expectedKeys.get(m.key) ?? 0) + 1)
  const notReported = [...expectedKeys.keys()].filter((k) => !reported.has(k))
  const notExpected = [...reported.keys()].filter((k) => !expectedKeys.has(k))
  if (notReported.length > 0) {
    fail(
      `report is missing ${notReported.length.toString()} expected mutant(s): ${notReported.slice(0, 5).join(' ; ')}`
    )
  }
  if (notExpected.length > 0) {
    fail(
      `report contains ${notExpected.length.toString()} unexpected mutant(s): ${notExpected.slice(0, 5).join(' ; ')}`
    )
  }

  // Detection floor: at least one mutant killed by a failing test.
  const killed = statusCounts.get('Killed') ?? 0
  if (killed === 0) {
    fail(
      'no mutant has status Killed; Timeouts, survivors and errors do not count'
    )
  }

  // Score floor: the file's mutation score must stay at or above its
  // minimum in scripts/mutation-minimums.json. Killed and Timeout count as
  // caught; compile and runtime errors are left out, as Stryker does. A file
  // with no entry fails, so a new file cannot join the matrix without one.
  // Raise a minimum when tests improve; lowering one is not allowed.
  /** @type {unknown} */
  const minimums = JSON.parse(
    readFileSync(new URL('./mutation-minimums.json', import.meta.url), 'utf8')
  )
  if (!isRecord(minimums))
    fail('scripts/mutation-minimums.json is not an object')
  const floor = minimums[file]
  if (typeof floor !== 'number') {
    fail(`no minimum score for ${file} in scripts/mutation-minimums.json`)
  }
  const caught = killed + (statusCounts.get('Timeout') ?? 0)
  const scored =
    caught +
    (statusCounts.get('Survived') ?? 0) +
    (statusCounts.get('NoCoverage') ?? 0)
  const score = scored === 0 ? 0 : (100 * caught) / scored
  if (score < floor) {
    fail(
      `${file} mutation score ${score.toFixed(2)} is below its minimum ${floor.toString()}`
    )
  }

  // Evidence table: summary (when running in Actions) and log.
  const lines = [
    `### ${file}${ownRange ? ' ' + ownRange : ''}`,
    '',
    '| Status | Count |',
    '| --- | ---: |',
    ...[...statusCounts.entries()]
      .sort()
      .map(([s, n]) => `| ${s} | ${n.toString()} |`),
    '',
    `Score ${score.toFixed(2)} against a minimum of ${floor.toString()}.`,
    '',
    `${all.length.toString()} mutants generated for the whole file; ${expected.length.toString()} expected in this shard; ${reported.size.toString()} reported; all matched.`
  ]
  if (survivors.length > 0) {
    lines.push('', 'Survivors:')
    for (const s of survivors) lines.push(`- ${s}`)
  }
  const table = lines.join('\n')
  console.log(table)
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n\n`)
  }
}

for (const f of files) await verifyOne(f)
console.log('verify-mutation-report: OK')
