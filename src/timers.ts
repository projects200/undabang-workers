import { z } from 'zod'
import { all, ApiError, fail, id, now, ok, one, policies, stmt, uuid, type App, type Ctx } from './core'

const seconds = z.int().min(1, '0보다 커야 합니다.').max(3599, '1시간 보다 작아야 합니다.')
const requestId = z.string().transform(uuid).nullish()
const creation = { createRequestId: requestId, editedAt: z.int().nullish() }
const edit = { editId: requestId, editedAt: z.int().nullish() }
const simpleCreate = z.object({ time: seconds, ...creation })
const simpleUpdate = z.object({
  time: z.int().min(1, '시간은 1 이상이어야 합니다!').max(3599, '시간은 59분 59초를 초과할 수 없습니다!'),
  ...edit,
})
const name = z.string().max(100, '커스텀 타이머 이름은 최소 1글자, 최대 100글자 이내로 작성하여 주시길 바랍니다.')
  .regex(/\S/, '공백일 수 없습니다')
const steps = z.array(z.object({
  customTimerStepName: z.string().max(50, '커스텀 타이머 스텝 이름은 최소 1글자, 최대 50글자 이내로 작성하여 주시길 바랍니다.')
    .regex(/\S/, '공백일 수 없습니다'),
  customTimerStepOrder: z.int().min(0, '커스텀 타이머 스텝의 시작 순서는 0보다 작아서는 안됩니다.').max(127),
  customTimerStepTime: seconds,
}))
const customCreate = z.object({ customTimerName: name, customTimerSteps: steps, ...creation })
const customReplace = z.object({ customTimerName: name, customTimerSteps: steps, ...edit })
const customRename = z.object({ customTimerName: name, ...edit })
const deletion = z.object(edit)

type Kind = 'SIMPLE' | 'CUSTOM'
type Steps = z.infer<typeof steps>
type Create = z.infer<typeof simpleCreate> | z.infer<typeof customCreate>
type Mutation =
  | { kind: 'SIMPLE'; operation: 'UPDATE'; body: z.infer<typeof simpleUpdate> }
  | { kind: 'CUSTOM'; operation: 'RENAME'; body: z.infer<typeof customRename> }
  | { kind: 'CUSTOM'; operation: 'REPLACE'; body: z.infer<typeof customReplace> }
  | { kind: Kind; operation: 'DELETE'; body: z.infer<typeof deletion> }

const simpleFields = 'simple_timer_id AS simpleTimerId, simple_timer_time AS time, simple_timer_updated_at AS updatedAt'
const customFields = 'custom_timer_id AS customTimerId, custom_timer_name AS customTimerName, custom_timer_updated_at AS updatedAt'
const prefix = { SIMPLE: 'simple_timer', CUSTOM: 'custom_timer' }
const activeMember = 'EXISTS (SELECT 1 FROM members WHERE member_id = ? AND member_deleted_at IS NULL)'
const editKey = 'member_id = ? AND timer_type = ? AND timer_id = ? AND edit_id = ?'
const unusedEdit = `NOT EXISTS (SELECT 1 FROM timer_edit_receipts WHERE ${editKey})`

// Pre-sync rows have a KST local timestamp but no device clock. Keep the millisecond
// remainder separate so equality at a millisecond boundary never rounds up.
function effectiveClock(kind: Kind) {
  const column = `${prefix[kind]}_updated_at`
  return `coalesce(edited_at, unixepoch(${column}, '-9 hours') * 1000 + cast(substr(${column}, 21, 3) AS INTEGER))`
}

type Snapshot = {
  owner: string; deletedAt: string | null; clock: number; updatedAt: string
  simpleTimerId: number; time: number
  customTimerId: number; customTimerName: string; customTimerStepId: number | null
  customTimerStepName: string; customTimerStepOrder: number; customTimerStepTime: number
}

