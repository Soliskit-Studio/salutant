// Worker-style entry: request routing and the page routes. Every
// response, including errors and 404s, goes through respond() so the
// full header set is always present (R9).

import { respond } from './headers.js'
import { configuredApps, configuredAppOrigin } from './service.js'
import { PAGE_HTML, PAGE_JS, PAGE_CSS } from './assets.js'

/**
 * What the worker uses of the service: the registered apps and fetch.
 * @typedef {{ apps: unknown,
 *   fetch: (request: Request) => Promise<Response> }} WorkerService
 */

/** @param {WorkerService} service */
export function createWorker(service) {
  return {
    /** @param {Request} request */
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method === 'GET' && url.pathname === '/') {
        return codeEntryPage(service, url)
      }
      if (request.method === 'GET' && url.pathname === '/app.js') {
        return staticAsset(PAGE_JS, 'text/javascript; charset=utf-8')
      }
      if (request.method === 'GET' && url.pathname === '/style.css') {
        return staticAsset(PAGE_CSS, 'text/css; charset=utf-8')
      }
      return service.fetch(request)
    }
  }
}

/**
 * @param {string} text
 * @param {string} contentType
 */
function staticAsset(text, contentType) {
  const r = respond(200, text)
  r.headers.set('content-type', contentType)
  return r
}

// The page is only served for a registered app origin (exact match, no
// wildcards and no sibling origins). The CSP connect-src is the service
// itself only: the page script never calls the app. It carries the person
// to the app's callback with a top-level navigation.
/**
 * @param {WorkerService} service
 * @param {URL} url
 */
function codeEntryPage(service, url) {
  const appOrigin = url.searchParams.get('app') ?? ''
  const known = configuredApps(service.apps).some(
    (app) => configuredAppOrigin(app) === appOrigin
  )
  const r = respond(known ? 200 : 400, PAGE_HTML)
  r.headers.set('content-type', 'text/html; charset=utf-8')
  return r
}
