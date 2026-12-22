import { expect, test } from 'bun:test'
import { now, one, run, stmt } from '../src/core'
import { cleanupPhotos, decreaseScores, registerExercises } from '../src/exercises'
import { fixture, type Payload } from './helpers'

type Created = Payload<{ exerciseId: number; earnedPoints: number }>
type Score = { currentUserScore: number; earnableScoreDates: string[]; validWindow: { startDateTime: string } }
type Photo = { clientImageId: string; pictureId: number }
type Details = { editedAt: number | null; pictureDataList: Photo[] | null }

const path = '/api/v1/exercises'
const record = {
  exerciseTitle: 'Run', exerciseLocation: 'Park', exerciseDetail: '', exercisePersonalType: 'run',
  exerciseStartedAt: '2020-02-29T23:59:59', exerciseEndedAt: '2020-03-01T00:15:00',
}
const keys = Array.from({ length: 10 }, (_, i) => `aaaaaaaa-1111-4222-8333-00000000000${i}`)
function json(body: object, method = 'POST') {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
}

async function setup() {
  const f = fixture(registerExercises)
  const policies = {
    EXERCISE_RECORD_VALIDITY_PERIOD: 3, EXERCISE_RECORD_MAX_PER_DAY: 2,
    EXERCISE_SCORE_MIN_POINTS: 0, EXERCISE_SCORE_MAX_POINTS: 100, POINTS_PER_EXERCISE: 3,
    PENALTY_INACTIVITY_THRESHOLD_DAYS: 7, PENALTY_SCORE_DECREMENT_POINTS: 2,
  }
  await f.db.batch(Object.entries(policies).map(([key, value]) => stmt(f.db,
    `INSERT INTO policies(policy_key,policy_value,policy_unit) VALUES(?,?,'DAYS')
     ON CONFLICT(policy_key) DO UPDATE SET policy_value=excluded.policy_value,policy_unit=excluded.policy_unit`, key, String(value))))
  return f
}

test('later offline clocks win over versions; earlier receipts survive a tombstone', async () => {
  const { request, close } = await setup()
  try {
    const create = { ...record, createRequestId: keys[0], editedAt: 100 }
    const first = await (await request(path, json(create))).json<Created>()
    const url = `${path}/${first.data.exerciseId}`
    const edit = { ...record, editId: keys[1], baseVersion: 0, editedAt: 200 }
    expect((await (await request(url, json(edit, 'PATCH'))).json()).data).toMatchObject({ version: 1 })
    const newer = { ...edit, editId: keys[2], editedAt: 300, exerciseTitle: 'Swim' }
    expect((await (await request(url, json(newer, 'PATCH'))).json()).data).toMatchObject({ version: 2 })
    const conflict = await request(url, json({ ...edit, baseVersion: 2, editId: keys[3] }, 'PATCH'))
    expect(conflict.status).toBe(409)
    expect((await conflict.json()).data).toEqual({ exerciseId: first.data.exerciseId, version: 2 })
    const del = `${url}?editId=${keys[4]}`
    expect((await (await request(del, { method: 'DELETE' })).json()).data).toMatchObject({ version: 3 })
    expect((await (await request(url, json(edit, 'PATCH'))).json()).data).toMatchObject({ version: 1 })
    expect(await (await request(path, json(create))).json()).toEqual(first)
    expect((await request(url, json(newer, 'PATCH'))).status).toBe(200)
    expect((await request(url, json(record, 'PATCH'))).status).toBe(410)
    expect((await (await request(path, json({ ...create, editedAt: 101 }))).json()).code).toBe('EXERCISE_REQUEST_ID_REUSED')
  } finally { close() }
})

