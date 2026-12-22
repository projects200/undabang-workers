import { z } from 'zod'
import type { Bindings } from './core'

const day = 86_400_000
const retention = 7 * day
const leaseMs = 20 * 60_000
const dailyLimit = 3
const attempts = 3
const capacity = 100
const encoder = new TextEncoder()
const hex = /^[0-9a-f]{64}$/
const versionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

function allowlist(values: string): Record<string, true> {
  const allowed = Object.create(null)
  for (const value of values.split(/\s+/)) allowed[value] = true
  return allowed
}

const methods = allowlist('GET POST PATCH PUT DELETE HEAD OPTIONS WS CRON INTERNAL')
// Only route templates and source files from this Worker, never URL segments or arbitrary stack paths.
const routes = allowlist(`site media chat scheduled worker notification
/auth/v1/sign-up /auth/v1/registration-status /open/v1/nicknames/check /open/v1/policy-groups/:groupName/policies
/api/v1/chat-rooms /api/v1/chat-rooms/:chatroomId /api/v1/chat-rooms/:chatroomId/ticket
/api/v1/chat-rooms/:chatroomId/messages /api/v1/chat-rooms/:chatroomId/messages/new
/api/v1/exercises /api/v1/exercises/count /api/v1/exercises/:exerciseId /api/v1/exercises/:exerciseId/pictures
/api/v1/scores/expected-points-info /api/v1/exercise-locations /api/v1/exercise-locations/:locationId
/api/v1/exercise-types /api/v1/preferred-exercises /api/v1/pictures /api/v1/mypage/feeds
/api/v1/feeds /api/v1/feeds/:feedId /api/v1/feeds/:feedId/pictures /api/v1/feeds/:feedId/pictures/:pictureId
/api/v1/feeds/:feedId/comments /api/v1/feeds/:feedId/like /api/v1/comments/:commentId /api/v1/comments/:commentId/like
/api/v1/members /api/v1/members/blocks /api/v1/members/score /api/v1/members/:memberId/block
/api/v1/members/:memberId/profile /api/v1/members/:memberId/calendars /api/v1/members/:memberId/open-chat
/api/v1/open-chats /api/v1/open-chats/:openChatId /api/v1/login /api/v1/logout /api/v1/notification-settings/device
/api/v1/profile /api/v1/profile-pictures /api/v1/profile-pictures/:pictureId /api/v1/profile-pictures/:pictureId/represent
/api/v1/simple-timers /api/v1/simple-timers/:simpleTimerId /api/v1/custom-timers /api/v1/custom-timers/:customTimerId`)
const modules = allowlist(`auth chat chat-socket core errors exercises exercises-photos exercises-score exercises-sync
feeds feeds-pictures index matching media members members-calendar members-pictures members-preferences members-validation
notifications notifications-delivery pictures responses site timers`)

function sourceFrames(error: Error) {
  const frames: { path: string; line: number; column: number }[] = []
  const stack = error.stack
  if (!stack || /[\r\n]/.test(error.name)) return frames
  // V8 includes the whole exception message, which can itself contain plausible-looking stack lines.
  const message = error.message
  const start = stack.indexOf('\n')
  if (start < 0) return frames
  let offset = start + 1
  if (message.includes('\n')) {
    const at = stack.indexOf(message)
    if (at < 0 || at > start) return frames
    offset = at + message.length + 1
  }
  for (const text of stack.slice(offset, offset + 8192).split('\n', 32)) {
    const match = /^\s*at (?:async )?(?:[^()\r\n]+ \()?((?:src\/([a-z-]+)\.ts|index\.js)):([1-9]\d{0,6}):([1-9]\d{0,6})\)?\r?$/.exec(text)
    if (!match || (match[2] && !modules[match[2]])) continue
    frames.push({ path: match[1], line: Number(match[3]), column: Number(match[4]) })
    if (frames.length === 8) break
  }
  return frames
}

function category(error: Error) {
  if (/^D1[_: ]/.test(error.message)) return 'D1'
  if (/^SQL(?:ITE)?[_: ]/.test(error.message)) return 'SQL'
  if (/^R2[_: ]/.test(error.message)) return 'R2'
  if (error instanceof TypeError) return 'TypeError'
  if (error instanceof RangeError) return 'RangeError'
  if (error instanceof ReferenceError) return 'ReferenceError'
  if (error instanceof SyntaxError) return 'SyntaxError'
  return 'Error'
}

const internal = 'https://repairs.internal/'
function send(env: Bindings, action: 'ingest' | 'claim' | 'result' | 'status', data?: object) {
  return env.REPAIRS.getByName(env.STAGE).fetch(internal + action, data && { method: 'POST', body: JSON.stringify(data) })
}

