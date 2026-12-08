// R11 CPU sample harness (local only). Measures the local CPU of one
// full sign-in: challenge, mail mock, verify, redeem and session issue. Run: node scripts/bench.js
// Local numbers say nothing about Workers CPU limits (cloud phase).
import { makeWorld, BrowserSession, honestSignIn } from '../tests/helpers.js'

const RUNS = 20
const samples = []
for (let i = 0; i < RUNS; i++) {
  const w = await makeWorld()
  const cpu0 = process.cpuUsage()
  const r = await honestSignIn(w, { browser: new BrowserSession(w) })
  const cpu = process.cpuUsage(cpu0)
  if (!r.complete || r.complete.status !== 200)
    throw new Error('sign-in failed during bench')
  samples.push((cpu.user + cpu.system) / 1000)
}
// Epoch endpoint sample
const w = await makeWorld()
const cpu0 = process.cpuUsage()
await w.service.fetch(new Request('https://salutant.example.test/v1/epoch'))
const epochSample = process.cpuUsage(cpu0)
samples.sort((a, b) => a - b)
const median = samples[Math.floor(samples.length / 2)]
console.log(
  JSON.stringify(
    {
      runs: RUNS,
      signInCpuMs: {
        min: samples[0].toFixed(2),
        median: median.toFixed(2),
        max: samples[samples.length - 1].toFixed(2)
      },
      epochCpuMs: ((epochSample.user + epochSample.system) / 1000).toFixed(2)
    },
    null,
    1
  )
)
