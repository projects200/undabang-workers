import { expect, test } from 'bun:test'
import { z } from 'zod'
import { one, run } from '../src/core'
import { distanceMeters, registerMatching } from '../src/matching'
import { fixture } from './helpers'

const locations = '/api/v1/exercise-locations'
const chats = '/api/v1/open-chats'
const viewport = '/api/v1/members?leftTopLatitude=38&leftTopLongitude=126&rightBottomLatitude=37&rightBottomLongitude=127'

interface MatchingClient {
  db: D1Database
  member: string
  other: string
  request(path: string, init?: RequestInit): Promise<Response>
}

function matchingTest(name: string, body: (f: MatchingClient) => Promise<void>) {
  test(name, async () => {
    const f = fixture(registerMatching)
    try { await body(f) } finally { f.close() }
  })
}

function json(method: 'POST' | 'PATCH', body: unknown) {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
}

async function response(request: Promise<Response>, status = 200) {
  const res = await request
  expect(res.status).toBe(status)
  return res.json()
}

test('great-circle distance uses metres, including across the dateline and at antipodes', () => {
  expect(distanceMeters(0, 179.99, 0, -179.99)).toBeCloseTo(2223.899, 2)
  expect(distanceMeters(37, 127, -37, -53)).toBeCloseTo(Math.PI * 6_371_000, 0)
})

matchingTest('viewport includes edges without projecting private addresses or multiplying preferences', async ({ db, member, other, request }) => {
  await run(db, `INSERT INTO exercise_locations(exercise_location_id, member_id, exercise_location_name,
      exercise_location_address, latitude, longitude, exercise_location_deleted_at) VALUES
    (1, ?, 'Mine', 'private', 37, 126, NULL), (2, ?, 'West', 'private', 38, 126, NULL),
    (3, ?, 'East', 'private', 37, 127, NULL), (4, ?, 'Outside', 'private', 37, 127.001, NULL),
    (5, ?, 'Removed', 'private', 37, 127, '2026-01-01T01:00:00.000')`, member, other, other, other, other)
  await run(db, `INSERT INTO pictures(picture_id, picture_url) VALUES (1, 'picture')`)
  await run(db, `INSERT INTO member_pictures(picture_id, member_id, member_pictures_url) VALUES (1, ?, 'member-picture')`, other)
  await run(db, `UPDATE members SET member_gender = 'F', member_nickname = 'Map user', member_score = 71,
    member_picture_id = 1, member_bday = '1999-04-01' WHERE member_id = ?`, other)
  await run(db, `INSERT INTO exercise_types(exercise_id, exercise_name) VALUES (1, 'Swimming'), (2, 'Judo')`)
  await run(db, `INSERT INTO preferred_exercises(preferred_exercise_id, member_id, exercise_id,
      preferred_exercise_date, preferred_exercise_skill_level, preferred_exercise_deleted_at)
    VALUES (7, ?, 1, 65, 'ROOKIE', NULL), (8, ?, 2, 2, 'PRO', '2026-01-01T00:00:00.000')`, other, other)
  const result = z.object({ data: z.array(z.looseObject({ locations: z.array(z.unknown()) })) })
    .parse(await response(request(viewport)))
  expect(result.data).toHaveLength(1)
  expect(result.data[0]).toEqual({
    memberId: other, nickname: 'Map user', memberScore: 71, gender: 'FEMALE', birthDate: '1999-04-01',
    profileThumbnailUrl: 'picture', profileImageUrl: 'member-picture',
    locations: expect.arrayContaining([
      { exerciseLocationId: 2, exerciseLocationName: 'West', latitude: 38, longitude: 126 },
      { exerciseLocationId: 3, exerciseLocationName: 'East', latitude: 37, longitude: 127 },
    ]),
    preferredExercises: [{ preferredExerciseId: 7, name: 'Swimming', skillLevel: 'ROOKIE', imageUrl: null,
      daysOfWeek: [true, false, false, false, false, false, true] }],
  })
  expect(result.data[0].locations).toHaveLength(2)
  await run(db, `UPDATE members SET member_deleted_at = '2026-01-10T00:00:00.000' WHERE member_id = ?`, other)
  expect(await response(request(viewport))).toMatchObject({ data: [] })
  await response(request(viewport.replace('=38', '=91')), 400)
  await response(request(viewport.split('&rightBottomLongitude')[0]), 400)
})