export async function recordFailure(env: Bindings, method: string, route: string, error: unknown): Promise<void> {
  const version = env.CF_VERSION_METADATA?.id
  if (!(error instanceof Error) || !versionId.test(version) || (env.STAGE !== 'prod' && env.STAGE !== 'dev')) return
  const frames = sourceFrames(error)
  if (!frames.length) return
  const signature = JSON.stringify({ version, stage: env.STAGE, method: methods[method] ? method : 'INTERNAL',
    route: routes[route] ? route : 'worker', kind: category(error), frames })
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(signature))
  let id = ''
  for (const byte of new Uint8Array(digest)) id += byte.toString(16).padStart(2, '0')
  const response = await send(env, 'ingest', { id, signature })
  if (!response.ok) throw new Error('Repair queue intake rejected')
}

const uuid = z.uuidv4().toLowerCase()
const claim = z.strictObject({ nonce: uuid })
const result = z.strictObject({
  id: z.string().regex(hex), lease: uuid, outcome: z.enum(['verified', 'no-fix', 'failed']), digest: z.string().regex(hex).optional(),
}).refine(data => (data.outcome === 'verified') === (data.digest !== undefined))
const empty = (status: number) => new Response(null, { status })

async function readBody(req: Request) {
  if (!req.body || req.headers.has('Content-Encoding') ||
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers.get('Content-Type') ?? '')) return empty(415)
  const size = req.headers.get('Content-Length')
  if (size !== null && (!/^\d+$/.test(size) || Number(size) > 512)) return empty(413)
  const reader = req.body.getReader()
  const bytes = new Uint8Array(512)
  let used = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (used + value.byteLength > bytes.length) {
        await reader.cancel()
        return empty(413)
      }
      bytes.set(value, used)
      used += value.byteLength
    }
    if (size !== null && Number(size) !== used) return empty(400)
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used))) as unknown
  } catch {
    return empty(400)
  }
}

export async function repairEndpoint(req: Request, env: Bindings): Promise<Response> {
  const root = `https://undabang-${env.STAGE}.pedogunu.workers.dev/_internal/repairs/`
  if ((env.STAGE !== 'dev' && env.STAGE !== 'prod') || !req.url.startsWith(root)) return empty(404)
  const path = req.url.slice(root.length)
  const snapshot = path.startsWith('release/') ? path.slice('release/'.length) : ''
  const action = path === 'claim' || path === 'result' || path === 'status' ? path
    : versionId.test(snapshot) ? 'release' : null
  if (!action) return empty(404)
  const auth = req.headers.get('Authorization') ?? ''
  if (!hex.test(env.REPAIR_TOKEN) || !/^Bearer [0-9a-f]{64}$/.test(auth) ||
    !crypto.subtle.timingSafeEqual(encoder.encode(env.REPAIR_TOKEN), encoder.encode(auth.slice(7)))) return empty(401)
  if (action === 'release') {
    if (req.method !== 'GET') return empty(405)
    const file = await env.MEDIA.get(`repair/releases/${snapshot}.tar.gz`)
    if (!file) return empty(404)
    return new Response(file.body, { headers: {
      'Cache-Control': 'private, no-store', 'Content-Type': 'application/gzip', 'Content-Length': String(file.size),
    } })
  }
  if (req.method !== (action === 'status' ? 'GET' : 'POST')) return empty(405)
  if (action === 'status') {
    if (req.body || (req.headers.get('Content-Length') ?? '0') !== '0') return empty(400)
    return send(env, action)
  }
  const body = await readBody(req)
  if (body instanceof Response) return body
  const parsed = (action === 'claim' ? claim : result).safeParse(body)
  if (!parsed.success) return empty(400)
  return send(env, action, parsed.data)
}

type Job = { id: string; signature: string; lease: string; deadline: number; count: number }
const json = (value: object) => Response.json(value, { headers: { 'Cache-Control': 'no-store' } })

// One object per stage. Its only caller is the binding above; no public route forwards ingest or request headers.
export class RepairQueue implements DurableObject {
  private readonly sql: SqlStorage

