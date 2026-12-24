import type { Context, Hono } from 'hono'
import { errors } from './errors'

export type Bindings = {
  DB: D1Database
  MEDIA: R2Bucket
  CHAT: DurableObjectNamespace
  NOTIFICATIONS?: DurableObjectNamespace
  REPAIRS: DurableObjectNamespace
  CF_VERSION_METADATA: WorkerVersionMetadata
  REPAIR_TOKEN: string
  WEB_PREFIX: string
  STAGE: 'prod' | 'dev'
  POOL_ID: string
  CLIENT_IDS: string
  OIDC_ISSUER?: string
  OIDC_CONFIG?: string
  FIREBASE_SERVICE_ACCOUNT: string
  DEV_WEB_IPS?: string
  SLACK_WEBHOOK?: string
}
export type AppEnv = {
  Bindings: Bindings
  Variables: { memberId: string; subject: string; email: string; sessionId?: string }
}
export type App = Hono<AppEnv>
export type Ctx = Context<AppEnv>
export type ErrorKey = keyof typeof errors

export class ApiError extends Error {
  constructor(readonly key: ErrorKey, message?: string, readonly data: unknown = null) {
    super(message ?? errors[key][2])
  }
  get status() { return errors[this.key][0] }
  get code() { return errors[this.key][1] }
}

export function fail(key: ErrorKey, message?: string, data?: unknown): never {
  throw new ApiError(key, message, data)
}

const messages: Record<string, string> = {
  SUCCESS: '요청이 성공적으로 처리되었습니다.',
  CREATED: '리소스가 성공적으로 생성되었습니다.',
  UPDATED: '리소스가 성공적으로 수정되었습니다.',
  DELETED: '리소스가 성공적으로 삭제되었습니다.',
}

export function ok(data?: unknown, code = 'SUCCESS', status = 200, message?: string): Response {
  const empty = data === undefined && code === 'SUCCESS'
  const text = message ?? (empty ? '요청이 성공적으로 처리되었지만 반환할 데이터가 없습니다.' : messages[code])
  return Response.json({ succeed: true, code, message: text, data: data ?? null }, { status })
}

export function stmt(db: D1Database, sql: string, ...params: unknown[]) {
  const query = db.prepare(sql)
  return params.length ? query.bind(...params) : query
}
export function one<T>(db: D1Database, sql: string, ...params: unknown[]): Promise<T | null> {
  return stmt(db, sql, ...params).first<T>()
}
export async function all<T>(db: D1Database, sql: string, ...params: unknown[]): Promise<T[]> {
  return (await stmt(db, sql, ...params).all<T>()).results
}
export function run(db: D1Database, sql: string, ...params: unknown[]) {
  return stmt(db, sql, ...params).run()
}

// Spring uses Asia/Seoul LocalDateTime. Store sortable timestamps without a timezone suffix.
export function now(epoch = Date.now()): string {
  return new Date(epoch + 9 * 3600_000).toISOString().slice(0, 23)
}
export function id(value: unknown): number {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) fail('INVALID_INPUT_VALUE')
  return n
}
export function uuid(value: unknown): string {
  if (typeof value !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)) fail('INVALID_INPUT_VALUE')
  return value.toLowerCase()
}
export async function policies(db: D1Database): Promise<Record<string, string>> {
  const rows = await all<{ policy_key: string; policy_value: string }>(db, 'SELECT policy_key, policy_value FROM policies')
  return Object.fromEntries(rows.map(row => [row.policy_key, row.policy_value]))
}
