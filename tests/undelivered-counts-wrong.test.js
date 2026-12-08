// R3 and R5: a listed challenge whose code was never delivered counts wrong
// codes like an unlisted one, so both die at the third try and a resend
// afterwards gets the same answer for both.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  makeWorld,
  BrowserSession,
  OWNER,
  STRANGER,
  readCreated
} from './helpers.js'

/** @param {string} address @param {'failed' | 'accepted'} sendOutcome */
async function wrongCodesThenResend(address, sendOutcome) {
  const w = await makeWorld({ mailerBehavior: () => sendOutcome })
  const browser = new BrowserSession(w)
  const start = await w.app.startSignIn()
  const created = await readCreated(
    await browser.postChallenge({ address, stateId: start.stateId })
  )
  await w.service.drain()
  const answers = []
  for (let guess = 0; guess < 3; guess += 1) {
    const res = await browser.verify({
      challengeId: created.challengeId,
      code: '000000',
      address
    })
    answers.push([res.status, await res.json()])
  }
  const resend = await browser.resend({
    challengeId: created.challengeId,
    address
  })
  return { answers, resendStatus: resend.status }
}

void test('an undelivered listed challenge dies at three wrong codes and answers a resend like an unlisted one', async () => {
  const listed = await wrongCodesThenResend(OWNER, 'failed')
  const unlisted = await wrongCodesThenResend(STRANGER, 'failed')
  assert.deepEqual(listed, unlisted)
  assert.equal(listed.resendStatus, 200)
})
