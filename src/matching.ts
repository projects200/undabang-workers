import { z } from 'zod'
import { broadcastBlock } from './chat'
import { all, fail, id, now, ok, one, run, uuid, type App, type Ctx } from './core'
import { profilePreference, type Preference } from './members-preferences'

const radians = Math.PI / 180

export function distanceMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dy = Math.sin((lat2 - lat1) * radians / 2)
  const dx = Math.sin((lng2 - lng1) * radians / 2)
  const h = Math.min(1, dy * dy + Math.cos(lat1 * radians) * Math.cos(lat2 * radians) * dx * dx)
  return 2 * 6_371_000 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h))
}

function coordinate(limit: number, required = '널이어서는 안됩니다') {
  return z.preprocess(value => {
    if (typeof value !== 'string') return value
    const text = value.trim()
    return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text) ? Number(text) : undefined
  }, z.number(required).min(-limit, `-${limit}.0 이상이어야 합니다`).max(limit, `${limit}.0 이하여야 합니다`))
}

const viewport = z.object({
  leftTopLatitude: coordinate(90, '좌상단 위도는 필수입니다.'),
  leftTopLongitude: coordinate(180, '좌상단 경도는 필수입니다.'),
  rightBottomLatitude: coordinate(90, '우하단 위도는 필수입니다.'),
  rightBottomLongitude: coordinate(180, '우하단 경도는 필수입니다.'),
})
const nameSize = '운동 장소명은 최대 100글자 입력 가능합니다.'
const addressSize = '도로명/지번 주소는 최대 255자까지 입력 가능합니다.'
const createLocation = z.object({
  name: z.string('널이어서는 안됩니다').min(1, nameSize).max(100, nameSize),
  address: z.string('널이어서는 안됩니다').min(1, addressSize).max(255, addressSize),
  latitude: coordinate(90),
  longitude: coordinate(180),
})
const notBlank = '공백일 수 없습니다'
const renameLocation = z.object({ exerciseLocationName: z.string(notBlank).regex(/\S/, notBlank).max(100, nameSize) })

const pictureJoins = `
  LEFT JOIN member_pictures mp ON mp.picture_id = m.member_picture_id AND mp.member_id = m.member_id
    AND mp.member_pictures_deleted_at IS NULL
  LEFT JOIN pictures p ON p.picture_id = mp.picture_id AND p.picture_deleted_at IS NULL`

async function nearbyMembers(c: Ctx) {
  const bounds = viewport.parse(c.req.query())
  const { memberId } = c.var
  // Aggregate the two collections separately so each location and preference occurs exactly once.
  const rows = await all<{ locations: string; preferredExercises: string }>(c.env.DB, `
    WITH visible AS (
      SELECT l.member_id, min(l.exercise_location_id) AS first_location,
        json_group_array(json_object('exerciseLocationId', l.exercise_location_id,
          'exerciseLocationName', l.exercise_location_name, 'latitude', l.latitude, 'longitude', l.longitude)) AS locations
      FROM exercise_locations l
      WHERE l.exercise_location_deleted_at IS NULL AND l.member_id <> ?
        AND l.latitude BETWEEN ? AND ? AND l.longitude BETWEEN ? AND ?
        AND NOT EXISTS (SELECT 1 FROM member_blocks b WHERE b.member_block_deleted_at IS NULL
          AND ((b.blocker_id = ? AND b.blocked_id = l.member_id) OR (b.blocker_id = l.member_id AND b.blocked_id = ?)))
      GROUP BY l.member_id
    )
    SELECT m.member_id AS memberId, p.picture_url AS profileThumbnailUrl, mp.member_pictures_url AS profileImageUrl,
      m.member_nickname AS nickname, m.member_bday AS birthDate, m.member_score AS memberScore,
      CASE m.member_gender WHEN 'M' THEN 'MALE' WHEN 'F' THEN 'FEMALE' WHEN 'U' THEN 'UNKNOWN' END AS gender,
      v.locations,
      (SELECT json_group_array(json_object('preferredExerciseId', pe.preferred_exercise_id,
          'exerciseTypeId', pe.exercise_id, 'exerciseName', et.exercise_name, 'skillLevel', pe.preferred_exercise_skill_level,
          'dayMask', pe.preferred_exercise_date, 'imageUrl', et.exercise_type_image_url))
        FROM preferred_exercises pe JOIN exercise_types et ON et.exercise_id = pe.exercise_id
        WHERE pe.member_id = m.member_id AND pe.preferred_exercise_deleted_at IS NULL) AS preferredExercises
    FROM visible v JOIN members m ON m.member_id = v.member_id ${pictureJoins}
    WHERE m.member_deleted_at IS NULL ORDER BY v.first_location`,
  memberId, bounds.rightBottomLatitude, bounds.leftTopLatitude, bounds.leftTopLongitude, bounds.rightBottomLongitude,
  memberId, memberId)

  return ok(rows.map(row => {
    const preferences: Preference[] = JSON.parse(row.preferredExercises)
    return { ...row, locations: JSON.parse(row.locations), preferredExercises: preferences.map(profilePreference) }
  }))
}

