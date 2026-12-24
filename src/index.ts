import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { authenticate } from './auth'
import { registerChat, upgradeChat } from './chat'
import { ApiError, now, one, run, type AppEnv, type Bindings } from './core'
import { cleanupPhotos, decreaseScores, registerExercises } from './exercises'
import { registerFeeds } from './feeds'
import { registerMatching } from './matching'
import { media } from './media'
import { registerMembers } from './members'
import { deleteExpiredTokens, notifyInactive, registerNotifications } from './notifications'
import { oidc } from './oidc'
import { registerPictureUploads } from './pictures'
import { isPreviewHost, previewRequest } from './preview'
import { recordFailure, repairEndpoint } from './repairs'
import { handleError, registerPolicies } from './responses'
import { site } from './site'
import { registerTimers } from './timers'

export { ChatRoom } from './chat'
export { NotificationDelivery } from './notifications'
export { RepairQueue } from './repairs'

const domains = {
  prod: ['https://undabang.site', 'https://www.undabang.site'],
  dev: ['https://dev.undabang.site'],
}
function acceptsOrigin(env: Bindings, origin: string) {
  if (env.OIDC_ISSUER) return origin === env.OIDC_ISSUER
  return domains[env.STAGE].includes(origin) ||
    (env.STAGE === 'dev' && origin.startsWith('https://') && isPreviewHost(origin.slice(8)))
}
const methods = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'HEAD']
const allowedHeaders = ['authorization', 'accept', 'content-type', 'x-fcm-token', 'cache-control', 'pragma']

export function createApi(guard = authenticate()) {
  const app = new Hono<AppEnv>()
  app.onError((error, c) => {
    const response = handleError(error)
    if (response.status >= 500) {
      c.executionCtx.waitUntil(recordFailure(c.env, c.req.method, c.req.routePath, error))
    }
    return response
  })
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Vary', 'Origin')
    const origin = c.req.header('origin')
    if (origin !== undefined) {
      if (!acceptsOrigin(c.env, origin)) return c.body(null, 403)
      c.header('Access-Control-Allow-Origin', origin)
      c.header('Access-Control-Allow-Credentials', 'true')
    }
    if (c.req.method === 'OPTIONS') {
      const requested = c.req.header('access-control-request-headers')
      if (!origin || !methods.includes(c.req.header('access-control-request-method') ?? '') ||
        requested?.split(',').some(h => !allowedHeaders.includes(h.trim().toLowerCase()))) return c.body(null, 403)
      c.header('Access-Control-Allow-Methods', methods.join(', '))
      c.header('Access-Control-Allow-Headers', allowedHeaders.join(', '))
      c.header('Access-Control-Max-Age', '3600')
      return c.body(null, 204)
    }
    if (!methods.includes(c.req.method)) throw new ApiError('METHOD_NOT_ALLOWED')
    await next()
  })
  app.use('*', bodyLimit({ maxSize: 50 * 1024 * 1024, onError: c => c.body(null, 413) }))
  app.use('/api/*', guard)
  app.use('/auth/*', guard)
  registerPolicies(app)
  registerMembers(app)
  registerMatching(app)
  registerNotifications(app)
  registerTimers(app)
  registerExercises(app)
  registerFeeds(app)
  registerChat(app)
  registerPictureUploads(app)
  return app
}

const api = createApi()

