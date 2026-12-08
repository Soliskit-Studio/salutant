// Cleanup part of the Salutant service: record purging and the send
// drain used by tests.
// Part of the Salutant service, moved verbatim out of
// SalutantService in service.js. Behavior is unchanged; the class keeps
// its public API and delegates here.

import { addStoredNumber, storedFields } from './service-helpers.js'

/**
 * @param {import('./service.js').SalutantService} service
 * @param {number} now
 */
export function purgeRecords(service, now) {
  service.store.transact((s) => {
    for (const k of s.keysWithPrefix('challenge:')) {
      if (
        Number(
          addStoredNumber(
            storedFields(s.get(k)).expiresAtMs,
            service.config.challengePurgeMs
          )
        ) <= now
      )
        s.delete(k)
    }
    for (const k of s.keysWithPrefix('counter:')) {
      if (Number(storedFields(s.get(k)).expiresAtMs) <= now) s.delete(k)
    }
    for (const k of s.keysWithPrefix('reservation:')) {
      if (
        Number(
          addStoredNumber(
            storedFields(s.get(k)).createdAtMs,
            service.config.addressStateTtlMs
          )
        ) <= now
      )
        s.delete(k)
    }
    for (const k of s.keysWithPrefix('redeem:')) {
      if (
        Number(
          addStoredNumber(
            storedFields(s.get(k)).expiresAtMs,
            service.config.challengePurgeMs
          )
        ) <= now
      )
        s.delete(k)
    }
    // An idempotency row lives no longer than the challenge it answers:
    // the challenge purge age, not the 24 hour address-state age.
    for (const k of s.keysWithPrefix('idem:')) {
      if (
        Number(
          addStoredNumber(
            storedFields(s.get(k)).createdAtMs,
            service.config.challengePurgeMs
          )
        ) <= now
      )
        s.delete(k)
    }
  })
}

/**
 * @param {import('./service.js').SalutantService} service
 */
export async function drainSends(service) {
  const pending = service.pendingSends
  service.pendingSends = []
  await Promise.allSettled(pending)
}
