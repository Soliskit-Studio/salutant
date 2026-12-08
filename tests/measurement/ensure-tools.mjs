// Makes the pinned measurement tools present before lint and type checks.
// The pins live in package.json devDependencies and the lockfile, and CI
// runs npm ci, so anything missing or at a different version here means
// the local install is stale: fail with the reprovision command instead
// of installing past the lockfile. Browsers are not fetched.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
/** @type {{ devDependencies: Record<string, string> }} */
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const tools = ['playwright', 'v8-to-istanbul', 'istanbul-lib-coverage']

/**
 * @param {string} name
 * @returns {string | undefined}
 */
function installedVersion(name) {
  try {
    const text = readFileSync(
      join(root, 'node_modules', name, 'package.json'),
      'utf8'
    )
    /** @type {{ version?: string }} */
    const meta = JSON.parse(text)
    return meta.version
  } catch {
    return undefined
  }
}

const stale = tools.filter(
  (name) => installedVersion(name) !== manifest.devDependencies[name]
)
if (stale.length > 0) {
  console.error(
    `measurement tools missing or stale (${stale.join(', ')}); run: npm ci`
  )
  process.exit(1)
}