  constructor(private readonly state: DurableObjectState) {
    this.sql = state.storage.sql
    this.sql.exec(`CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, signature TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
      count INTEGER NOT NULL DEFAULT 1, attempts INTEGER NOT NULL DEFAULT 0, lease TEXT,
      deadline INTEGER NOT NULL DEFAULT 0, outcome TEXT, digest TEXT)`)
    // Keep old nonces and charges independently of lease replacement, expiry and terminal results.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS claims (
      nonce TEXT PRIMARY KEY, lease TEXT UNIQUE NOT NULL, issued INTEGER NOT NULL, count INTEGER NOT NULL)`)
  }

  private purge(now: number) {
    this.sql.exec('DELETE FROM jobs WHERE expires <= ?', now)
    this.sql.exec('DELETE FROM claims WHERE issued <= ?', now - retention)
  }

  async alarm() {
    this.purge(Date.now())
    const { next } = this.sql.exec<{ next: number | null }>('SELECT MIN(expires) AS next FROM jobs').one()
    if (next !== null) await this.state.storage.setAlarm(next)
  }

  private today(now: number) {
    return this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM claims WHERE issued >= ?', now - now % day).one().n
  }

  private status(now: number) {
    const counts = this.sql.exec(`SELECT
      COUNT(*) FILTER (WHERE outcome IS NULL AND deadline <= ? AND attempts < ?) AS queued,
      COUNT(*) FILTER (WHERE outcome IS NULL AND deadline > ?) AS leased,
      COUNT(*) FILTER (WHERE outcome IS NULL AND deadline <= ? AND attempts >= ?) AS expired,
      COUNT(*) FILTER (WHERE outcome = 'verified') AS verified,
      COUNT(*) FILTER (WHERE outcome = 'no-fix') AS "no-fix",
      COUNT(*) FILTER (WHERE outcome = 'failed') AS failed FROM jobs`, now, attempts, now, now, attempts).one()
    const today = this.today(now)
    return json({ ...counts, today, remaining: dailyLimit - today })
  }

  private claim(nonce: string, now: number) {
    let [job] = this.sql.exec<Job>(`SELECT j.id, j.signature, j.lease, j.deadline, c.count FROM claims c
      LEFT JOIN jobs j ON j.lease = c.lease AND j.outcome IS NULL AND j.deadline > ? WHERE c.nonce = ?`, now, nonce).toArray()
    if (!job) {
      if (this.today(now) >= dailyLimit) return empty(204)
      job = this.sql.exec<Job>(`UPDATE jobs SET attempts = attempts + 1, lease = ?, deadline = ?, expires = ?
        WHERE id = (SELECT id FROM jobs WHERE outcome IS NULL AND deadline <= ? AND attempts < ? ORDER BY created, id LIMIT 1)
        RETURNING id, signature, lease, deadline, count`, crypto.randomUUID(), now + leaseMs, now + retention, now, attempts).toArray()[0]
      if (!job) return empty(204)
      this.sql.exec('INSERT INTO claims(nonce, lease, issued, count) VALUES (?, ?, ?, ?)', nonce, job.lease, now, job.count)
    }
    if (!job.id) return empty(204) // A consumed nonce must not acquire another job.
    const { signature, ...lease } = job
    return json({ ...JSON.parse(signature), ...lease })
  }

  private finish(data: z.infer<typeof result>, now: number) {
    const { id, lease, outcome, digest = null } = data
    const [accepted] = this.sql.exec(`UPDATE jobs SET outcome = ?, digest = ? WHERE id = ? AND lease = ? AND expires > ?
      AND ((outcome IS NULL AND deadline > ?) OR (outcome = ? AND digest IS ?)) RETURNING id`,
      outcome, digest, id, lease, now, now, outcome, digest).toArray()
    return empty(accepted ? 200 : 409)
  }

  async fetch(req: Request): Promise<Response> {
    if (req.method === 'GET' && req.url === internal + 'status') {
      const now = Date.now()
      this.purge(now)
      return this.status(now)
    }
    if (req.method !== 'POST') return empty(404)
    if (req.url === internal + 'ingest') {
      const { id, signature } = await req.json<{ id: string; signature: string }>()
      const now = Date.now()
      this.purge(now)
      const [existing] = this.sql.exec('UPDATE jobs SET count = MIN(count + 1, 2147483647) WHERE id = ? RETURNING id', id).toArray()
      if (existing) return empty(204)
      const [added] = this.sql.exec(`INSERT INTO jobs(id, signature, created, expires)
        SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM jobs) < ? RETURNING id`, id, signature, now, now + retention, capacity).toArray()
      if (!added) return empty(429)
      if (await this.state.storage.getAlarm() === null) await this.state.storage.setAlarm(now + retention)
      return empty(204)
    }
    if (req.url === internal + 'claim') {
      const { nonce } = await req.json<z.infer<typeof claim>>()
      return this.state.storage.transactionSync(() => {
        const now = Date.now()
        this.purge(now)
        return this.claim(nonce, now)
      })
    }
    if (req.url === internal + 'result') return this.finish(await req.json<z.infer<typeof result>>(), Date.now())
    return empty(404)
  }
}