test('legacy no-op retains the body clock, changed text resets CAS and validates metadata', async () => {
  const { request, close } = await setup()
  try {
    const created = await (await request(path, json({ ...record, editedAt: 10, createRequestId: keys[0] }))).json<Created>()
    const url = `${path}/${created.data.exerciseId}`
    expect((await (await request(url, json(record, 'PATCH'))).json()).data).toMatchObject({ version: 0 })
    expect((await (await request(url)).json()).data).toMatchObject({ editedAt: 10 })
    await request(url, json({ ...record, exerciseLocation: 'Gym' }, 'PATCH'))
    expect((await (await request(url)).json()).data).toMatchObject({ editedAt: null })
    expect((await request(url, json({ ...record, editedAt: 999, editId: keys[1], baseVersion: 0 }, 'PATCH'))).status).toBe(409)
    for (const editedAt of [0, '100', 1.5, Date.now() + 600_000]) {
      expect((await request(path, json({ ...record, editedAt, createRequestId: keys[2] }))).status).toBe(400)
    }
  } finally { close() }
})

test('a concurrent duplicate scores once and per-day caps respect KST midnight', async () => {
  const { request, db, member, close } = await setup()
  try {
    await run(db, 'UPDATE members SET member_score=95 WHERE member_id=?', member)
    const date = now(Date.now() - 86_400_000).slice(0, 10)
    const active = { ...record, exerciseStartedAt: date + 'T00:00', exerciseEndedAt: date + 'T00:01', createRequestId: keys[0] }
    const [a, b] = await Promise.all([request(path, json(active)), request(path, json(active))])
    const first = await a.json<Created>()
    expect(first.data.earnedPoints).toBe(3)
    expect(await b.json()).toEqual(first)
    expect((await (await request(path, json({ ...active, createRequestId: keys[1] }))).json()).data).toMatchObject({ earnedPoints: 2 })
    await run(db, 'UPDATE members SET member_score=50 WHERE member_id=?', member)
    expect((await (await request(path, json({ ...active, createRequestId: undefined }))).json()).data).toMatchObject({ earnedPoints: 0 })
    const info = (await (await request('/api/v1/scores/expected-points-info')).json<Payload<Score>>()).data
    expect(info.currentUserScore).toBe(50)
    expect(info.earnableScoreDates).not.toContain(date)
    expect(info.validWindow.startDateTime.endsWith('T00:00:00')).toBe(true)
    await request(path, json(record))
    expect((await (await request(`${path}/count?start=2020-02-28&end=2020-03-01`)).json()).data).toEqual([
      { date: '2020-02-28', exerciseCount: 0 }, { date: '2020-02-29', exerciseCount: 1 }, { date: '2020-03-01', exerciseCount: 0 },
    ])
    expect((await (await request(`${path}?date=2020-02-29`)).json<Payload<{ pictureUrl: string[] }[]>>()).data[0].pictureUrl).toEqual([])
  } finally { close() }
})

test('ownership and photo membership are checked before destructive writes', async () => {
  const { db, request, other, close } = await setup()
  try {
    await run(db, `INSERT INTO exercises(exercise_id,member_id,exercise_title,exercise_ended_at)
      VALUES(41,?,'Other','2020-02-01T10:00:00.000')`, other)
    const foreign = `${path}/41`
    expect((await request(foreign)).status).toBe(403)
    expect((await request(foreign, json(record, 'PATCH'))).status).toBe(403)
    expect((await request(foreign, { method: 'DELETE' })).status).toBe(403)
    const mine = (await (await request(path, json(record))).json<Created>()).data.exerciseId
    await run(db, `INSERT INTO pictures(picture_id,picture_url) VALUES(1,'uploads/exercises/one.png'),(2,'uploads/exercises/two.png')`)
    await run(db, 'INSERT INTO exercise_pictures(picture_id,exercise_id) VALUES(1,?),(2,41)', mine)
    expect((await request(`${path}/${mine}/pictures?pictureIds=1&pictureIds=2`, { method: 'DELETE' })).status).toBe(403)
    expect(await one(db, 'SELECT count(*) n FROM pictures WHERE picture_deleted_at IS NULL')).toEqual({ n: 2 })
  } finally { close() }
})

