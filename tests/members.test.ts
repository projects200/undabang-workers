import { expect, test } from 'bun:test'
import { all, now, one, run, stmt } from '../src/core'
import { objectKey } from '../src/media'
import { registerMembers } from '../src/members'
import { fixture, type Payload } from './helpers'

function isolated<T extends { close(): void }>(setup: () => T) {
  return (name: string, body: (f: T) => Promise<void>) => test(name, async () => {
    const f = setup()
    try { await body(f) } finally { f.close() }
  })
}
const memberTest = isolated(() => fixture(registerMembers))

function json(body: object, method = 'POST') {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
}

type Selection = { preferredExerciseId: number; skillLevel: string; daysOfWeek: boolean[]; imageUrl: string | null }
type Preferred = Selection & { exerciseTypeId: number; exerciseName: string }
type Profile = { preferredExercises: (Selection & { name: string })[]; profileImageUrl: string | null }
type PhotoList = { representativeProfileImage: { profileImageId: number } | null; profileImageCount: number; profileImages: unknown[] }

async function response<T = unknown>(request: Promise<Response>, status = 200) {
  const res = await request
  expect(res.status).toBe(status)
  return res.json<Payload<T>>()
}

async function setPolicies(db: D1Database, values: Record<string, string>) {
  await db.batch(Object.entries(values).map(([key, value]) => stmt(db,
    `INSERT INTO policies (policy_key, policy_value) VALUES (?, ?)
     ON CONFLICT(policy_key) DO UPDATE SET policy_value = excluded.policy_value`, key, value)))
}

test('signup trusts the subject, links it once and caps initial timers without matching by email', async () => {
  let subject = '80000000-0000-4000-a000-000000000001'
  const email = 'newmember@example.test'
  const { db, request, close } = fixture(app => {
    app.use('/auth/*', async (c, next) => {
      c.set('subject', subject)
      c.set('memberId', subject)
      c.set('email', email)
      await next()
    })
    registerMembers(app)
  })
  try {
    await setPolicies(db, { SIGNUP_INITIAL_POINTS: '23', SIMPLE_TIMER_INIT_COUNT: '3',
      SIMPLE_TIMER_MAX_COUNT: '2', SIMPLE_TIMER_INIT_VALUES: '55, 25, 90' })
    const status = () => response<{ isRegistered: boolean; memberId: string }>(request('/auth/v1/registration-status'))
    const body = { memberNickname: '신규회원', memberBday: '2000-02-29', memberGender: 'f', memberEmail: 'spoof@example.test' }
    const signUp = (patch = {}) => request('/auth/v1/sign-up', json({ ...body, ...patch }))
    expect((await status()).data).toEqual({ memberId: subject, isRegistered: false })
    expect((await response(signUp({ memberNickname: null }), 400)).data).toEqual({ memberNickname: '닉네임을 설정해주세요' })
    expect((await response(signUp({ memberBday: now().slice(0, 10) }), 400)).code).toBe('MEMBER_BDAY_ERROR')
    expect((await response(signUp({ memberGender: 'x' }), 400)).code).toBe('MEMBER_GENDER_ERROR')
    expect((await response(signUp())).data).toMatchObject({ memberId: subject, memberEmail: email,
      memberNickname: body.memberNickname, memberGender: 'F', memberScore: 23, memberDesc: null })
    expect((await status()).data.isRegistered).toBe(true)
    expect((await response(signUp(), 409)).code).toBe('MEMBER_ID_DUPLICATED')
    expect(await all(db, `SELECT simple_timer_time AS seconds FROM identities JOIN simple_timers USING (member_id)
      WHERE subject = ? ORDER BY simple_timer_id`, subject)).toEqual([{ seconds: 55 }, { seconds: 25 }])
    subject = '80000000-0000-4000-a000-000000000002'
    expect((await status()).data.isRegistered).toBe(false)
    expect((await response(signUp(), 409)).code).toBe('MEMBER_EMAIL_DUPLICATED')
    expect(await one(db, 'SELECT 1 FROM identities WHERE subject = ?', subject)).toBeNull()
  } finally { close() }
})