// Also used inside the mutation batch: a conflict must describe one consistent
// version of the parent and steps, not a later edit between two reads.
function snapshot(c: Ctx, kind: Kind, timerId: number, editId?: string | null) {
  const column = prefix[kind]
  const custom = kind === 'CUSTOM'
  const owner = c.var.memberId
  const fields = custom ? `t.${customFields}, s.custom_timer_steps_id AS customTimerStepId,
    s.custom_timer_steps_name AS customTimerStepName, s.custom_timer_steps_order AS customTimerStepOrder,
    s.custom_timer_steps_time AS customTimerStepTime` : simpleFields
  const join = custom ? `LEFT JOIN custom_timer_steps s ON t.custom_timer_id = s.custom_timer_id
    AND s.custom_timer_steps_deleted_at IS NULL AND t.custom_timer_deleted_at IS NULL AND t.member_id = ?` : ''
  return stmt(c.env.DB, `SELECT t.member_id AS owner, t.${column}_deleted_at AS deletedAt,
      ${effectiveClock(kind)} AS clock, ${fields}
    FROM ${column}s t ${join} WHERE t.${column}_id = ?
      ${editId ? `AND t.member_id = ? AND ${unusedEdit}` : ''}
    ${custom ? 'ORDER BY s.custom_timer_steps_order, s.custom_timer_steps_id' : ''}`,
    ...custom ? [owner] : [], timerId, ...editId ? [owner, owner, kind, timerId, editId] : [])
}

function customDetail(rows: Snapshot[]) {
  const { customTimerId, customTimerName, updatedAt } = rows[0]
  const customTimerSteps = rows[0].customTimerStepId == null ? [] : rows.map(row => ({
    customTimerStepId: row.customTimerStepId, customTimerStepName: row.customTimerStepName,
    customTimerStepOrder: row.customTimerStepOrder, customTimerStepTime: row.customTimerStepTime,
  }))
  return { customTimerId, customTimerName, updatedAt, customTimerStepCount: customTimerSteps.length, customTimerSteps }
}

function countPolicy(value: string) {
  return value?.trim() ? Number(value) : NaN
}

function missingPolicy(key: string) {
  return new ApiError('POLICY_NOT_FOUND', `요청한 정책 키(${key})가 존재하지 않습니다.`)
}

// Business validation comes after receipt replay, ownership and clock checks.
// Work out the error first so a rejected aggregate never starts a write.
function stepError(input: Steps, config: Record<string, string>) {
  if (input.some((s, index) => s.customTimerStepOrder !== index)) return new ApiError('CUSTOM_TIMER_STEP_ORDER_INVALID')
  const min = countPolicy(config.CUSTOM_TIMER_STEP_MIN_COUNT), max = countPolicy(config.CUSTOM_TIMER_STEP_MAX_COUNT)
  if (!Number.isSafeInteger(min)) return missingPolicy('CUSTOM_TIMER_STEP_MIN_COUNT')
  if (!Number.isSafeInteger(max)) return missingPolicy('CUSTOM_TIMER_STEP_MAX_COUNT')
  if (input.length < min) return new ApiError('CUSTOM_TIMER_STEP_MIN_COUNT_VIOLATION')
  if (input.length > max) return new ApiError('CUSTOM_TIMER_STEP_MAX_COUNT_VIOLATION')
}

// The preceding statement in the batch must have written the parent or its
// receipt. A single JSON parameter lets all 50 steps fit within D1's bind limit.
function insertSteps(db: D1Database, input: Steps, timestamp: string, parent: string, ...params: unknown[]) {
  return stmt(db, `INSERT INTO custom_timer_steps (custom_timer_id, custom_timer_steps_name,
      custom_timer_steps_order, custom_timer_steps_time, custom_timer_steps_created_at, custom_timer_steps_updated_at)
    SELECT ${parent}, json_extract(value, '$.customTimerStepName'), key,
      json_extract(value, '$.customTimerStepTime'), ?, ? FROM json_each(?) WHERE changes() = 1 ORDER BY key`,
    ...params, timestamp, timestamp, JSON.stringify(input))
}

type CreationResult = { timerId: number; updatedAt: string }

