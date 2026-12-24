import { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import { type App, type AppEnv, type Bindings } from '../src/core'
import { handleError } from '../src/responses'

export type Payload<T = unknown> = { succeed: boolean; code: string; message: string; data: T }
export interface ApiResponse extends Response {
  json<T = Payload>(): Promise<T>
}

const schema = ['0001_undabang', '0002_oidc']
  .map(name => readFileSync(`${import.meta.dir}/../migrations/${name}.sql`, 'utf8')).join('\n')
const member = '11111111-1111-4111-8111-111111111111'
const other = '22222222-2222-4222-8222-222222222222'
const values = {
  EXERCISE_SCORE_MAX_POINTS: 100, EXERCISE_SCORE_MIN_POINTS: 0, SIGNUP_INITIAL_POINTS: 35,
  POINTS_PER_EXERCISE: 3, EXERCISE_RECORD_VALIDITY_PERIOD: 2, EXERCISE_RECORD_MAX_PER_DAY: 1,
  PENALTY_INACTIVITY_THRESHOLD_DAYS: 7, PENALTY_SCORE_DECREMENT_POINTS: 1,
  NOTIFICATION_ENABLED: 'true', NOTIFICATION_PRE_INACTIVITY_START_DAYS: 2,
  NOTIFICATION_PRE_INACTIVITY_INTERVAL_DAYS: 1, NOTIFICATION_POST_INACTIVITY_INTERVAL_DAYS: 7,
  NOTIFICATION_SCORE_THRESHOLD_MIN: 0, NOTIFICATION_SEND_TIME: 18,
  SIMPLE_TIMER_INIT_COUNT: 6, SIMPLE_TIMER_INIT_VALUES: '30,40,50,60,75,90', SIMPLE_TIMER_MAX_COUNT: 6,
  CUSTOM_TIMER_STEP_MAX_COUNT: 50, CUSTOM_TIMER_STEP_MIN_COUNT: 1, EXERCISE_LOCATION_MAX_COUNT: 10,
  PREFERRED_EXERCISE_MAX_COUNT: 5, EXERCISE_LOCATION_MAX_DISTANCE_METER: 5000, FEED_PICTURE_MAX_COUNT: 5,
}

function database(sqlite: Database) {
  function prepare(sql: string, args: unknown[] = []) {
    const execute = () => {
      if (args.some(v => v === undefined || typeof v === 'boolean') || args.length > 100) {
        throw new Error('Invalid D1 parameters')
      }
      const results = sqlite.query(sql).all(...args as never[])
      const meta = sqlite.query('SELECT changes() AS changes, last_insert_rowid() AS last_row_id').get()
      return { results, meta, success: true }
    }
    return {
      bind: (...values: unknown[]) => prepare(sql, values), execute,
      run: async () => execute(), all: async () => execute(),
      first: async (column?: string) => {
        const row = execute().results[0] as Record<string, unknown> | undefined
        return (column ? row?.[column] : row) ?? null
      },
      raw: async () => sqlite.query(sql).values(...args as never[]),
    }
  }
  return {
    prepare,
    batch: async (statements: { execute(): unknown }[]) => sqlite.transaction(() => statements.map(s => s.execute()))(),
    exec: async (sql: string) => sqlite.exec(sql),
  } as unknown as D1Database
}

function bucket() {
  const files = new Map<string, {bytes: ArrayBuffer; options: R2PutOptions}>()
  return {
    async put(key: string, data: BodyInit, options: R2PutOptions = {}) {
      files.set(key, { bytes: await new Response(data).arrayBuffer(), options }); return { key }
    },
    async get(key: string) {
      const file = files.get(key)
      if (!file) return null
      const response = new Response(file.bytes)
      return { ...file.options, key, size: file.bytes.byteLength, body: response.body, arrayBuffer: () => response.arrayBuffer(),
        httpEtag: '"test"', writeHttpMetadata(h: Headers) {
          const metadata = file.options.httpMetadata
          const type = metadata instanceof Headers ? metadata.get('content-type') : metadata?.contentType
          if (type) h.set('content-type', type)
        } }
    },
    async head(key: string) { return files.has(key) ? { key, size: files.get(key)!.bytes.byteLength } : null },
    async delete(key: string | string[]) { for (const k of [key].flat()) files.delete(k) },
  } as unknown as R2Bucket
}

export function fixture(register: (app: App) => void) {
  const sqlite = new Database(':memory:')
  sqlite.exec('PRAGMA foreign_keys=ON; ' + schema)
  const addPolicy = sqlite.prepare('INSERT INTO policies (policy_key,policy_value,policy_unit,policy_description) VALUES (?,?,?,?)')
  for (const [key, value] of Object.entries(values)) addPolicy.run(key, String(value), 'COUNT', key)
  const addMember = sqlite.prepare(`INSERT INTO members(member_id,member_nickname,member_email,member_gender,member_bday,member_score)
    VALUES(?,?,?,'M','2000-01-01',35)`)
  addMember.run(member, 'tester', 'tester@example.invalid')
  addMember.run(other, 'second', 'second@example.invalid')
  const db = database(sqlite)
  const env = { DB: db, STAGE: 'dev', MEDIA: bucket(), FIREBASE_SERVICE_ACCOUNT: '' } as Bindings
  const app = new Hono<AppEnv>()
  app.onError(handleError)
  app.use('*', async (c, next) => {
    c.set('memberId', member); c.set('subject', member); c.set('email', 'tester@example.invalid')
    await next()
  })
  register(app)
  const request = async (path: string, init?: RequestInit): Promise<ApiResponse> => {
    const tasks: Promise<unknown>[] = []
    const ctx = { waitUntil(p: Promise<unknown>) { tasks.push(p) }, passThroughOnException() {}, props: {} }
    const response = await app.request('https://api.undabang.site' + path, init, env, ctx)
    await Promise.all(tasks)
    return response
  }
  return { db, env, member, other, request, app, close: () => sqlite.close() }
}