// Only needed when an owner-guarded mutation affected no rows.
async function checkOwner(c: Ctx, resource: 'exercise_location' | 'open_chatroom', resourceId: number) {
  const row = await one<{ member_id: string }>(c.env.DB, `SELECT member_id FROM ${resource}s
    WHERE ${resource}_id = ? AND ${resource}_deleted_at IS NULL`, resourceId)
  if (!row) fail(resource === 'exercise_location' ? 'EXERCISE_LOCATION_NOT_FOUND' : 'OPEN_CHAT_ROOM_NOT_FOUND')
  if (row.member_id !== c.var.memberId) fail('AUTHORIZATION_DENIED')
}

function registerLocations(app: App) {
  app.get('/api/v1/members', nearbyMembers)

  app.get('/api/v1/exercise-locations', async c => ok(await all(c.env.DB, `
    SELECT exercise_location_id AS id, exercise_location_name AS name, exercise_location_address AS address,
      latitude, longitude FROM exercise_locations
    WHERE member_id = ? AND exercise_location_deleted_at IS NULL ORDER BY exercise_location_id`, c.var.memberId)))

  app.post('/api/v1/exercise-locations', async c => {
    const { memberId } = c.var
    const { name, address, latitude, longitude } = createLocation.parse(await c.req.json())
    const result = await one(c.env.DB, `
      INSERT INTO exercise_locations(member_id, exercise_location_name, exercise_location_address, latitude, longitude)
      SELECT ?, ?, ?, ?, ? FROM policies policy
      LEFT JOIN exercise_locations l ON l.member_id = ? AND l.exercise_location_deleted_at IS NULL
      WHERE policy.policy_key = 'EXERCISE_LOCATION_MAX_COUNT'
      GROUP BY policy.policy_id
      HAVING count(l.exercise_location_id) < CAST(policy.policy_value AS INTEGER)
        AND count(*) FILTER (WHERE l.exercise_location_name = ?) = 0
      RETURNING exercise_location_id AS exerciseLocationId`, memberId, name, address, latitude, longitude, memberId, name)
    if (!result) {
      const reason = await one<{ duplicate: number; configured: number }>(c.env.DB, `
        SELECT EXISTS(SELECT 1 FROM exercise_locations WHERE member_id = ? AND exercise_location_name = ?
          AND exercise_location_deleted_at IS NULL) AS duplicate,
          EXISTS(SELECT 1 FROM policies WHERE policy_key = 'EXERCISE_LOCATION_MAX_COUNT') AS configured`, memberId, name)
      if (reason?.duplicate) fail('EXERCISE_LOCATION_NAME_DUPLICATED')
      if (!reason?.configured) fail('POLICY_NOT_FOUND', '요청한 정책 키(EXERCISE_LOCATION_MAX_COUNT)가 존재하지 않습니다.')
      fail('EXERCISE_LOCATION_MAX_COUNT_VIOLATION')
    }
    return ok(result, 'CREATED', 201)
  })

  app.patch('/api/v1/exercise-locations/:locationId', async c => {
    const locationId = id(c.req.param('locationId'))
    const { exerciseLocationName: name } = renameLocation.parse(await c.req.json())
    const result = await one(c.env.DB, `
      UPDATE exercise_locations SET exercise_location_name = ?, exercise_location_updated_at = ?
      WHERE exercise_location_id = ? AND member_id = ? AND exercise_location_deleted_at IS NULL
        AND (exercise_location_name COLLATE BINARY = ? OR NOT EXISTS (
          SELECT 1 FROM exercise_locations WHERE member_id = ? AND exercise_location_name = ?
            AND exercise_location_deleted_at IS NULL))
      RETURNING exercise_location_id AS id`, name, now(), locationId, c.var.memberId, name, c.var.memberId, name)
    if (!result) {
      await checkOwner(c, 'exercise_location', locationId)
      fail('EXERCISE_LOCATION_NAME_DUPLICATED')
    }
    return ok(result, 'UPDATED')
  })

  app.delete('/api/v1/exercise-locations/:locationId', async c => {
    const locationId = id(c.req.param('locationId'))
    const result = await run(c.env.DB, `UPDATE exercise_locations SET exercise_location_deleted_at = ?
      WHERE exercise_location_id = ? AND member_id = ? AND exercise_location_deleted_at IS NULL`, now(), locationId, c.var.memberId)
    if (!result.meta.changes) await checkOwner(c, 'exercise_location', locationId)
    return ok(null, 'DELETED')
  })
}