async function createTimer(c: Ctx, body: Create) {
  const db = c.env.DB, owner = c.var.memberId
  const { createRequestId: key, editedAt } = body
  if (editedAt != null && (!key || editedAt < 0)) fail('INVALID_INPUT_VALUE')
  const simple = 'time' in body
  const kind = simple ? 'SIMPLE' : 'CUSTOM'
  const column = prefix[kind]
  const config = await policies(db)
  const limit = simple ? countPolicy(config.SIMPLE_TIMER_MAX_COUNT) : 0
  const error = simple ? (!Number.isSafeInteger(limit) || limit < 0 ? missingPolicy('SIMPLE_TIMER_MAX_COUNT') : undefined)
    : stepError(body.customTimerSteps, config)
  let result: CreationResult | undefined
  if (!error) {
    const epoch = Date.now(), timestamp = now(epoch)
    const guard = key ? 'AND NOT EXISTS (SELECT 1 FROM timer_create_receipts WHERE member_id = ? AND create_request_id = ?)'
      : simple ? 'AND (SELECT count(*) FROM simple_timers WHERE member_id = ? AND simple_timer_deleted_at IS NULL) < ?' : ''
    const queries = [stmt(db, `INSERT INTO ${column}s (member_id, ${column}_${simple ? 'time' : 'name'},
        ${column}_created_at, ${column}_updated_at, edited_at)
      SELECT member_id, ?, ?, ?, ? FROM members WHERE member_id = ? AND member_deleted_at IS NULL ${guard}
      RETURNING ${column}_id AS timerId, ${column}_updated_at AS updatedAt`,
      simple ? body.time : body.customTimerName, timestamp, timestamp, editedAt ?? epoch, owner,
      ...key ? [owner, key] : simple ? [owner, limit] : [])]
    if (key) {
      queries.push(stmt(db, `INSERT INTO timer_create_receipts (member_id, create_request_id, timer_type, timer_id, updated_at)
        SELECT ?, ?, ?, last_insert_rowid(), ? WHERE changes() = 1`, owner, key, kind, timestamp))
    }
    if (!simple) {
      const parent = key ? '(SELECT timer_id FROM timer_create_receipts WHERE member_id = ? AND create_request_id = ?)'
        : '(SELECT last_insert_rowid())'
      queries.push(insertSteps(db, body.customTimerSteps, timestamp, parent, ...key ? [owner, key] : []))
    } else if (key) {
      // The receipt survives even when this very creation is the oldest and prunes itself.
      queries.push(stmt(db, `UPDATE simple_timers SET simple_timer_deleted_at = ?, simple_timer_updated_at = ?, edited_at = ?
        WHERE changes() = 1 AND simple_timer_id IN (
          SELECT simple_timer_id FROM simple_timers WHERE member_id = ? AND simple_timer_deleted_at IS NULL
          ORDER BY ${effectiveClock('SIMPLE')} DESC, simple_timer_id DESC LIMIT -1 OFFSET ?
        )`, timestamp, timestamp, epoch, owner, limit))
    }
    result = (await db.batch<CreationResult>(queries))[0].results[0]
  }
  if (!result && key) {
    const receipt = await one<CreationResult & { kind: string }>(db, `SELECT timer_type AS kind, timer_id AS timerId,
      updated_at AS updatedAt FROM timer_create_receipts WHERE member_id = ? AND create_request_id = ?`, owner, key)
    if (receipt && receipt.kind !== kind) fail('TIMER_REQUEST_ID_REUSED')
    if (receipt) result = receipt
  }
  if (!result) {
    if (error) throw error
    if (simple && !key && await one(db, `SELECT 1 WHERE ${activeMember}`, owner)) fail('SIMPLE_TIMER_MAX_COUNT_VIOLATION')
    fail('MEMBER_NOT_FOUND')
  }
  return ok({ [simple ? 'simpleTimerId' : 'customTimerId']: result.timerId, updatedAt: result.updatedAt }, 'CREATED', 201)
}

