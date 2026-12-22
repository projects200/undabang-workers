import { z } from 'zod'
import { all, fail, now, ok, run, stmt, type App, type Ctx } from './core'
import { memberBody } from './members-validation'

const requestList = z.array(z.object({
  exerciseTypeId: z.int().positive(),
  skillLevel: z.enum(['BEGINNER', 'ROOKIE', 'INTERMEDIATE', 'ADVANCED', 'SKILLED', 'PRO']),
  daysOfWeek: z.array(z.boolean()).length(7).transform(days =>
    days.reduce((mask, selected, day) => selected ? mask | (1 << day) : mask, 0)),
}))
const deleteRequest = z.object({
  preferredExerciseIds: z.array(z.int().positive(), { error: '삭제할 운동 ID 목록은 필수입니다.' })
    .min(1, '크기가 1에서 5 사이여야 합니다').max(5, '크기가 1에서 5 사이여야 합니다'),
})

export type Preference = {
  preferredExerciseId: number
  exerciseTypeId: number
  exerciseName: string
  skillLevel: string
  dayMask: number
  imageUrl: string | null
}

export function preferenceQuery(db: D1Database, memberId: string) {
  return stmt(db, `SELECT pe.preferred_exercise_id AS preferredExerciseId, pe.exercise_id AS exerciseTypeId,
      et.exercise_name AS exerciseName, pe.preferred_exercise_skill_level AS skillLevel,
      pe.preferred_exercise_date AS dayMask, et.exercise_type_image_url AS imageUrl
    FROM preferred_exercises pe JOIN exercise_types et ON et.exercise_id = pe.exercise_id
    WHERE pe.member_id = ? AND pe.preferred_exercise_deleted_at IS NULL
    ORDER BY pe.preferred_exercise_id`, memberId)
}

function daysOfWeek(mask: number) {
  return Array.from({ length: 7 }, (_, day) => Boolean(mask & (1 << day)))
}

function myPreference({ dayMask, ...fields }: Preference) {
  return { ...fields, daysOfWeek: daysOfWeek(dayMask) }
}

export function profilePreference(row: Preference) {
  return {
    preferredExerciseId: row.preferredExerciseId, name: row.exerciseName, skillLevel: row.skillLevel,
    daysOfWeek: daysOfWeek(row.dayMask), imageUrl: row.imageUrl,
  }
}

// JSON keeps bulk edits below D1's binding limit. Check the entire set inside each write,
// so overlapping requests cannot exceed the policy, duplicate a type, or edit only a subset.
const activeOwner = `EXISTS (SELECT 1 FROM members WHERE member_id = ?1 AND member_deleted_at IS NULL)`
const owned = `member_id = ?1 AND preferred_exercise_deleted_at IS NULL`
const requestedTypes = `SELECT json_extract(value, '$.exerciseTypeId') FROM json_each(?2)`
const maxCount = `SELECT policy_value FROM policies WHERE policy_key = 'PREFERRED_EXERCISE_MAX_COUNT'`

async function savePreferences(c: Ctx, create: boolean) {
  const requests = await memberBody(c, requestList, false)
  const code = create ? 'CREATED' : 'UPDATED'
  if (!requests.length) return ok([], code)
  const db = c.env.DB
  const owner = c.var.memberId
  // Repeated PATCH entries refer to the same entity: the last edit wins in all response rows.
  const payload = JSON.stringify(create ? requests : [...new Map(requests.map(r => [r.exerciseTypeId, r])).values()])
  const write = create
    ? stmt(db, `INSERT INTO preferred_exercises
        (member_id, exercise_id, preferred_exercise_skill_level, preferred_exercise_date)
      SELECT ?1, json_extract(value, '$.exerciseTypeId'), json_extract(value, '$.skillLevel'),
          json_extract(value, '$.daysOfWeek') FROM json_each(?2)
      WHERE ${activeOwner}
        AND (SELECT count(*) FROM preferred_exercises WHERE ${owned}) + json_array_length(?2)
          <= CAST((${maxCount}) AS INTEGER)
        AND NOT EXISTS (SELECT 1 FROM preferred_exercises WHERE ${owned} AND exercise_id IN (${requestedTypes}))
        AND (SELECT count(*) FROM exercise_types WHERE exercise_type_deleted_at IS NULL
          AND exercise_id IN (${requestedTypes})) = json_array_length(?2)
      ORDER BY key`, owner, payload)
    : stmt(db, `UPDATE preferred_exercises SET
        preferred_exercise_skill_level = json_extract(r.value, '$.skillLevel'),
        preferred_exercise_date = json_extract(r.value, '$.daysOfWeek'), preferred_exercise_updated_at = ?3
      FROM json_each(?2) r WHERE ${owned} AND ${activeOwner}
        AND exercise_id = json_extract(r.value, '$.exerciseTypeId')
        AND (SELECT count(*) FROM preferred_exercises WHERE ${owned} AND exercise_id IN (${requestedTypes}))
          = json_array_length(?2)`, owner, payload, now())
  const statements = [write, preferenceQuery(db, owner)]
  if (create) statements.push(stmt(db, maxCount))
  const [result, current, policy] = await db.batch(statements)
  const byType = new Map((current.results as Preference[]).map(row => [row.exerciseTypeId, row]))
  if (!result.meta.changes) {
    if (create) {
      const max = (policy.results[0] as { policy_value: string } | undefined)?.policy_value
      if (max == null || !Number.isSafeInteger(Number(max))) fail('POLICY_NOT_FOUND')
      if (byType.size + requests.length > Number(max)) fail('PREFERRED_EXERCISE_MAX_COUNT_VIOLATION')
      const seen = new Set<number>()
      for (const { exerciseTypeId } of requests) {
        if (seen.has(exerciseTypeId)) fail('PREFERRED_EXERCISE_DUPLICATED_IN_REQUEST')
        if (byType.has(exerciseTypeId)) fail('PREFERRED_EXERCISE_DUPLICATED')
        seen.add(exerciseTypeId)
      }
    }
    fail('PREFERRED_EXERCISE_NOT_FOUND')
  }
  return ok(requests.map(r => myPreference(byType.get(r.exerciseTypeId)!)), code)
}

export function registerPreferences(app: App): void {
  app.get('/api/v1/exercise-types', async c => ok(await all(c.env.DB, `
    SELECT exercise_id AS exerciseId, exercise_name AS exerciseName, exercise_type_image_url AS imageUrl
    FROM exercise_types WHERE exercise_type_deleted_at IS NULL ORDER BY exercise_selection_count DESC, exercise_id`)))

  app.get('/api/v1/preferred-exercises', async c => {
    const { results } = await preferenceQuery(c.env.DB, c.var.memberId).all<Preference>()
    return ok(results.map(myPreference))
  })
  app.post('/api/v1/preferred-exercises', c => savePreferences(c, true))
  app.patch('/api/v1/preferred-exercises', c => savePreferences(c, false))
  app.delete('/api/v1/preferred-exercises', async c => {
    const { preferredExerciseIds } = await memberBody(c, deleteRequest)
    const selected = `${owned} AND preferred_exercise_id IN (SELECT value FROM json_each(?2))`
    const result = await run(c.env.DB, `UPDATE preferred_exercises SET preferred_exercise_deleted_at = ?3
      WHERE ${selected} AND ${activeOwner}
        AND (SELECT count(*) FROM preferred_exercises WHERE ${selected}) = json_array_length(?2)`,
      c.var.memberId, JSON.stringify(preferredExerciseIds), now())
    if (!result.meta.changes) fail('PREFERRED_EXERCISE_NOT_FOUND')
    return ok(null, 'DELETED')
  })
}
