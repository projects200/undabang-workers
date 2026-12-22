import { ApiError, fail, now, one, stmt, type Ctx } from './core'
import { nextDay, scoring } from './exercises-score'

export type Operation = 'CREATE' | 'UPDATE' | 'DELETE' | 'UPLOAD_PICTURES' | 'DELETE_PICTURES'
export type Sync = { operation: Operation; exerciseId: number | null; key: string | null; fingerprint: string }
export type Body = [string, string | null, string | null, string | null, string, string]
export type Exercise = {
  member_id: string; version: number; edited_at: number | null; exercise_deleted_at: string | null
  exercise_title: string; exercise_detail: string | null; exercise_personal_type: string | null
  exercise_location: string | null; exercise_started_at: string; exercise_ended_at: string
}

type Receipt = { operation: Operation; exercise_id: number | null; fingerprint: string; response_json: string }

export async function digest(data: ArrayBuffer | Uint8Array) {
  const hash = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function sync(operation: Operation, exerciseId: number | null, key: string | null, fields: unknown[]): Promise<Sync> {
  // Jackson writes upper-case hex in escapes for control characters.
  const fingerprint = key ? await digest(new TextEncoder().encode(JSON.stringify(fields)
    .replace(/\\\\|\\u00[01][a-f]/g, match => match.slice(0, -1) + match.slice(-1).toUpperCase()))) : ''
  return { operation, exerciseId, key, fingerprint }
}

export async function replay(c: Ctx, s: Sync) {
  if (!s.key) return null
  const row = await one<Receipt>(c.env.DB, `SELECT operation, exercise_id, fingerprint, response_json
    FROM exercise_receipts WHERE member_id=? AND request_id=?`, c.var.memberId, s.key)
  if (!row) return null
  if (row.operation !== s.operation || row.exercise_id !== s.exerciseId || row.fingerprint !== s.fingerprint) {
    fail('EXERCISE_REQUEST_ID_REUSED')
  }
  return JSON.parse(row.response_json) as Record<string, unknown>
}

const unused = 'NOT EXISTS (SELECT 1 FROM exercise_receipts WHERE member_id=? AND request_id=?)'
const receiptInsert = `INSERT INTO exercise_receipts(member_id,request_id,operation,exercise_id,fingerprint,response_json)`

export async function create(c: Ctx, s: Sync, body: Body, clock: number | null) {
  const db = c.env.DB, owner = c.var.memberId
  const prior = await replay(c, s)
  if (prior) return prior
  const time = now(), date = body[4].slice(0, 10)
  const score = await scoring(db, time, body[4]).catch(error => {
    if (!s.key && error instanceof ApiError && error.key === 'POLICY_NOT_FOUND') return null
    throw error
  })
  // Compute the delta inside the same batch as the insert. The new record is already in the count.
  // An unkeyed request uses a transaction-local receipt removed before commit.
  const key = s.key ?? crypto.randomUUID()
  const queries = [
    stmt(db, `INSERT INTO exercises(member_id, exercise_title, exercise_detail, exercise_personal_type,
      exercise_location, exercise_started_at, exercise_ended_at, edited_at, exercise_created_at)
      SELECT member_id,?,?,?,?,?,?,?,? FROM members WHERE member_id=? AND member_deleted_at IS NULL AND ${unused}`,
      ...body, clock, time, owner, owner, key),
    stmt(db, `${receiptInsert} SELECT member_id,?,'CREATE',NULL,?,
      json_object('exerciseId',last_insert_rowid(),'version',0,'earnedPoints',
        CASE WHEN ? > 0 AND (SELECT count(*) FROM exercises WHERE member_id=? AND exercise_deleted_at IS NULL
          AND exercise_started_at>=? AND exercise_started_at<?) <= ?
        THEN min(?,max(?,member_score+?))-member_score ELSE 0 END)
      FROM members WHERE member_id=? AND changes()=1 RETURNING response_json`,
      key, s.fingerprint, score?.limit ?? 0, owner, date, nextDay(date), score?.limit ?? 0,
      score?.maxScore ?? 0, score?.minScore ?? 0, score?.pointsPerExercise ?? 0, owner),
  ]
  if (score) queries.push(stmt(db, `UPDATE members SET member_score=member_score+
    (SELECT json_extract(response_json,'$.earnedPoints') FROM exercise_receipts WHERE member_id=? AND request_id=?)
    WHERE member_id=? AND changes()=1`, owner, key, owner))
  if (!s.key) queries.push(stmt(db, 'DELETE FROM exercise_receipts WHERE member_id=? AND request_id=? AND changes()=1', owner, key))
  const result = await db.batch<{ response_json: string }>(queries)
  const row = result[1].results[0]
  if (row) return JSON.parse(row.response_json)
  return await replay(c, s) ?? fail('MEMBER_NOT_FOUND')
}

export async function owned(c: Ctx, exerciseId: number, reading = false) {
  const row = await one<Exercise>(c.env.DB, 'SELECT * FROM exercises WHERE exercise_id=?', exerciseId)
  if (!row) fail(reading ? 'EXERCISE_RECORD_NOT_FOUND' : 'EXERCISE_NOT_FOUND')
  if (row.member_id !== c.var.memberId || (reading && row.exercise_deleted_at)) fail('AUTHORIZATION_DENIED')
  return row
}

export type Mutation = {
  set: string; values: unknown[]; follow?: D1PreparedStatement[]
  pictures?: { clientImageId: string; pictureUrl: string }[]
  afterCommit?: () => Promise<void>
}

// Only the first statement can start a write chain. Each dependent statement requires
// changes()>0 from its predecessor. Re-read on a lost CAS, never on an execution error.
export async function mutate(c: Ctx, s: Sync, prepare: (row: Exercise) => Promise<Mutation>) {
  const db = c.env.DB, owner = c.var.memberId, exerciseId = s.exerciseId!
  for (let attempt = 0; attempt < 8; attempt++) {
    const row = await owned(c, exerciseId)
    const prior = await replay(c, s)
    if (prior) return prior
    if (row.exercise_deleted_at && (s.operation === 'UPDATE' || s.operation === 'UPLOAD_PICTURES')) fail('EXERCISE_DELETED')
    const plan = await prepare(row)
    const queries = [stmt(db, `UPDATE exercises SET ${plan.set} WHERE exercise_id=? AND member_id=? AND version=?
      AND EXISTS (SELECT 1 FROM members WHERE member_id=? AND member_deleted_at IS NULL) AND ${unused}
      RETURNING exercise_id AS exerciseId, version`, ...plan.values, exerciseId, owner, row.version, owner, owner, s.key),
      ...plan.follow ?? []]
    if (s.key) {
      const mappings = plan.pictures ? `,'pictures',(SELECT json_group_array(json_object(
        'clientImageId',json_extract(j.value,'$.clientImageId'),'pictureId',p.picture_id,'pictureUrl',p.picture_url))
        FROM json_each(?) j CROSS JOIN exercise_pictures ep ON ep.exercise_id=e.exercise_id
        JOIN pictures p ON p.picture_id=ep.picture_id AND p.picture_url=json_extract(j.value,'$.pictureUrl'))` : ''
      queries.push(stmt(db, `${receiptInsert} SELECT member_id,?,?,exercise_id,?,
        json_object('exerciseId',exercise_id,'version',version${mappings}) FROM exercises e
        WHERE exercise_id=? AND member_id=? AND changes()>0 RETURNING response_json`,
        s.key, s.operation, s.fingerprint, ...plan.pictures ? [JSON.stringify(plan.pictures)] : [], exerciseId, owner))
    }
    const result = await db.batch(queries)
    if (!result[0].results.length) continue
    if (plan.afterCommit) await plan.afterCommit()
    if (!s.key) return result[0].results[0]
    const receipt = result[result.length - 1].results[0] as Pick<Receipt, 'response_json'>
    return JSON.parse(receipt.response_json) as Record<string, unknown>
  }
  fail('SERVICE_UNAVAILABLE')
}