async function dispatch(request: Request, env: Bindings, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url)
  const host = url.hostname
  if (url.pathname.startsWith('/_internal/repairs/')) return repairEndpoint(request, env)
  const dev = env.STAGE === 'dev'
  const direct = env.OIDC_ISSUER ? url.origin === env.OIDC_ISSUER :
    host === 'localhost' || host === '127.0.0.1' || (dev ? isPreviewHost(host) : host === 'undabang-prod.pedogunu.workers.dev')
  if (/%2f|%5c|%00|\/\//i.test(url.pathname)) return new Response(null, { status: 400 })
  if (dev && !direct) return new Response(null, { status: 404 })
  if (env.OIDC_ISSUER && (url.pathname.startsWith('/.well-known/') || url.pathname.startsWith('/oauth2/'))) {
    return oidc(request, env, url)
  }
  if (!dev) {
    const forwarded = previewRequest(request, env, url)
    if (forwarded) return forwarded instanceof Response ? forwarded : fetch(forwarded)
  }
  if (host === 'media.undabang.site' || (direct && url.pathname.startsWith('/media/'))) {
    if (direct) {
      url.pathname = url.pathname.slice('/media'.length)
      request = new Request(url, { method: request.method, headers: request.headers, body: request.body })
    }
    return media(request, env)
  }
  if (host === 'chat.undabang.site' || (direct && url.pathname === '/ws/chat')) {
    if (url.pathname !== '/ws/chat') return new Response(null, { status: 404 })
    const origin = request.headers.get('Origin')
    if (origin && !acceptsOrigin(env, origin)) return new Response(null, { status: 403 })
    return upgradeChat(request, env)
  }
  if (host === 'api.undabang.site' || (direct && /^\/(?:api|open|auth\/v1|docs|_health)(?:\/|$)/.test(url.pathname))) {
    if (url.pathname === '/_health' && request.method === 'GET') {
      const ready = await one(env.DB, 'SELECT 1 FROM policies LIMIT 1')
      return Response.json({ status: ready ? 'UP' : 'DOWN' }, { status: ready ? 200 : 503, headers: { 'Cache-Control': 'no-store' } })
    }
    if (url.pathname.startsWith('/docs/')) return site(request, env, true)
    return api.fetch(request, env, ctx)
  }
  if (!dev && host === 'www.undabang.site' && !url.pathname.startsWith('/legal/')) {
    url.hostname = 'undabang.site'
    return Response.redirect(url.toString(), 308)
  }
  if (direct || domains[env.STAGE].includes('https://' + host)) return site(request, env)
  return new Response(null, { status: 404 })
}

// One trigger per deployment. Use the event's timestamp, not the delivery time.
export async function schedule(env: Bindings, epoch: number) {
  const local = now(epoch)
  const date = local.slice(0, 10)
  const time = local.slice(11, 16)
  const job = time === '03:00' ? 'score' : time === '18:00' ? 'reminder'
    : time === '05:00' && new Date(date).getUTCDay() === 0 ? 'tokens' : null
  if (!job) {
    await cleanupPhotos(env)
    await run(env.DB, 'DELETE FROM chat_tickets WHERE expires_at <= ?', epoch)
    return
  }
  const acquired = await one(env.DB, `INSERT OR IGNORE INTO scheduled_runs(job,run_date) VALUES(?,?) RETURNING job`, job, date)
  if (!acquired) return
  try {
    if (job === 'score') await decreaseScores(env, date)
    if (job === 'reminder') await notifyInactive(env, date)
    if (job === 'tokens') await deleteExpiredTokens(env, date)
  } catch (error) {
    await run(env.DB, 'DELETE FROM scheduled_runs WHERE job=? AND run_date=?', job, date)
    if (env.SLACK_WEBHOOK) {
      await fetch(env.SLACK_WEBHOOK, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: `[운다방 ${env.STAGE}] ${date} ${job} 배치 작업 실패` }),
      })
    }
    throw error
  }
}

export default {
  async fetch(request, env, ctx) {
    try { return await dispatch(request, env, ctx) }
    catch (error) {
      const response = handleError(error instanceof Error ? error : new Error())
      if (response.status >= 500 && !new URL(request.url).pathname.startsWith('/_internal/')) {
        ctx.waitUntil(recordFailure(env, request.method, 'worker', error))
      }
      return response
    }
  },
  async scheduled(controller, env, ctx) {
    try { await schedule(env, controller.scheduledTime) }
    catch (error) {
      ctx.waitUntil(recordFailure(env, 'CRON', 'scheduled', error))
      throw error
    }
  },
} satisfies ExportedHandler<Bindings>