function assignment(mutation: Mutation, timestamp: string, clock: number) {
  const column = prefix[mutation.kind]
  const stamp = `${column}_updated_at = ?, edited_at = ?`
  switch (mutation.operation) {
    case 'DELETE':
      return { sql: `${column}_deleted_at = ?, ${stamp}`, args: [timestamp, timestamp, clock] }
    case 'UPDATE': {
      const { time, editId } = mutation.body
      if (editId) return { sql: `simple_timer_time = ?, ${stamp}`, args: [time, timestamp, clock] }
      // A legacy update to the same duration must not advance either clock.
      return { sql: `simple_timer_time = ?, simple_timer_updated_at = iif(simple_timer_time IS ?, simple_timer_updated_at, ?),
        edited_at = iif(simple_timer_time IS ?, edited_at, ?)`, args: [time, time, timestamp, time, clock] }
    }
    case 'RENAME':
    case 'REPLACE':
      return { sql: `custom_timer_name = ?, ${stamp}`, args: [mutation.body.customTimerName, timestamp, clock] }
  }
}

async function mutate(c: Ctx, timerId: number, mutation: Mutation) {
  const { kind, operation, body: { editId, editedAt } } = mutation
  if ((editId == null) !== (editedAt == null) || (editedAt != null && editedAt < 0)) fail('INVALID_INPUT_VALUE')
  const db = c.env.DB, owner = c.var.memberId
  const column = prefix[kind], deleting = operation === 'DELETE'
  const code = deleting ? 'DELETED' : 'UPDATED'
  const notFound = kind === 'SIMPLE' ? 'SIMPLE_TIMER_NOT_FOUND' : 'CUSTOM_TIMER_NOT_FOUND'
  const error = operation === 'REPLACE' ? stepError(mutation.body.customTimerSteps, await policies(db)) : undefined
  const queries: D1PreparedStatement[] = []
  const key = [owner, kind, timerId, editId]
  let parentIndex = -1
  if (!error) {
    const epoch = Date.now(), timestamp = now(epoch)
    const { sql, args } = assignment(mutation, timestamp, editedAt ?? epoch)
    const guard = `${column}_id = ? AND member_id = ? AND ${column}_deleted_at IS NULL AND ${activeMember}
      ${editId ? `AND ${unusedEdit}` : ''} ${editId && !deleting ? `AND ${effectiveClock(kind)} <= ?` : ''}`
    const params = [timerId, owner, owner, ...editId ? key : [], ...editId && !deleting ? [editedAt] : []]
    // Both statements see the same parent and receipt inside this transaction.
    // Delete old steps first so even an aggregate with zero old steps can be replaced.
    if (kind === 'CUSTOM' && (deleting || operation === 'REPLACE')) {
      queries.push(stmt(db, `UPDATE custom_timer_steps SET custom_timer_steps_deleted_at = ?
        WHERE custom_timer_steps_deleted_at IS NULL AND custom_timer_id IN
          (SELECT custom_timer_id FROM custom_timers WHERE ${guard})`, timestamp, ...params))
    }
    parentIndex = queries.length
    queries.push(stmt(db, `UPDATE ${column}s SET ${sql} WHERE ${guard} RETURNING ${column}_updated_at AS updatedAt`,
      ...args, ...params))
    if (editId) {
      // A new DELETE key also succeeds against a tombstone, using its original timestamp.
      const accept = deleting ? `${column}_deleted_at IS NOT NULL AND ${activeMember} AND ${unusedEdit}` : 'changes() = 1'
      queries.push(stmt(db, `INSERT INTO timer_edit_receipts (member_id, timer_type, timer_id, edit_id, operation, updated_at)
        SELECT member_id, ?, ${column}_id, ?, ?, ${column}_updated_at FROM ${column}s
        WHERE ${column}_id = ? AND member_id = ? AND ${accept}`,
        kind, editId, operation, timerId, owner, ...deleting ? [owner, ...key] : []))
    }
    if (operation === 'REPLACE') queries.push(insertSteps(db, mutation.body.customTimerSteps, timestamp, '?', timerId))
  }
  const receiptIndex = queries.length
  if (editId) queries.push(stmt(db, `SELECT operation, updated_at AS updatedAt FROM timer_edit_receipts WHERE ${editKey}`, ...key))
  if (error || (editId && !deleting)) queries.push(snapshot(c, kind, timerId, editId))
  const result = await db.batch<Record<string, unknown>>(queries)
  if (editId) {
    const receipt = result[receiptIndex].results[0]
    if (receipt) {
      if (receipt.operation !== operation) fail('TIMER_REQUEST_ID_REUSED')
      return ok({ updatedAt: receipt.updatedAt }, code)
    }
    if (deleting) fail(notFound)
  } else if (!error) {
    if (!result[parentIndex].results.length) fail(notFound)
    return ok(null, code)
  }
  const rows = result[result.length - 1].results as Snapshot[]
  const row = rows[0]
  if (!row || row.owner !== owner) fail(notFound)
  if (row.deletedAt) fail(editId ? 'TIMER_DELETED' : notFound)
  if (editedAt != null && row.clock > editedAt) {
    const current = kind === 'CUSTOM' ? customDetail(rows)
      : { simpleTimerId: row.simpleTimerId, time: row.time, updatedAt: row.updatedAt }
    fail('TIMER_EDIT_CONFLICT', undefined, current)
  }
  if (error) throw error
  fail('MEMBER_NOT_FOUND')
}