test('missing score policy rolls back a sync creation but permits legacy records without points', async () => {
  const { db, request, close } = await setup()
  try {
    await run(db, `DELETE FROM policies WHERE policy_key='EXERCISE_RECORD_VALIDITY_PERIOD'`)
    const rejected = await request(path, json({ ...record, createRequestId: keys[0] }))
    expect(rejected.status).toBe(500)
    expect(await one(db, 'SELECT count(*) n FROM exercises')).toEqual({ n: 0 })
    const legacy = await request(path, json(record))
    expect((await legacy.json()).data).toMatchObject({ earnedPoints: 0 })
    expect(await one(db, 'SELECT count(*) n FROM exercise_receipts')).toEqual({ n: 0 })
  } finally { close() }
})

test('inactivity ignores deleted records, excludes the cutoff itself and floors scores at zero', async () => {
  const { env, db, member, other, close } = await setup()
  try {
    await run(db, `UPDATE members SET member_score=1, member_created_at='2020-01-01T00:00:00.000'`)
    await run(db, `INSERT INTO exercises(member_id,exercise_title,exercise_started_at,exercise_ended_at,exercise_deleted_at)
      VALUES (?,'A','2020-01-03T00:00:00.000','2020-01-03T01:00:00.000',NULL),
             (?,'B','2020-01-05T00:00:00.000','2020-01-05T01:00:00.000','2020-01-06T00:00:00.000')`, member, other)
    await decreaseScores(env, '2020-01-10')
    expect(await one(db, 'SELECT member_score FROM members WHERE member_id=?', member)).toEqual({ member_score: 1 })
    expect(await one(db, 'SELECT member_score FROM members WHERE member_id=?', other)).toEqual({ member_score: 0 })
  } finally { close() }
})

test('photo mappings replay after normalized deletion, and retry cleanup does not alter the exercise clock', async () => {
  const { db, env, request, close } = await setup()
  try {
    const created = await (await request(path, json({ ...record, editedAt: 10, createRequestId: keys[0] }))).json<Created>()
    const url = `${path}/${created.data.exerciseId}`
    const uploadUrl = `${url}/pictures?uploadRequestId=${keys[1]}&clientImageIds=${keys[2]}&clientImageIds=${keys[3]}`
    const send = (suffix = '') => {
      const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), x => x.charCodeAt(0))
      const body = new FormData()
      for (const name of ['a.png', 'b.png']) body.append('pictures', new File([bytes, suffix], name, { type: 'image/png' }))
      return request(uploadUrl, { method: 'POST', body })
    }
    const upload = await (await send()).json<Payload<{ pictures: Photo[] }>>()
    const [a, b] = upload.data.pictures
    expect([a.clientImageId, b.clientImageId]).toEqual([keys[2], keys[3]])
    expect((await (await send('changed')).json()).code).toBe('EXERCISE_REQUEST_ID_REUSED')
    const deletion = `${url}/pictures?editId=${keys[4]}`
    const remove = (ids: string) => request(`${deletion}&pictureIds=${ids}`, { method: 'DELETE' })
    const original = env.MEDIA.get
    env.MEDIA.get = async () => { throw new Error('temporary unavailability') }
    const deleted = await (await remove(`${b.pictureId},${a.pictureId},${b.pictureId}`)).json()
    env.MEDIA.get = original
    expect(deleted.data).toMatchObject({ version: 2 })
    expect(await (await remove(`${a.pictureId},${b.pictureId}`)).json()).toEqual(deleted)
    expect(await (await send()).json()).toEqual(upload)
    const current = (await (await request(url)).json<Payload<Details>>()).data
    expect(current.pictureDataList).toBeNull()
    expect(current.editedAt).toBe(10)
    expect(await one(db, 'SELECT count(*) n FROM exercise_photo_cleanup WHERE attempts=1')).toEqual({ n: 2 })
    await run(db, `UPDATE exercise_photo_cleanup SET next_attempt_at='2000-01-01T00:00:00.000'`)
    await cleanupPhotos(env)
    expect(await one(db, 'SELECT count(*) n FROM exercise_photo_cleanup')).toEqual({ n: 0 })
  } finally { close() }
})
