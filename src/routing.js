// Routing part of the Salutant service: endpoint dispatch.
// Part of the Salutant service, moved verbatim out of
// SalutantService in service.js. Behavior is unchanged; the class keeps
// its public API and delegates here.

import { respond } from './headers.js'
import { configuredAppOrigin, configuredApps } from './service-helpers.js'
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

// A sign-in start is accepted only as JSON from the service's own page or a
// registered app: another website cannot make a visitor's browser start one
// (R16). A request with no Origin header is not a browser cross-site post,
// since browsers always send one, so it is accepted.
/**
 * @param {import('./service.js').SalutantService} service
 * @param {Request} request
 */
function challengeRequestAllowed(service, request) {
  const type = (request.headers.get('content-type') ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase()
  if (type !== 'application/json') return false
  const origin = request.headers.get('origin')
  if (origin === null) return true
  return (
    origin === service.serviceOrigin ||
    configuredApps(service.apps).some(
      (app) => configuredAppOrigin(app) === origin
    )
  )
}

/**
 * @param {import('./service.js').SalutantService} service
 * @param {Request} request
 */
export async function route(service, request) {
  const url = new URL(request.url)
  if (request.method === 'POST' && url.pathname === '/v1/challenges') {
    if (!challengeRequestAllowed(service, request)) {
      service.log('challenge', 'rejected_origin', 'none')
      return respond(400, { error: 'bad_request' })
    }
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