async function remove(c: Ctx, kind: Kind, timerId: number) {
  const text = await c.req.text()
  const body = deletion.parse(text ? JSON.parse(text) ?? {} : {})
  return mutate(c, timerId, { kind, operation: 'DELETE', body })
}

export function registerTimers(app: App): void {
  app.get('/api/v1/simple-timers', async c => {
    const simpleTimers = await all(c.env.DB, `SELECT ${simpleFields} FROM simple_timers
      WHERE member_id = ? AND simple_timer_deleted_at IS NULL ORDER BY simple_timer_time, simple_timer_id`, c.var.memberId)
    return ok({ simpleTimerCount: simpleTimers.length, simpleTimers })
  })
  app.post('/api/v1/simple-timers', async c => createTimer(c, simpleCreate.parse(await c.req.json())))
  app.patch('/api/v1/simple-timers/:simpleTimerId', async c => mutate(c, id(c.req.param('simpleTimerId')),
    { kind: 'SIMPLE', operation: 'UPDATE', body: simpleUpdate.parse(await c.req.json()) }))
  app.delete('/api/v1/simple-timers/:simpleTimerId', c => remove(c, 'SIMPLE', id(c.req.param('simpleTimerId'))))

  app.get('/api/v1/custom-timers', async c => {
    const customTimers = await all(c.env.DB, `SELECT ${customFields} FROM custom_timers
      WHERE member_id = ? AND custom_timer_deleted_at IS NULL ORDER BY custom_timer_id`, c.var.memberId)
    return ok({ customTimerCount: customTimers.length, customTimers })
  })
  app.get('/api/v1/custom-timers/:customTimerId', async c => {
    const { results } = await snapshot(c, 'CUSTOM', id(c.req.param('customTimerId'))).all<Snapshot>()
    if (!results.length) fail('CUSTOM_TIMER_NOT_FOUND')
    if (results[0].owner !== c.var.memberId) fail('AUTHORIZATION_DENIED')
    if (results[0].deletedAt) fail('CUSTOM_TIMER_NOT_FOUND')
    return ok(customDetail(results))
  })
  app.post('/api/v1/custom-timers', async c => createTimer(c, customCreate.parse(await c.req.json())))
  app.patch('/api/v1/custom-timers/:customTimerId', async c => mutate(c, id(c.req.param('customTimerId')),
    { kind: 'CUSTOM', operation: 'RENAME', body: customRename.parse(await c.req.json()) }))
  app.put('/api/v1/custom-timers/:customTimerId', async c => mutate(c, id(c.req.param('customTimerId')),
    { kind: 'CUSTOM', operation: 'REPLACE', body: customReplace.parse(await c.req.json()) }))
  app.delete('/api/v1/custom-timers/:customTimerId', c => remove(c, 'CUSTOM', id(c.req.param('customTimerId'))))
}
