// Routing part of the Salutant service: endpoint dispatch.
// Part of the Salutant service, moved verbatim out of
// SalutantService in service.js. Behavior is unchanged; the class keeps
// its public API and delegates here.

import { respond } from './headers.js'
import { createChallenge } from './challenges.js'
import {
  epochEndpoint,
  redeem,
  verify as verifyChallenge
} from './verification.js'

/**
 * A path segment with a malformed percent escape cannot be decoded. It is kept
 * as written, so it is an unknown challenge id like any other.
 * @param {string} segment
 */
function challengeIdOf(segment) {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/**
 * @param {import('./service.js').SalutantService} service
 * @param {Request} request
 */
export async function route(service, request) {
  const url = new URL(request.url)
  if (request.method === 'POST' && url.pathname === '/v1/challenges') {
    return createChallenge(service, request)
  }
  const verify = url.pathname.match(/^\/v1\/challenges\/([^/]+)\/verify$/)
  if (request.method === 'POST' && verify) {
    return verifyChallenge(service, request, challengeIdOf(verify[1]))
  }
  if (request.method === 'POST' && url.pathname === '/v1/redeem') {
    return redeem(service, request)
  }
  if (request.method === 'GET' && url.pathname === '/v1/epoch') {
    return epochEndpoint(service)
  }
  return respond(404, { error: 'not_found' })
}
