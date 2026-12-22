import { z } from 'zod'
import { all, fail, id, now, ok, uuid, type App, type Ctx } from './core'
import { exerciseCalendar } from './members-calendar'
import { expected, nextDay, wireTime } from './exercises-score'
import { addPictures, remove } from './exercises-photos'
import { create, mutate, owned, sync, type Body } from './exercises-sync'

export { decreaseScores } from './exercises-score'
export { cleanupPhotos } from './exercises-photos'

const firstDate = '1945-08-15'
const date = z.iso.date()
const localTime = z.iso.datetime({ local: true }).regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?$/)
  .transform(time => time.length === 16 ? time + ':00' : wireTime(time))
const text = z.string().max(255)
const bodySchema = z.object({
  exerciseTitle: text.refine(t => t.trim().length > 0),
  exercisePersonalType: text.nullish(), exerciseLocation: text.nullish(), exerciseDetail: z.string().nullish(),
  exerciseStartedAt: localTime, exerciseEndedAt: localTime,
  editedAt: z.int().positive().nullish(),
})
const createSchema = bodySchema.extend({ createRequestId: z.string().nullish() })
const editSchema = bodySchema.extend({ editId: z.string().nullish(), baseVersion: z.int().nonnegative().nullish() })

function storedTime(time: string) {
  return time.slice(0, 19) + '.' + time.slice(20, 23).padEnd(3, '0')
}

async function save(c: Ctx, exerciseId: number | null) {
  const json: unknown = await c.req.json()
  const body = exerciseId === null ? createSchema.parse(json) : editSchema.parse(json)
  const key = 'createRequestId' in body ? body.createRequestId : 'editId' in body ? body.editId : null
  const requestId = key == null ? null : uuid(key)
  const baseVersion = 'baseVersion' in body ? body.baseVersion ?? null : null
  const { exerciseStartedAt: start, exerciseEndedAt: end, editedAt } = body
  if (start > end || end >= wireTime(now()) || (exerciseId !== null && (requestId == null) !== (baseVersion == null))
    || (editedAt != null && (!requestId || editedAt > Date.now() + 300_000))) fail('INVALID_INPUT_VALUE')
  const fields: Body = [body.exerciseTitle, body.exerciseDetail ?? null, body.exercisePersonalType ?? null,
    body.exerciseLocation ?? null, start, end]
  const fingerprint: unknown[] = exerciseId === null ? [...fields] : [baseVersion, ...fields]
  if (editedAt != null) fingerprint.push(editedAt)
  const s = await sync(exerciseId === null ? 'CREATE' : 'UPDATE', exerciseId, requestId, fingerprint)
  fields[4] = storedTime(start)
  fields[5] = storedTime(end)
  const clock = editedAt ?? null
  if (exerciseId === null) return ok(await create(c, s, fields, clock), 'CREATED', 201)
  const result = await mutate(c, s, async row => {
    const stale = clock !== null && row.edited_at !== null ? clock <= row.edited_at
      : baseVersion !== null && baseVersion !== row.version
    if (stale) fail('EXERCISE_EDIT_CONFLICT', undefined, { exerciseId, version: row.version })
    if (start < firstDate) fail('INVALID_INPUT_VALUE')
    const old: Body = [row.exercise_title, row.exercise_detail, row.exercise_personal_type, row.exercise_location,
      row.exercise_started_at, row.exercise_ended_at]
    const changed = fields.some((v, i) => old[i] !== v)
    if (!changed && clock === null) return { set: 'version=version', values: [] }
    return {
      set: `exercise_title=?,exercise_detail=?,exercise_personal_type=?,exercise_location=?,
        exercise_started_at=?,exercise_ended_at=?,edited_at=?,version=version+1`,
      values: [...fields, clock],
    }
  })
  return ok(result, 'UPDATED')
}

async function list(c: Ctx) {
  const day = date.parse(c.req.query('date'))
  if (day < firstDate || day > now().slice(0, 10)) fail('INVALID_INPUT_VALUE')
  const rows = await all<{ exerciseStartedAt: string; exerciseEndedAt: string; pictureUrl: string }>(c.env.DB, `
    SELECT exercise_id AS exerciseId, exercise_title AS exerciseTitle, exercise_personal_type AS exercisePersonalType,
      exercise_started_at AS exerciseStartedAt, exercise_ended_at AS exerciseEndedAt,
      (SELECT json_group_array(picture_url) FROM (SELECT picture_url FROM exercise_pictures JOIN pictures USING(picture_id)
        WHERE exercise_id=e.exercise_id AND picture_deleted_at IS NULL ORDER BY picture_id)) AS pictureUrl
    FROM exercises e WHERE member_id=? AND exercise_started_at>=? AND exercise_started_at<? AND exercise_deleted_at IS NULL
    ORDER BY exercise_started_at, exercise_id`, c.var.memberId, day, nextDay(day))
  return ok(rows.map(row => ({ ...row, exerciseStartedAt: wireTime(row.exerciseStartedAt),
    exerciseEndedAt: wireTime(row.exerciseEndedAt), pictureUrl: JSON.parse(row.pictureUrl) })))
}

async function detail(c: Ctx, exerciseId: number) {
  const row = await owned(c, exerciseId, true)
  const pictures = await all(c.env.DB, `SELECT picture_id AS pictureId, picture_url AS pictureUrl,
    picture_name AS pictureName, picture_extension AS pictureExtension FROM exercise_pictures JOIN pictures USING(picture_id)
    WHERE exercise_id=? AND picture_deleted_at IS NULL ORDER BY picture_id`, exerciseId)
  return ok({
    exerciseTitle: row.exercise_title, exerciseDetail: row.exercise_detail, exercisePersonalType: row.exercise_personal_type,
    exerciseStartedAt: wireTime(row.exercise_started_at), exerciseEndedAt: wireTime(row.exercise_ended_at),
    exerciseLocation: row.exercise_location, version: row.version, editedAt: row.edited_at,
    pictureDataList: pictures.length ? pictures : null,
  })
}

export function registerExercises(app: App): void {
  const root = '/api/v1/exercises'
  const record = `${root}/:exerciseId`
  app.get('/api/v1/scores/expected-points-info', async c => ok(await expected(c)))
  app.get(`${root}/count`, async c => {
    const start = date.parse(c.req.query('start')), end = date.parse(c.req.query('end'))
    if (start < firstDate || end > now().slice(0, 10)) fail('INVALID_INPUT_VALUE')
    if (start > end) fail('IMPOSSIBLE_INPUT_DATE')
    return ok(await exerciseCalendar(c.env.DB, c.var.memberId, start, end))
  })
  app.get(root, list)
  app.get(record, c => detail(c, id(c.req.param('exerciseId'))))
  app.post(root, c => save(c, null))
  app.patch(record, c => save(c, id(c.req.param('exerciseId'))))
  app.delete(record, async c => ok(await remove(c, id(c.req.param('exerciseId')), false)))
  app.post(`${record}/pictures`, async c => ok(await addPictures(c, id(c.req.param('exerciseId'))), 'CREATED', 201))
  app.delete(`${record}/pictures`, async c => ok(await remove(c, id(c.req.param('exerciseId')), true)))
}