matchingTest('location name uniqueness and limit ignore removed rows and mutations enforce ownership', async ({ db, other, request }) => {
  await run(db, `INSERT INTO policies(policy_key, policy_value) VALUES ('EXERCISE_LOCATION_MAX_COUNT', '1')
    ON CONFLICT(policy_key) DO UPDATE SET policy_value = excluded.policy_value`)
  await run(db, `INSERT INTO exercise_locations(exercise_location_id, member_id, exercise_location_name,
    exercise_location_address, latitude, longitude) VALUES (10, ?, 'Park', 'private', 37.4, 126.5)`, other)
  const place = { name: 'Park', address: '서울 강남구', latitude: 37.45, longitude: 127.5 }
  const create = (data: unknown) => request(locations, json('POST', data))
  await response(create({ ...place, latitude: null }), 400)
  await response(create({ ...place, longitude: 181 }), 400)
  const created = z.object({ data: z.object({ exerciseLocationId: z.number() }) }).parse(await response(create(place), 201))
  const id = created.data.exerciseLocationId
  expect(await response(create(place), 409)).toMatchObject({ code: 'EXERCISE_LOCATION_NAME_DUPLICATED' })
  expect(await response(create({ ...place, name: 'Gym' }), 409)).toMatchObject({ code: 'EXERCISE_LOCATION_MAX_COUNT_VIOLATION' })
  const rename = json('PATCH', { exerciseLocationName: 'Gym' })
  await response(request(`${locations}/10`, rename), 403)
  await response(request(`${locations}/10`, { method: 'DELETE' }), 403)
  expect(await response(request(`${locations}/${id}`, rename))).toMatchObject({ code: 'UPDATED', data: { id } })
  expect(await response(request(locations))).toMatchObject({ data: [{ ...place, id, name: 'Gym' }] })
  await response(request(`${locations}/${id}`, { method: 'DELETE' }))
  await response(request(`${locations}/${id}`, rename), 404)
  await response(create({ ...place, name: 'Gym' }), 201)
})

matchingTest('block is directional, hides both members on the map, and reactivation keeps the original ID', async ({ db, member, other, request }) => {
  await run(db, `INSERT INTO exercise_locations(member_id, exercise_location_name, exercise_location_address, latitude, longitude)
    VALUES (?, 'Gym', 'private', 37.2, 126.6)`, other)
  const block = (method: string) => request(`/api/v1/members/${other}/block`, { method })
  await response(request(`/api/v1/members/${member}/block`, { method: 'POST' }), 400)
  const created = z.object({ data: z.object({ memberBlockId: z.number() }) }).parse(await response(block('POST'), 201))
  expect(await response(block('POST'), 409)).toMatchObject({ code: 'MEMBER_BLOCK_DUPLICATED' })
  expect(await response(request(viewport))).toMatchObject({ data: [] })
  expect(await response(request('/api/v1/members/blocks'))).toMatchObject({ data: [{ ...created.data, memberId: other }] })
  await response(block('DELETE'))
  expect(await response(block('DELETE'), 404)).toMatchObject({ code: 'MEMBER_BLOCK_NOT_FOUND' })
  expect(await response(request(viewport))).toMatchObject({ data: [{ memberId: other, preferredExercises: [] }] })
  await run(db, 'INSERT INTO member_blocks(blocker_id, blocked_id) VALUES (?, ?)', other, member)
  expect(await response(request(viewport))).toMatchObject({ data: [] })
  expect(await response(request('/api/v1/members/blocks'))).toMatchObject({ data: [] })
  expect(await response(block('POST'), 201)).toMatchObject({ data: created.data })
})

matchingTest('open chat normalizes both Android and DTO inputs, reserves active URLs, and releases both keys on delete', async ({ db, member, other, request }) => {
  const url = 'https://open.kakao.com/o/AbC123'
  const post = (value: unknown) => request(chats, json('POST', value))
  await response(post({ openChatroomUrl: `${url}?redirect=http://example.org` }), 400)
  const created = z.object({ data: z.object({ openChatroomId: z.number() }) })
    .parse(await response(post(url.replace('https:', 'http:')), 201))
  const path = `${chats}/${created.data.openChatroomId}`
  expect(await response(request(chats))).toMatchObject({ data: { ...created.data, openChatroomUrl: url } })
  expect(await response(post({ openChatroomUrl: url }), 409)).toMatchObject({ code: 'OPEN_CHAT_ROOM_ALREADY_EXIST' })
  await response(request(`/api/v1/members/${member}/open-chat`), 400)
  const otherUrl = `${url}Z`
  await run(db, 'INSERT INTO open_chatrooms(open_chatroom_id, member_id, open_chatroom_url) VALUES (40, ?, ?)', other, otherUrl)
  await response(request(`${chats}/40`, { method: 'DELETE' }), 403)
  await response(request(`${chats}/40`, json('PATCH', { openChatroomUrl: url })), 403)
  expect(await response(request(path, json('PATCH', otherUrl)), 409)).toMatchObject({ code: 'OPEN_CHAT_ROOM_URL_DUPLICATED' })
  expect(await response(request(path, json('PATCH', { openChatroomUrl: `${url}x` })))).toMatchObject({ code: 'SUCCESS', data: created.data })
  await response(request(path, { method: 'DELETE' }))
  await response(request(chats), 404)
  expect(await response(post(otherUrl), 409)).toMatchObject({ code: 'OPEN_CHAT_ROOM_URL_DUPLICATED' })
  await response(post({ openChatroomUrl: `${url}x` }), 201)
  const peer = await response(request(`/api/v1/members/${other}/open-chat`))
  expect(peer).toEqual(expect.objectContaining({ data: { openChatroomUrl: otherUrl } }))
  expect(await one(db, 'SELECT requester_id, receiver_id, match_status FROM matches')).toEqual({
    requester_id: member, receiver_id: other, match_status: 'PENDING',
  })
})
