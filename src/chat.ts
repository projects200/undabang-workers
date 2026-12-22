import { z } from 'zod'
import { all, fail, id, now, ok, one, run, stmt, uuid, type App, type Bindings, type Ctx } from './core'
import { distanceMeters } from './matching'
import { notifyChat } from './notifications'
import { recordFailure } from './repairs'
import { broadcastLeave } from './chat-socket'

export { broadcastBlock, ChatRoom, upgradeChat } from './chat-socket'

const required = '널이어서는 안됩니다'
const createRequest = z.object({
  receiverId: z.string(required),
  exerciseLocationId: z.int(required),
  requesterLatitude: z.number(required).min(-90, '-90.0 이상이어야 합니다').max(90, '90.0 이하여야 합니다'),
  requesterLongitude: z.number(required).min(-180, '-180.0 이상이어야 합니다').max(180, '180.0 이하여야 합니다'),
})
const contentSize = '크기가 1에서 500 사이여야 합니다'
const messageRequest = z.object({ content: z.string(required).min(1, contentSize).max(500, contentSize) })
const distanceKey = 'EXERCISE_LOCATION_MAX_DISTANCE_METER'
const blocked = `EXISTS (SELECT 1 FROM member_blocks b WHERE b.member_block_deleted_at IS NULL
  AND ((b.blocker_id = me.member_id AND b.blocked_id = peer.member_id)
    OR (b.blocker_id = peer.member_id AND b.blocked_id = me.member_id)))`

const target = `SELECT me.member_nickname AS nickname, loc.latitude, loc.longitude, ${blocked} AS blocked,
    (SELECT policy_value FROM policies WHERE policy_key = '${distanceKey}') AS radius,
    (SELECT a.chatroom_id FROM chatroom_members a JOIN chatroom_members b USING (chatroom_id)
      WHERE a.member_id = me.member_id AND b.member_id = peer.member_id LIMIT 1) AS roomId
  FROM members me JOIN members peer ON peer.member_id = ? AND peer.member_deleted_at IS NULL
  LEFT JOIN exercise_locations loc ON loc.member_id = peer.member_id AND loc.exercise_location_id = ?
    AND loc.exercise_location_deleted_at IS NULL
  WHERE me.member_id = ? AND me.member_deleted_at IS NULL`

// Recheck authorization and the exact location and policy used in the distance calculation inside the batch.
const eligible = `SELECT nickname, roomId FROM (${target})
  WHERE NOT blocked AND latitude = ? AND longitude = ? AND radius = ?`

type Target = { blocked: number; latitude: number | null; longitude: number | null; radius: string | null }

async function createRoom(c: Ctx) {
  const db = c.env.DB
  const me = c.var.memberId
  const request = createRequest.parse(await c.req.json())
  const peer = uuid(request.receiverId)
  if (peer === me) fail('SELF_CHAT_NOT_ALLOWED')
  const params = [peer, request.exerciseLocationId, me]
  const row = await one<Target>(db, target, ...params)
  if (!row) fail('MEMBER_NOT_FOUND')
  if (row.blocked) fail('CHATROOM_CREATE_BLOCKED')
  const { latitude, longitude, radius } = row
  if (latitude === null || longitude === null) fail('EXERCISE_LOCATION_NOT_FOUND')
  if (!radius?.trim() || !Number.isFinite(Number(radius))) fail('POLICY_NOT_FOUND', `요청한 정책 키(${distanceKey})가 존재하지 않습니다.`)
  if (distanceMeters(request.requesterLatitude, request.requesterLongitude, latitude, longitude) > Number(radius)) {
    fail('CHATROOM_CREATE_TOO_FAR_DISTANCE')
  }

  params.push(latitude, longitude, radius)
  // D1 serializes the whole batch. Only the writer that inserted a room may attach the two initial
  // memberships. A scalar MAX is stable across both rows, unlike last_insert_rowid() in a multi-row insert.
  const results = await db.batch([
    stmt(db, `INSERT INTO chatrooms (chatroom_created_at) SELECT ? FROM (${eligible}) WHERE roomId IS NULL`, now(), ...params),
    stmt(db, `INSERT INTO chatroom_members (chatroom_id, member_id, last_read_chat_id)
      SELECT (SELECT MAX(chatroom_id) FROM chatrooms), member_id, -1 FROM members
      WHERE changes() = 1 AND member_id IN (?, ?)`, me, peer),
    stmt(db, `INSERT INTO chats (chatroom_id, chat_content, chat_type)
      SELECT roomId, nickname || ' 님이 채팅방에 입장하였습니다.', 'SYSTEM' FROM (${eligible})
      JOIN chatroom_members ON chatroom_id = roomId WHERE member_id = ? AND chatroom_member_status = 'LEFT'`, ...params, me),
    stmt(db, `UPDATE chatroom_members SET chatroom_member_status = 'ACTIVE'
      WHERE chatroom_id = (SELECT roomId FROM (${eligible})) AND chatroom_member_status = 'LEFT'`, ...params),
    stmt(db, `UPDATE chatrooms SET chatroom_deleted_at = NULL WHERE chatroom_id = (SELECT roomId FROM (${eligible}))
      RETURNING chatroom_id AS chatRoomId`, ...params),
  ])
  const room = results[4].results[0]
  if (!room) fail('CHATROOM_CREATE_BLOCKED')
  return ok(room, 'CREATED', 201)
}

