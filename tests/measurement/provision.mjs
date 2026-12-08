// Development-only provisioning for the measurement tools: they are
// devDependencies, so npm ci installs them at the lockfile versions, and
// only the Chromium build is fetched separately. run.mjs fails on a
// version mismatch, so a skipped or partial install never measures with
// the wrong toolchain.
import { spawnSync } from 'node:child_process'

const install = spawnSync('npm', ['ci'], {
  stdio: 'inherit',
  env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' }
})
if (install.status !== 0) process.exit(install.status ?? 1)
const browsers = spawnSync('npx', ['playwright', 'install', 'chromium'], {
  stdio: 'inherit'
})
process.exit(browsers.status ?? 1)
