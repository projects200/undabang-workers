import { Database } from 'bun:sqlite'
import { expect, setSystemTime, test } from 'bun:test'
import { timingSafeEqual } from 'node:crypto'
import type { Bindings } from '../src/core'
import { recordFailure, repairEndpoint, RepairQueue } from '../src/repairs'

const root = 'https://undabang-prod.pedogunu.workers.dev/_internal/repairs/'
const token = 'a'.repeat(64)
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
const version = 'a1111111-1111-4111-8111-111111111111'
const start = Date.UTC(2026, 0, 1, 4)

type Job = { id: string; lease: string; deadline: number; count: number }
function failure(message = 'D1_ERROR: private', line = 123) {
  const error = new Error(message)
  error.stack = `Error: ${message}\n    at private (index.js:${line}:44)\n    at async handler (src/chat.ts:42:9)`
  return error
}

function fixture() {
  const db = new Database(':memory:')
  // Bun provides the same native primitive via node:crypto instead of the Workers Web Crypto extension.
  const extend = !('timingSafeEqual' in crypto.subtle)
  if (extend) Object.assign(crypto.subtle, { timingSafeEqual })
  setSystemTime(start)
  let alarm: number | null = null
  const state = { storage: {
    sql: { exec(sql: string, ...args: unknown[]) {
      const rows = db.query(sql).all(...args as never[])
      return { toArray: () => rows, one: () => {
        if (rows.length !== 1) throw new Error('Expected one SQL row')
        return rows[0]
      } }
    } },
    transactionSync: (fn: () => unknown) => db.transaction(fn)(),
    getAlarm: async () => alarm,
    setAlarm: async (time: number) => { alarm = time },
  } } as unknown as DurableObjectState
  let queue = new RepairQueue(state)
  const forwarded: string[] = []
  const env = {
    CF_VERSION_METADATA: { id: version }, STAGE: 'prod', REPAIR_TOKEN: token,
    REPAIRS: { getByName: () => ({ fetch(url: string, init?: RequestInit) {
      forwarded.push(JSON.stringify({ url, init }))
      return queue.fetch(new Request(url, init))
    } }) },
  } as unknown as Bindings
  const request = (url: string, init: RequestInit) => repairEndpoint(new Request(url, init), env)
  const post = (action: string, body: unknown) => request(root + action, { method: 'POST', headers, body: JSON.stringify(body) })
  const claim = (nonce: string = crypto.randomUUID()) => post('claim', { nonce })
  const next = async (nonce?: string) => {
    const response = await claim(nonce)
    expect(response.status).toBe(200)
    return await response.json() as Job
  }
  return {
    env, forwarded, request, post, claim, next,
    status: async () => (await request(root + 'status', { headers })).json(),
    restart() { queue = new RepairQueue(state) },
    async expire() {
      expect(alarm).not.toBeNull()
      alarm = null
      await queue.alarm()
    },
    close() {
      db.close()
      setSystemTime()
      if (extend) Reflect.deleteProperty(crypto.subtle, 'timingSafeEqual')
    },
  }
}

test('only normalized source evidence crosses the binding; dedup survives restart and separates deployments', async () => {
  const f = fixture()
  try {
    const fake = { stack: 'Error\n    at index.js:1:1' }
    const outside = new Error('private')
    outside.stack = 'Error: private\n    at https://private/index.js:1:1\n    at src/private.ts:2:2'
    await recordFailure(f.env, 'GET', 'site', fake)
    await recordFailure(f.env, 'GET', 'site', outside)
    expect(f.forwarded).toEqual([])
    await recordFailure(f.env, 'private', '/api/v1/members/private/profile?token=private',
      failure('D1_ERROR: private\n    at index.js:99:88'))
    f.restart()
    await recordFailure(f.env, 'private', '/private', failure('D1_ERROR: private2'))
    const job = await f.next()
    expect(job).toMatchObject({ stage: 'prod', version, method: 'INTERNAL', route: 'worker', kind: 'D1', count: 2,
      frames: [{ path: 'index.js', line: 123, column: 44 }, { path: 'src/chat.ts', line: 42, column: 9 }] })
    expect(job.id).toMatch(/^[0-9a-f]{64}$/)
    expect(f.forwarded.join('')).not.toContain('private')
    expect(f.forwarded.join('')).not.toContain(token)
    const changed = { ...f.env, CF_VERSION_METADATA: { ...f.env.CF_VERSION_METADATA, id: crypto.randomUUID() } }
    await recordFailure(changed, 'INTERNAL', 'worker', failure())
    expect((await f.next()).id).not.toBe(job.id)
  } finally { f.close() }
})