const images = `LEFT JOIN member_pictures mp ON mp.picture_id = m.member_picture_id AND mp.member_id = m.member_id
    AND mp.member_pictures_deleted_at IS NULL
  LEFT JOIN pictures p ON p.picture_id = mp.picture_id AND p.picture_deleted_at IS NULL`

async function rooms(c: Ctx) {
  return ok(await all(c.env.DB, `SELECT m.member_id AS otherMemberId, r.chatroom_id AS chatRoomId,
      m.member_nickname AS otherMemberNickname, mp.member_pictures_url AS otherMemberProfileImageUrl,
      p.picture_url AS otherMemberThumbnailImageUrl, r.last_chat_content AS lastChatContent,
      r.last_chat_received_at AS lastChatReceivedAt,
      (SELECT COUNT(*) FROM chats x WHERE x.chatroom_id = r.chatroom_id
        AND x.chat_id > COALESCE(mine.last_read_chat_id, 0) AND x.chat_type = 'USER'
        AND x.sender_id <> mine.member_id) AS unreadCount
    FROM chatroom_members mine JOIN chatrooms r USING (chatroom_id)
    JOIN chatroom_members other ON other.chatroom_id = r.chatroom_id AND other.member_id <> mine.member_id
    JOIN members m ON m.member_id = other.member_id AND m.member_deleted_at IS NULL ${images}
    WHERE mine.member_id = ? AND mine.chatroom_member_status = 'ACTIVE' AND r.chatroom_deleted_at IS NULL
    ORDER BY r.last_chat_received_at DESC, r.chatroom_id DESC`, c.var.memberId))
}

const membership = `SELECT me.member_id AS memberId, r.chatroom_id AS roomId,
    mine.chatroom_member_status AS status, mine.last_read_chat_id AS lastRead,
    other.chatroom_member_status = 'ACTIVE' AND peer.member_deleted_at IS NULL AS opponentActive,
    ${blocked} AS blockActive
  FROM members me LEFT JOIN chatroom_members mine ON mine.member_id = me.member_id AND mine.chatroom_id = ?
  LEFT JOIN chatrooms r ON r.chatroom_id = mine.chatroom_id AND r.chatroom_deleted_at IS NULL
  LEFT JOIN chatroom_members other ON other.chatroom_id = mine.chatroom_id AND other.member_id <> me.member_id
  LEFT JOIN members peer ON peer.member_id = other.member_id
  WHERE me.member_id = ? AND me.member_deleted_at IS NULL`
const active = `SELECT * FROM (${membership}) WHERE status = 'ACTIVE' AND roomId IS NOT NULL`

type Membership = { status: 'ACTIVE' | 'LEFT' | null; roomId: number | null; opponentActive: number; blockActive: number }

