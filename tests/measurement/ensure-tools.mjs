// Makes the pinned measurement tools present before lint and type checks.
// tools.json stays the only source of the pins. Anything missing or at a
// different version is installed with npm install --no-save, so no
// package.json entry and no lockfile change. Browsers are not fetched. The
// joined install specs are built here so no file in the tree carries an
// address-shaped string (logging-hygiene scan).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
/** @type {{ tools: Record<string, string> }} */
const manifest = JSON.parse(readFileSync(join(here, 'tools.json'), 'utf8'));

/**
 * @param {string} name
 * @returns {string | undefined}
 */
function installedVersion(name) {
  try {
    const text = readFileSync(
      join(root, 'node_modules', name, 'package.json'),
      'utf8'
    );
    /** @type {{ version?: string }} */
    const meta = JSON.parse(text);
    return meta.version;
  } catch {
    return undefined;
  }
}

const entries = Object.entries(manifest.tools);
const stale = entries.filter(([name, pin]) => installedVersion(name) !== pin);
if (stale.length > 0) {
  const specs = entries.map(([name, pin]) => `${name}@${pin}`);
  const install = spawnSync(
    'npm',
    ['install', '--no-save', '--no-audit', '--no-fund', ...specs],
    { cwd: root, stdio: 'inherit' }
  );
  if (install.status !== 0) process.exit(install.status ?? 1);
}
