// The deploy file pins the worker to its custom domain alone, so the
// repository shows that no workers.dev or preview address is on.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const config = readFileSync(
  new URL('../wrangler.jsonc', import.meta.url),
  'utf8'
)
  .split('\n')
  .filter((line) => !line.trim().startsWith('//'))
  .join('\n')

void test('wrangler.jsonc turns off the workers.dev address and preview addresses', () => {
  assert.match(config, /"workers_dev":\s*false/)
  assert.match(config, /"preview_urls":\s*false/)
})