async function requireMember(db: D1Database, memberId: string) {
  if (!await one(db, 'SELECT 1 FROM members WHERE member_id = ? AND member_deleted_at IS NULL', memberId)) {
    fail('MEMBER_NOT_FOUND')
  }
}

function registerBlocks(app: App) {
  app.get('/api/v1/members/blocks', async c => ok(await all(c.env.DB, `
    SELECT b.member_block_id AS memberBlockId, m.member_id AS memberId, m.member_nickname AS nickname,
      mp.member_pictures_url AS profileImageUrl, p.picture_url AS thumbnailImageUrl, b.member_block_created_at AS blockedAt
    FROM member_blocks b JOIN members m ON m.member_id = b.blocked_id ${pictureJoins}
    WHERE b.blocker_id = ? AND b.member_block_deleted_at IS NULL AND m.member_deleted_at IS NULL
    ORDER BY b.member_block_created_at DESC, b.member_block_id DESC`, c.var.memberId)))

  app.post('/api/v1/members/:memberId/block', async c => {
    const blockedMemberId = uuid(c.req.param('memberId'))
    if (blockedMemberId === c.var.memberId) fail('MEMBER_SELF_REQUEST_NOT_ALLOWED')
    const result = await one(c.env.DB, `
      INSERT INTO member_blocks(blocker_id, blocked_id)
      SELECT ?, member_id FROM members WHERE member_id = ? AND member_deleted_at IS NULL
      ON CONFLICT(blocker_id, blocked_id) DO UPDATE SET member_block_deleted_at = NULL
      WHERE member_block_deleted_at IS NOT NULL
      RETURNING member_block_id AS memberBlockId`, c.var.memberId, blockedMemberId)
    if (!result) {
      await requireMember(c.env.DB, blockedMemberId)
      fail('MEMBER_BLOCK_DUPLICATED')
    }
    c.executionCtx.waitUntil(broadcastBlock(c.env, c.var.memberId, blockedMemberId))
    return ok(result, 'CREATED', 201)
  })

  app.delete('/api/v1/members/:memberId/block', async c => {
    const blockedMemberId = uuid(c.req.param('memberId'))
    if (blockedMemberId === c.var.memberId) fail('MEMBER_SELF_REQUEST_NOT_ALLOWED')
    const result = await run(c.env.DB, `UPDATE member_blocks SET member_block_deleted_at = ?
      WHERE blocker_id = ? AND blocked_id = ? AND member_block_deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM members WHERE member_id = blocked_id AND member_deleted_at IS NULL)`,
    now(), c.var.memberId, blockedMemberId)
    if (!result.meta.changes) {
      await requireMember(c.env.DB, blockedMemberId)
      fail('MEMBER_BLOCK_NOT_FOUND')
    }
    return ok(null, 'DELETED')
  })
}

const urlRequired = '오픈채팅 URL을 입력해주세요.'
const urlFormat = '유효하지 않은 카카오 오픈채팅 URL 형식입니다.'
const openChat = z.object({
  openChatroomUrl: z.string(urlRequired).refine(text => text.trim() !== '', { message: urlRequired, abort: true })
    .regex(/^https?:\/\/open\.kakao\.com\/o\/[a-zA-Z0-9]+$/, urlFormat)
    .transform(text => text.replace(/^http:/, 'https:')).pipe(z.string().max(255, urlFormat)),
})

