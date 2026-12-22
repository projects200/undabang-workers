import type { Bindings } from './core'

// The installed Android debug build uses these stable endpoints. Zone routes cannot
// point directly to a Preview, so forward only these paths to the fixed develop branch.
const branchHost = 'develop-undabang-prod.pedogunu.workers.dev'
const previewName = /^[a-z0-9][a-z0-9-]*-undabang-prod\.pedogunu\.workers\.dev$/

export function isPreviewHost(host: string) {
  return previewName.test(host)
}

export function previewRequest(request: Request, env: Bindings, url: URL): Request | Response | null {
  const { hostname, pathname } = url
  let path = pathname
  if (hostname === 'api.undabang.site' && pathname.startsWith('/dev/')) {
    path = pathname.slice(4)
    if (!/^\/(?:api\/|auth\/v1\/|open\/|docs\/|_health$)/.test(path)) return new Response(null, { status: 404 })
  } else if (hostname === 'media.undabang.site' && pathname.startsWith('/dev/')) {
    path = '/media' + pathname
  } else if (hostname === 'dev-chat.undabang.site') {
    if (pathname !== '/ws/chat') return new Response(null, { status: 404 })
  } else if (hostname === 'dev.undabang.site') {
    const ip = request.headers.get('cf-connecting-ip')
    if (!ip || !env.DEV_WEB_IPS?.split(',').includes(ip)) return new Response('Access Denied', { status: 403 })
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 })
  } else return null

  const headers = new Headers()
  for (const name of ['accept', 'accept-language', 'content-type', 'origin', 'user-agent', 'if-none-match']) {
    const value = request.headers.get(name)
    if (value) headers.set(name, value)
  }
  if (hostname === 'api.undabang.site') {
    for (const name of ['authorization', 'x-fcm-token', 'access-control-request-method', 'access-control-request-headers']) {
      const value = request.headers.get(name)
      if (value) headers.set(name, value)
    }
  }
  if (hostname === 'dev-chat.undabang.site' && request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
    headers.set('Upgrade', 'websocket')
  }
  const destination = new URL('https://' + branchHost)
  destination.pathname = path
  destination.search = url.search
  return new Request(destination, { method: request.method, headers, body: request.body, redirect: 'manual' })
}