function requireActive(row?: Membership) {
  if (!row) fail('MEMBER_NOT_FOUND')
  if (!row.status) fail('CHATROOM_MEMBERS_NOT_FOUND')
  if (row.status !== 'ACTIVE') fail('CHATROOM_MEMBER_INACTIVE')
  if (row.roomId === null) fail('CHATROOM_NOT_FOUND')
  return { opponentActive: !!row.opponentActive, blockActive: !!row.blockActive }
}

// The room-list and message DTOs intentionally use opposite image column orders in Spring.
const chatProjection = `SELECT x.chat_id AS chatId, m.member_id AS senderId, m.member_nickname AS senderNickname,
    p.picture_url AS senderProfileUrl, mp.member_pictures_url AS senderThumbnailUrl,
    x.chat_content AS chatContent, x.chat_type AS chatType, x.chat_created_at AS sentAt
  FROM chats x LEFT JOIN members m ON m.member_id = x.sender_id AND m.member_deleted_at IS NULL ${images}`

type Chat = { chatId: number; senderId: string | null; senderNickname: string | null; senderProfileUrl: string | null;
  senderThumbnailUrl: string | null; chatContent: string; chatType: 'USER' | 'SYSTEM'; sentAt: string }

async function history(c: Ctx, unread: boolean) {
  const db = c.env.DB
  const roomId = id(c.req.param('chatroomId'))
  const memberId = c.var.memberId
  const cursor = unread ? undefined : c.req.query('prevChatId')
  if (cursor && (!/^-?\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) fail('INVALID_INPUT_VALUE')
  const requested = Number(c.req.query('size'))
  const size = requested > 0 && Number.isInteger(requested) ? Math.min(requested, 2000) : 30
  // Like Spring, /new uses the server-side read cursor, not the optional Android lastMessageId.
  const page = unread ? 'WHERE x.chat_id > COALESCE(viewer.lastRead, -1) ORDER BY x.chat_id'
    : `${cursor ? 'WHERE x.chat_id < ?' : ''} ORDER BY x.chat_id DESC LIMIT ?`
  const params = unread ? [] : cursor ? [Number(cursor), size + 1] : [size + 1]
  const [access, chats] = await db.batch([
    stmt(db, membership, roomId, memberId),
    stmt(db, `${chatProjection} JOIN (${active}) viewer ON viewer.roomId = x.chatroom_id ${page}`, roomId, memberId, ...params),
  ])
  const flags = requireActive(access.results[0] as Membership | undefined)
  const content = chats.results as (Chat & { mine: boolean })[]
  const hasNext = !unread && content.length > size
  if (hasNext) content.pop()
  if (!unread) content.reverse()
  for (const chat of content) chat.mine = chat.senderId === memberId
  const latest = content.at(-1)?.chatId
  if (!cursor && latest !== undefined) {
    // A concurrent send or newer page load must never move the read cursor backwards.
    await run(db, `UPDATE chatroom_members SET last_read_chat_id = ? WHERE chatroom_id = ? AND member_id = ?
      AND chatroom_member_status = 'ACTIVE' AND COALESCE(last_read_chat_id, -1) < ?`, latest, roomId, memberId, latest)
      .catch(() => console.warn('Unable to advance chat read cursor', roomId))
  }
  return ok(unread ? { newChats: content, ...flags } : { content, hasNext, ...flags })
}

export type Session = { roomId: number; memberId: string }

export async function saveMessage(env: Bindings, ctx: Pick<ExecutionContext, 'waitUntil'>, session: Session,
  content: string, broadcast?: (chat: Chat) => void) {
  const { roomId, memberId } = session
  const db = env.DB
  const sentAt = now()
  const batch = [
    stmt(db, `INSERT INTO chats (chatroom_id, sender_id, chat_content, chat_created_at)
      SELECT roomId, memberId, ?, ? FROM (${active}) WHERE opponentActive AND NOT blockActive
      RETURNING chat_id AS chatId`, content, sentAt, roomId, memberId),
    stmt(db, `UPDATE chatroom_members SET last_read_chat_id = last_insert_rowid()
      WHERE changes() = 1 AND chatroom_id = ? AND member_id = ?`, roomId, memberId),
    stmt(db, `UPDATE chatrooms SET last_chat_content = ?, last_chat_received_at = ?
      WHERE changes() = 1 AND chatroom_id = ?`, content, sentAt, roomId),
  ]
  if (broadcast) batch.push(stmt(db, `${chatProjection} WHERE x.chat_id = last_insert_rowid() AND changes() = 1`))
  const result = await db.batch(batch)
  const saved = result[0].results[0] as { chatId: number } | undefined
  if (!saved) {
    const flags = requireActive(await one<Membership>(db, membership, roomId, memberId) ?? undefined)
    if (flags.blockActive) fail('MESSAGE_SEND_BLOCKED')
    fail('CHATROOM_OTHER_MEMBER_INACTIVE')
  }
  ctx.waitUntil(notifyChat(env, roomId, memberId, saved.chatId, content)
    .catch(error => recordFailure(env, 'INTERNAL', 'notification', error)))
  if (broadcast) broadcast(result[3].results[0] as Chat)
  return saved
}

async function leave(c: Ctx) {
  const db = c.env.DB
  const memberId = c.var.memberId
  const roomId = id(c.req.param('chatroomId'))
  const [access, , event] = await db.batch([
    stmt(db, membership, roomId, memberId),
    stmt(db, `UPDATE chatroom_members SET chatroom_member_status = 'LEFT'
      WHERE chatroom_id = ? AND member_id = ? AND chatroom_member_status = 'ACTIVE'
        AND EXISTS (SELECT 1 FROM members WHERE member_id = ? AND member_deleted_at IS NULL)`, roomId, memberId, memberId),
    stmt(db, `INSERT INTO chats (chatroom_id, chat_content, chat_type)
      SELECT ?, member_nickname || ' 님이 채팅방을 나갔습니다.', 'SYSTEM' FROM members
      WHERE changes() = 1 AND member_id = ? RETURNING chat_content AS content`, roomId, memberId),
    stmt(db, `UPDATE chatrooms SET chatroom_deleted_at = ? WHERE changes() = 1 AND chatroom_id = ?
      AND NOT EXISTS (SELECT 1 FROM chatroom_members WHERE chatroom_id = ? AND chatroom_member_status = 'ACTIVE')`,
    now(), roomId, roomId),
    stmt(db, 'DELETE FROM chat_tickets WHERE chatroom_id = ? AND member_id = ?', roomId, memberId),
  ])
  const role = access.results[0] as Membership | undefined
  if (!role) fail('MEMBER_NOT_FOUND')
  if (!role.status) fail('CHATROOM_MEMBERS_NOT_FOUND')
  const system = event.results[0] as { content: string } | undefined
  if (system) c.executionCtx.waitUntil(broadcastLeave(c.env, roomId, memberId, system.content))
  return ok(null, 'DELETED')
}

async function ticket(c: Ctx) {
  const db = c.env.DB
  const roomId = id(c.req.param('chatroomId'))
  const epoch = Date.now()
  const [, created] = await db.batch([
    stmt(db, 'DELETE FROM chat_tickets WHERE expires_at <= ?', epoch),
    stmt(db, `INSERT INTO chat_tickets (ticket, chatroom_id, member_id, expires_at)
      SELECT ?, roomId, memberId, ? FROM (${active}) RETURNING ticket AS chatTicket`,
    crypto.randomUUID(), epoch + 30_000, roomId, c.var.memberId),
  ])
  if (!created.results.length) fail('CHATROOM_MEMBERS_NOT_FOUND')
  return ok(created.results[0], 'CREATED', 201)
}

export function registerChat(app: App): void {
  app.get('/api/v1/chat-rooms', rooms)
  app.post('/api/v1/chat-rooms', createRoom)
  app.delete('/api/v1/chat-rooms/:chatroomId', leave)
  app.post('/api/v1/chat-rooms/:chatroomId/ticket', ticket)
  app.get('/api/v1/chat-rooms/:chatroomId/messages', c => history(c, false))
  app.get('/api/v1/chat-rooms/:chatroomId/messages/new', c => history(c, true))
  app.post('/api/v1/chat-rooms/:chatroomId/messages', async c => {
    const session = { roomId: id(c.req.param('chatroomId')), memberId: c.var.memberId }
    const { content } = messageRequest.parse(await c.req.json())
    return ok(await saveMessage(c.env, c.executionCtx, session, content), 'CREATED', 201)
  })
}