memberTest('profile preserves enum names and counts distinct days separately from records', async ({ db, member, request }) => {
  await setPolicies(db, { EXERCISE_SCORE_MAX_POINTS: '87', EXERCISE_SCORE_MIN_POINTS: '2' })
  await run(db, 'UPDATE members SET member_score = 41 WHERE member_id = ?', member)
  const today = now().slice(0, 10)
  await run(db, `INSERT INTO exercises (member_id, exercise_title, exercise_started_at, exercise_ended_at, exercise_deleted_at)
    VALUES (?1, 'a', ?2, ?3, NULL), (?1, 'b', ?2, ?3, NULL), (?1, 'c', ?2, ?3, ?3)`,
    member, today + 'T00:00:00.000', today + 'T00:01:00.000')
  const update = { nickname: 'Spring123', gender: 'UNKNOWN', bio: 'hello' }
  expect((await response(request('/api/v1/profile', json(update, 'PUT')))).data).toEqual(update)
  expect((await response(request('/open/v1/nicknames/check?nickname=spring123'))).data).toEqual({ available: false })
  expect((await response(request('/open/v1/nicknames/check?nickname=bad%20input'), 400)).data).toEqual({ nickname: '닉네임은 한글, 영문, 숫자만 사용 가능합니다' })
  expect((await response(request('/api/v1/profile'))).data).toMatchObject({ ...update, yearlyExerciseDays: 1,
    exerciseCountInLast30Days: 2, exerciseScore: 41, preferredExercises: [] })
  expect((await response(request('/api/v1/members/score'))).data).toEqual({ memberId: member,
    memberScore: 41, policyMaxScore: 87, policyMinScore: 2 })
})

memberTest('other calendars include empty days and never reveal blocked or deleted members', async ({ db, member, other, request }) => {
  const profile = `/api/v1/members/${other}/profile`
  const calendar = `/api/v1/members/${other}/calendars?start=2020-02-28&end=2020-03-01`
  await run(db, `INSERT INTO exercises (member_id, exercise_title, exercise_started_at, exercise_ended_at, exercise_deleted_at)
    VALUES (?1, 'run', '2020-02-29T23:59:59.999', '2020-03-01T00:05:00.000', NULL),
      (?1, 'removed', ?3, ?3, ?3), (?2, 'mine', ?3, ?3, NULL)`, other, member, '2020-03-01T12:00:00.000')
  expect((await response(request(calendar))).data).toEqual([
    { date: '2020-02-28', exerciseCount: 0 }, { date: '2020-02-29', exerciseCount: 1 }, { date: '2020-03-01', exerciseCount: 0 },
  ])
  expect((await response(request(`/api/v1/members/${member}/profile`), 400)).code).toBe('MEMBER_SELF_REQUEST_NOT_ALLOWED')
  for (const [from, to] of [[member, other], [other, member]]) {
    await run(db, 'INSERT INTO member_blocks (blocker_id, blocked_id) VALUES (?, ?)', from, to)
    for (const url of [profile, calendar]) expect((await response(request(url), 404)).code).toBe('USER_NOT_FOUND')
    await run(db, 'UPDATE member_blocks SET member_block_deleted_at = ? WHERE blocker_id = ?', now(), from)
    expect((await response<Profile>(request(profile))).data.preferredExercises).toEqual([])
  }
  await run(db, 'UPDATE members SET member_deleted_at = ? WHERE member_id = ?', now(), other)
  expect((await response(request(calendar), 404)).code).toBe('USER_NOT_FOUND')
})