test('executor access is stage-bound, authenticated, bounded and cannot forward intake or arbitrary JSON', async () => {
  const f = fixture()
  try {
    for (const url of [root.replace('undabang-', 'develop-undabang-') + 'status', root + 'status?token=x', root + 'ingest']) {
      expect((await f.request(url, { headers })).status).toBe(404)
    }
    for (const Authorization of ['', token, `Bearer ${token.slice(1)}b`, `Bearer ${token}, Bearer ${token}`]) {
      expect((await f.request(root + 'status', { headers: { Authorization } })).status).toBe(401)
    }
    expect((await f.request(root + 'claim', { headers })).status).toBe(405)
    expect((await f.post('claim', { nonce: crypto.randomUUID(), error: 'private' })).status).toBe(400)
    expect((await f.post('claim', { nonce: 'bad' })).status).toBe(400)
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new Uint8Array(512))
      controller.enqueue(new Uint8Array(1))
      controller.close()
    } })
    expect((await f.request(root + 'claim', { method: 'POST', headers, body: stream })).status).toBe(413)
    const fields = { id: '1'.repeat(64), lease: crypto.randomUUID() }
    expect((await f.post('result', { ...fields, outcome: 'verified' })).status).toBe(400)
    expect((await f.post('result', { ...fields, outcome: 'failed', digest: fields.id })).status).toBe(400)
    expect(f.forwarded).toEqual([])
  } finally { f.close() }
})

test('only the executor can fetch an exact, version-bound snapshot, never general bucket contents', async () => {
  const f = fixture()
  try {
    const paths: string[] = []
    f.env.MEDIA = { async get(path: string) {
      paths.push(path)
      return { body: new Blob(['archive']).stream(), size: 7 }
    } } as unknown as R2Bucket
    const url = `${root}release/${version}`
    expect((await f.request(url, {})).status).toBe(401)
    expect((await f.request(`${url}?other=1`, { headers })).status).toBe(404)
    expect((await f.request(`${root}release/uploads/profile.jpg`, { headers })).status).toBe(404)
    expect((await f.request(url, { method: 'POST', headers })).status).toBe(405)
    const file = await f.request(url, { headers })
    expect(file.headers.get('cache-control')).toContain('no-store')
    expect(await file.text()).toBe('archive')
    expect(paths).toEqual([`repair/releases/${version}.tar.gz`])
  } finally { f.close() }
})

test('lost claim responses recover the exact lease and only identical verified results may be replayed', async () => {
  const f = fixture()
  try {
    const route = '/api/v1/chat-rooms/:chatroomId/messages'
    await recordFailure(f.env, 'POST', route, failure())
    const nonce = crypto.randomUUID()
    const job = await f.next(nonce)
    expect(job).toMatchObject({ method: 'POST', route, count: 1 })
    await recordFailure(f.env, 'POST', route, failure())
    f.restart()
    expect(await f.next(nonce)).toEqual(job)
    expect((await f.claim()).status).toBe(204)
    const result = { id: job.id, lease: job.lease, outcome: 'verified', digest: 'd'.repeat(64) }
    expect((await f.post('result', result)).status).toBe(200)
    setSystemTime(job.deadline + 1)
    expect((await f.post('result', result)).status).toBe(200)
    expect((await f.post('result', { ...result, digest: 'e'.repeat(64) })).status).toBe(409)
    await recordFailure(f.env, 'POST', route, failure())
    expect(await f.status()).toMatchObject({ queued: 0, leased: 0, verified: 1, today: 1, remaining: 2 })
    await recordFailure(f.env, 'GET', 'site', failure())
    expect((await f.claim(nonce)).status).toBe(204)
    expect((await f.next()).id).not.toBe(job.id)
  } finally { f.close() }
})

test('lease expiry rejects stale completions, charges every retry, and bounds attempts and retention', async () => {
  const f = fixture()
  try {
    await recordFailure(f.env, 'CRON', 'scheduled', failure())
    const nonce = crypto.randomUUID()
    const first = await f.next(nonce)
    const stale = { id: first.id, lease: first.lease, outcome: 'no-fix' }
    setSystemTime(first.deadline)
    expect((await f.post('result', stale)).status).toBe(409)
    expect((await f.claim(nonce)).status).toBe(204)
    const second = await f.next()
    expect(second.id).toBe(first.id)
    expect(second.lease).not.toBe(first.lease)
    expect((await f.post('result', stale)).status).toBe(409)
    setSystemTime(second.deadline)
    const third = await f.next()
    setSystemTime(third.deadline)
    await recordFailure(f.env, 'WS', 'chat', failure())
    f.restart()
    expect((await f.claim()).status).toBe(204)
    expect(await f.status()).toMatchObject({ queued: 1, expired: 1, today: 3, remaining: 0 })
    setSystemTime(start + 86_400_000)
    const fresh = await f.next()
    expect(fresh.id).not.toBe(first.id)
    expect((await f.post('result', { id: fresh.id, lease: fresh.lease, outcome: 'failed' })).status).toBe(200)
    expect((await f.claim()).status).toBe(204)
    setSystemTime(start + 9 * 86_400_000)
    await f.expire()
    expect(await f.status()).toMatchObject({ queued: 0, expired: 0, failed: 0, today: 0 })
  } finally { f.close() }
})