async function readOpenChatUrl(c: Ctx) {
  // Android sends a JSON string; the Spring request DTO uses an object.
  const body = await c.req.json<unknown>()
  return openChat.parse(typeof body === 'string' ? { openChatroomUrl: body } : body).openChatroomUrl
}

async function getOpenChat(db: D1Database, memberId: string) {
  const room = await one<{ openChatroomId: number; openChatroomUrl: string }>(db, `
    SELECT o.open_chatroom_id AS openChatroomId, o.open_chatroom_url AS openChatroomUrl
    FROM open_chatrooms o JOIN members m ON m.member_id = o.member_id
    WHERE o.member_id = ? AND o.open_chatroom_deleted_at IS NULL AND m.member_deleted_at IS NULL`, memberId)
  if (!room) {
    await requireMember(db, memberId)
    fail('OPEN_CHAT_ROOM_NOT_FOUND')
  }
  return room
}

function registerOpenChats(app: App) {
  app.get('/api/v1/open-chats', async c => ok(await getOpenChat(c.env.DB, c.var.memberId)))

  app.get('/api/v1/members/:memberId/open-chat', async c => {
    const memberId = uuid(c.req.param('memberId'))
    const { openChatroomUrl } = await getOpenChat(c.env.DB, memberId)
    if (memberId === c.var.memberId) fail('MEMBER_SELF_REQUEST_NOT_ALLOWED')
    c.executionCtx.waitUntil(run(c.env.DB, 'INSERT INTO matches(requester_id, receiver_id) VALUES (?, ?)', c.var.memberId, memberId))
    return ok({ openChatroomUrl })
  })

  app.post('/api/v1/open-chats', async c => {
    const url = await readOpenChatUrl(c)
    const result = await one(c.env.DB, `INSERT INTO open_chatrooms(member_id, open_chatroom_url) VALUES (?, ?)
      ON CONFLICT DO NOTHING RETURNING open_chatroom_id AS openChatroomId`, c.var.memberId, url)
    if (!result) {
      if (await one(c.env.DB, 'SELECT 1 FROM open_chatrooms WHERE member_id = ? AND open_chatroom_deleted_at IS NULL', c.var.memberId)) {
        fail('OPEN_CHAT_ROOM_ALREADY_EXIST')
      }
      fail('OPEN_CHAT_ROOM_URL_DUPLICATED')
    }
    return ok(result, 'CREATED', 201)
  })

  app.patch('/api/v1/open-chats/:openChatId', async c => {
    const roomId = id(c.req.param('openChatId'))
    const url = await readOpenChatUrl(c)
    const result = await one(c.env.DB, `UPDATE open_chatrooms SET
        open_chatroom_updated_at = CASE WHEN open_chatroom_url = ? THEN open_chatroom_updated_at ELSE ? END,
        open_chatroom_url = ?
      WHERE open_chatroom_id = ? AND member_id = ? AND open_chatroom_deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM open_chatrooms WHERE open_chatroom_url = ? AND open_chatroom_id <> ?
          AND open_chatroom_deleted_at IS NULL)
      RETURNING open_chatroom_id AS openChatroomId`, url, now(), url, roomId, c.var.memberId, url, roomId)
    if (!result) {
      await checkOwner(c, 'open_chatroom', roomId)
      fail('OPEN_CHAT_ROOM_URL_DUPLICATED')
    }
    return ok(result)
  })

  app.delete('/api/v1/open-chats/:openChatId', async c => {
    const roomId = id(c.req.param('openChatId'))
    const result = await run(c.env.DB, `UPDATE open_chatrooms SET open_chatroom_deleted_at = ?,
        member_id_unique_key = open_chatroom_id, open_chatroom_url_unique_key = open_chatroom_id
      WHERE open_chatroom_id = ? AND member_id = ? AND open_chatroom_deleted_at IS NULL`, now(), roomId, c.var.memberId)
    if (!result.meta.changes) await checkOwner(c, 'open_chatroom', roomId)
    return ok(null, 'DELETED')
  })
}

export function registerMatching(app: App): void {
  registerLocations(app)
  registerBlocks(app)
  registerOpenChats(app)
}