memberTest('preference writes are all-or-nothing and distinguish type IDs from owned row IDs', async ({ db, other, request }) => {
  const path = '/api/v1/preferred-exercises'
  await setPolicies(db, { PREFERRED_EXERCISE_MAX_COUNT: '3' })
  await run(db, `INSERT INTO exercise_types (exercise_id, exercise_name, exercise_selection_count, exercise_type_deleted_at)
    VALUES (10, 'Run', 1, NULL), (20, 'Swim', 3, NULL), (30, 'Old', 4, '2020-01-01T00:00:00.000')`)
  await run(db, 'INSERT INTO preferred_exercises (member_id, exercise_id) VALUES (?, 10)', other)
  expect((await response<{ exerciseId: number }[]>(request('/api/v1/exercise-types'))).data.map(v => v.exerciseId)).toEqual([20, 10])
  const swim = { exerciseTypeId: 20, skillLevel: 'PRO', daysOfWeek: [true, false, false, true, false, false, true] }
  const runRequest = { ...swim, exerciseTypeId: 10 }
  const invalid = { ...swim, exerciseTypeId: 999 }
  expect((await response(request(path, json([swim, invalid])), 404)).code).toBe('PREFERRED_EXERCISE_NOT_FOUND')
  expect((await response(request(path, json([swim, swim])), 400)).code).toBe('PREFERRED_EXERCISE_DUPLICATED_IN_REQUEST')
  const created = await response<Preferred[]>(request(path, json([swim, runRequest])))
  expect(created.code).toBe('CREATED')
  const first = created.data[0].preferredExerciseId
  expect(created.data[0]).toEqual({ ...swim, preferredExerciseId: first, exerciseName: 'Swim', imageUrl: null })
  expect(await one(db, 'SELECT preferred_exercise_date AS mask FROM preferred_exercises WHERE preferred_exercise_id = ?', first)).toEqual({ mask: 73 })
  expect((await response(request(path, json([swim])), 409)).code).toBe('PREFERRED_EXERCISE_DUPLICATED')
  expect((await response(request(path, json([swim, invalid])), 409)).code).toBe('PREFERRED_EXERCISE_MAX_COUNT_VIOLATION')
  const edit = { ...swim, skillLevel: 'ROOKIE' }
  await response(request(path, json([edit, invalid], 'PATCH')), 404)
  await response(request(path, json({ preferredExerciseIds: [first, 1] }, 'DELETE')), 404)
  expect((await response(request(path))).data).toEqual(created.data)
  expect((await response<Preferred[]>(request(path, json([edit], 'PATCH')))).data[0].skillLevel).toBe('ROOKIE')
  expect((await response<Profile>(request('/api/v1/profile'))).data.preferredExercises[0]).toEqual({
    preferredExerciseId: first, name: 'Swim', skillLevel: 'ROOKIE', daysOfWeek: swim.daysOfWeek, imageUrl: null,
  })
  await response(request(path, json({ preferredExerciseIds: [first] }, 'DELETE')))
  expect((await response(request(path))).data).toEqual([created.data[1]])
  expect((await response<Preferred[]>(request(path, json([swim])))).data[0].preferredExerciseId).not.toBe(first)
})

memberTest('only the owner can represent or remove photos; deleting the representative picks the newest live one', async ({ db, env, other, request }) => {
  const path = '/api/v1/profile-pictures'
  await run(db, `INSERT INTO pictures (picture_id, picture_url) VALUES (7, 'uploads/profiles/foreign.png')`)
  await run(db, 'INSERT INTO member_pictures (picture_id, member_id) VALUES (7, ?)', other)
  const select = (id: number) => request(`${path}/${id}/represent`, { method: 'PUT' })
  const remove = (id: number) => request(`${path}/${id}`, { method: 'DELETE' })
  await response(select(7), 403)
  await response(remove(7), 403)
  const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), c => c.charCodeAt(0))
  const add = async (name: string) => {
    const body = new FormData()
    body.append('profilePicture', new File([bytes], name, { type: 'image/png' }))
    return (await response<{ pictureId: number; profileImageUrl: string }>(request(path, { method: 'POST', body }), 201)).data
  }
  const first = await add('first.png')
  const middle = await add('second.png')
  const last = await add('third.png')
  const list = async () => (await response<PhotoList>(request(path))).data
  expect((await list()).representativeProfileImage?.profileImageId).toBe(last.pictureId)
  expect((await response(select(first.pictureId))).data).toEqual({ profileImageId: first.pictureId })
  await response(remove(first.pictureId))
  expect(await env.MEDIA.get(objectKey(first.profileImageUrl))).toBeNull()
  await response(select(first.pictureId), 404)
  expect((await list()).representativeProfileImage?.profileImageId).toBe(last.pictureId)
  await response(remove(middle.pictureId))
  expect((await response<Profile>(request('/api/v1/profile'))).data.profileImageUrl).toBe(last.profileImageUrl)
  await response(remove(last.pictureId))
  expect(await list()).toEqual({ representativeProfileImage: null, profileImageCount: 0, profileImages: [] })
})
