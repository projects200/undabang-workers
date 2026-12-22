import type { Bindings } from './core'

export async function site(req: Request, env: Bindings, docs = false) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return new Response(null, { status: 405 })
  if (!docs && env.STAGE === 'dev') {
    const ip = req.headers.get('CF-Connecting-IP')
    if (!ip || !env.DEV_WEB_IPS?.split(',').includes(ip)) return new Response('Access Denied', { status: 403 })
  }
  const url = new URL(req.url)
  const path = decodeURIComponent(url.pathname.slice(1))
  if (/\0|\\|\/\/|(^|\/)\./.test(path) || (docs && !path.startsWith('docs/'))) return new Response(null, { status: 404 })
  const key = !path || path.endsWith('/') ? `${path}index.html` : /\.[^/]+$/.test(path) ? path : `${path}.html`
  const prefix = docs ? 'api/' : env.WEB_PREFIX + '/'
  const read = (k: string) => req.method === 'HEAD' ? env.MEDIA.head(prefix + k) : env.MEDIA.get(prefix + k)
  const found = await read(key)
  const object = found ?? (!docs ? await read('404.html') : null)
  if (!object) return new Response('Not found', { status: 404 })
  const headers = new Headers()
  object.writeHttpMetadata(headers)
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('ETag', object.httpEtag)
  headers.set('Cache-Control', found && key.startsWith('_next/static/') ? 'public,max-age=31536000,immutable' : 'no-cache')
  if (found && req.headers.get('If-None-Match') === object.httpEtag) return new Response(null, { status: 304, headers })
  headers.set('Content-Length', String(object.size))
  return new Response('body' in object ? object.body as ReadableStream : null, { status: found ? 200 : 404, headers })
}
