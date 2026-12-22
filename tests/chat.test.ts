import { expect, test } from 'bun:test'
import { z } from 'zod'
import { broadcastBlock, ChatRoom, registerChat, upgradeChat } from '../src/chat'
import { all, one, run, type Bindings } from '../src/core'
import { fixture } from './helpers'

const rooms = '/api/v1/chat-rooms'
interface Fixture {
  db: D1Database
  env: Bindings
  member: string
  other: string
  request(path: string, init?: RequestInit): Promise<Response>
}

function post(payload: unknown) {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
}

async function response(promise: Promise<Response>, status = 200) {
  const response = await promise
  expect(response.status).toBe(status)
  return z.object({ code: z.string(), data: z.unknown() }).parse(await response.json())
}

function chatTest(name: string, body: (f: Fixture) => Promise<void>) {
  test(name, async () => {
    const f = fixture(registerChat)
    try {
      await run(f.db, `INSERT INTO exercise_locations (exercise_location_id, member_id, exercise_location_name,
        exercise_location_address, latitude, longitude) VALUES (31, ?, 'Gym', 'Seoul', 37, 127)`, f.other)
      await body(f)
    } finally {
      f.close()
    }
  })
}

function target(receiverId: string) {
  return { receiverId, exerciseLocationId: 31, requesterLatitude: 37, requesterLongitude: 127 }
}

async function openRoom(f: Fixture) {
  const result = await response(f.request(rooms, post(target(f.other))), 201)
  return z.object({ chatRoomId: z.number() }).parse(result.data).chatRoomId
}

function device(roomId: number, memberId: string, activeAt = Date.now()) {
  const frames: unknown[] = []
  let attachment = { roomId, memberId, activeAt }
  const socket = {
    readyState: 1, closed: 0,
    send(frame: string) { frames.push(JSON.parse(frame)) },
    close(code: number) { socket.closed = code; socket.readyState = 3 },
    serializeAttachment(value: typeof attachment) { attachment = value },
    deserializeAttachment() { return attachment },
  }
  return { memberId, frames, socket, ws: socket as unknown as WebSocket }
}

type Device = { memberId: string; ws: WebSocket; socket: { closed: number } }

function bindRoom(env: Bindings, roomId: number, ...devices: Device[]) {
  const tasks: Promise<unknown>[] = []
  const heartbeats = new Map<WebSocket, Date>()
  const alarms: number[] = []
  const state = {
    waitUntil(task: Promise<unknown>) { tasks.push(task) },
    blockConcurrencyWhile<T>(fn: () => Promise<T>) { return fn() },
    getWebSockets(tag?: string) { return devices.filter(d => !d.socket.closed && (!tag || tag === d.memberId)).map(d => d.ws) },
    getWebSocketAutoResponseTimestamp(ws: WebSocket) { return heartbeats.get(ws) ?? null },
    storage: { async setAlarm(time: number) { alarms.push(time) } },
  } as unknown as DurableObjectState
  const object = new ChatRoom(state, env)
  env.CHAT = {
    getByName(name: string) {
      expect(name).toBe(String(roomId))
      return { fetch: (url: string, init: RequestInit) => object.fetch(new Request(url, init)) }
    },
  } as unknown as DurableObjectNamespace
  return { object, tasks, heartbeats, alarms }
}

chatTest('creation checks the receiver’s live location and both block directions before reusing a room', async f => {
  const create = (overrides: object) => f.request(rooms, post({ ...target(f.other), ...overrides }))
  expect((await response(create({ receiverId: f.member }), 400)).code).toBe('SELF_CHAT_NOT_ALLOWED')
  await response(create({ requesterLatitude: 91 }), 400)
  expect((await response(create({ exerciseLocationId: 32 }), 404)).code).toBe('EXERCISE_LOCATION_NOT_FOUND')
  await run(f.db, `UPDATE policies SET policy_value = '50' WHERE policy_key = 'EXERCISE_LOCATION_MAX_DISTANCE_METER'`)
  expect((await response(create({ requesterLatitude: 37.001 }), 409)).code).toBe('CHATROOM_CREATE_TOO_FAR_DISTANCE')
  const [room, concurrent] = await Promise.all([openRoom(f), openRoom(f)])
  expect(concurrent).toBe(room)
  expect(await all(f.db, 'SELECT chatroom_id FROM chatrooms')).toEqual([{ chatroom_id: room }])
  expect((await response(f.request(`${rooms}/${room}/messages`))).data).toEqual({
    content: [], hasNext: false, opponentActive: true, blockActive: false,
  })
  for (const [from, to] of [[f.other, f.member], [f.member, f.other]]) {
    await run(f.db, 'INSERT INTO member_blocks (blocker_id, blocked_id) VALUES (?, ?)', from, to)
    expect((await response(create({}), 403)).code).toBe('CHATROOM_CREATE_BLOCKED')
    await run(f.db, `UPDATE member_blocks SET member_block_deleted_at = '2026-10-01T00:00:00.000'`)
    expect(await openRoom(f)).toBe(room)
  }
  await run(f.db, `UPDATE exercise_locations SET exercise_location_deleted_at = '2026-10-01T00:00:00.000'`)
  expect((await response(create({}), 404)).code).toBe('EXERCISE_LOCATION_NOT_FOUND')
})

chatTest('cursor pages are chronological; only first-page and new reads consume unread messages', async f => {
  const room = await openRoom(f)
  const messages = `${rooms}/${room}/messages`
  await run(f.db, 'UPDATE chatroom_members SET last_read_chat_id = NULL')
  await run(f.db, `INSERT INTO pictures (picture_id, picture_url) VALUES (7, 'original')`)
  await run(f.db, `INSERT INTO member_pictures (picture_id, member_id, member_pictures_url) VALUES (7, ?, 'member-image')`, f.other)
  await run(f.db, `UPDATE members SET member_picture_id = 7 WHERE member_id = ?`, f.other)
  await run(f.db, `INSERT INTO chats (chat_id, chatroom_id, sender_id, chat_content, chat_type) VALUES
    (1, ?, ?, 'first', 'USER'), (2, ?, NULL, 'joined', 'SYSTEM'), (3, ?, ?, 'mine', 'USER'), (4, ?, ?, 'last', 'USER')`,
  room, f.other, room, room, f.member, room, f.other)
  expect((await response(f.request(`${messages}?prevChatId=4&size=2`))).data).toMatchObject({
    hasNext: true, content: [{ chatId: 2, chatType: 'SYSTEM', senderId: null, mine: false }, { chatId: 3, mine: true }],
  })
  expect((await response(f.request(rooms))).data).toMatchObject([{ unreadCount: 2, otherMemberId: f.other,
    otherMemberProfileImageUrl: 'member-image', otherMemberThumbnailImageUrl: 'original' }])
  expect((await response(f.request(`${messages}?size=2`))).data).toMatchObject({
    hasNext: true, content: [{ chatId: 3 }, { chatId: 4, mine: false, senderProfileUrl: 'original', senderThumbnailUrl: 'member-image' }],
  })
  expect((await response(f.request(`${messages}?prevChatId=3&size=2`))).data).toMatchObject({ hasNext: false })
  expect((await response(f.request(rooms))).data).toMatchObject([{ unreadCount: 0 }])
  await run(f.db, `INSERT INTO chats (chatroom_id, sender_id, chat_content) VALUES (?, ?, 'missed'), (?, ?, 'latest')`, room, f.other, room, f.other)
  expect((await response(f.request(`${messages}/new?lastMessageId=1`))).data).toMatchObject({
    newChats: [{ chatContent: 'missed' }, { chatContent: 'latest' }], opponentActive: true, blockActive: false,
  })
  expect((await response(f.request(`${messages}/new`))).data).toMatchObject({ newChats: [] })
})

chatTest('REST send advances only the sender cursor and cannot send, read, leave or join another room', async f => {
  const room = await openRoom(f)
  const path = `${rooms}/${room}/messages`
  await run(f.db, `INSERT INTO chatrooms (chatroom_id) VALUES (99)`)
  await run(f.db, 'INSERT INTO chatroom_members (chatroom_id, member_id) VALUES (99, ?)', f.other)
  for (const [suffix, init] of [['/messages', undefined], ['/messages/new', undefined], ['/messages', post({ content: 'x' })],
    ['/ticket', { method: 'POST' }], ['', { method: 'DELETE' }]] as const) {
    expect((await response(f.request(`${rooms}/99${suffix}`, init), 404)).code).toBe('CHATROOM_MEMBERS_NOT_FOUND')
  }
  const content = '가'.repeat(500)
  await response(f.request(path, post({ content: '' })), 400)
  await response(f.request(path, post({ content: content + 'x' })), 400)
  const sent = await response(f.request(path, post({ content })), 201)
  const { chatId } = z.object({ chatId: z.number() }).parse(sent.data)
  expect((await response(f.request(rooms))).data).toMatchObject([{ lastChatContent: content, unreadCount: 0 }])
  expect(await all(f.db, 'SELECT member_id, last_read_chat_id FROM chatroom_members WHERE chatroom_id = ? ORDER BY member_id', room))
    .toEqual([{ member_id: f.member, last_read_chat_id: chatId }, { member_id: f.other, last_read_chat_id: -1 }])
  await run(f.db, 'INSERT INTO member_blocks (blocker_id, blocked_id) VALUES (?, ?)', f.other, f.member)
  expect((await response(f.request(path, post({ content: 'denied' })), 403)).code).toBe('MESSAGE_SEND_BLOCKED')
  expect((await response(f.request(`${path}/new`))).data).toEqual({ newChats: [], opponentActive: true, blockActive: true })
  expect(await all(f.db, 'SELECT chat_content FROM chats')).toEqual([{ chat_content: content }])
})

chatTest('leave invalidates tickets, closes only the departing sockets and persists exactly one system event per transition', async f => {
  const room = await openRoom(f)
  const me = device(room, f.member)
  const peer = device(room, f.other)
  bindRoom(f.env, room, me, peer)
  const path = `${rooms}/${room}`
  await response(f.request(`${path}/ticket`, { method: 'POST' }), 201)
  for (let i = 0; i < 2; i++) expect((await response(f.request(path, { method: 'DELETE' }))).code).toBe('DELETED')
  expect(peer.frames).toEqual([{ succeed: true, type: 'SYSTEM_LEAVE', message: 'tester 님이 채팅방을 나갔습니다.', data: null }])
  expect(me.socket.closed).toBe(1000)
  expect(peer.socket.closed).toBe(0)
  expect(await one(f.db, 'SELECT ticket FROM chat_tickets')).toBeNull()
  expect((await response(f.request(rooms))).data).toEqual([])
  expect((await response(f.request(`${path}/messages`), 409)).code).toBe('CHATROOM_MEMBER_INACTIVE')
  expect((await response(f.request(`${path}/ticket`, { method: 'POST' }), 404)).code).toBe('CHATROOM_MEMBERS_NOT_FOUND')
  expect(await openRoom(f)).toBe(room)
  expect((await response(f.request(`${path}/messages/new`))).data).toMatchObject({ newChats: [
    { chatType: 'SYSTEM', chatContent: 'tester 님이 채팅방을 나갔습니다.' },
    { chatType: 'SYSTEM', chatContent: 'tester 님이 채팅방에 입장하였습니다.' },
  ] })
  await run(f.db, `UPDATE chatroom_members SET chatroom_member_status = 'LEFT' WHERE member_id = ?`, f.other)
  expect((await response(f.request(`${path}/messages/new`))).data).toMatchObject({ opponentActive: false })
  expect((await response(f.request(`${path}/messages`, post({ content: 'no' })), 409)).code).toBe('CHATROOM_OTHER_MEMBER_INACTIVE')
  await response(f.request(path, { method: 'DELETE' }))
  expect(await one(f.db, 'SELECT chatroom_id FROM chatrooms WHERE chatroom_deleted_at IS NOT NULL')).toEqual({ chatroom_id: room })
  expect(await openRoom(f)).toBe(room)
  expect((await response(f.request(rooms))).data).toMatchObject([{ chatRoomId: room, unreadCount: 0 }])
})

chatTest('only a live, single-use ticket dispatches an upgrade, and the room rejects a concurrent leave', async f => {
  const room = await openRoom(f)
  const ticket = async () => {
    const created = await response(f.request(`${rooms}/${room}/ticket`, { method: 'POST' }), 201)
    return z.object({ chatTicket: z.uuidv4() }).parse(created.data).chatTicket
  }
  const upgrade = (value: string) => upgradeChat(new Request(`https://chat.invalid/ws/chat?chatTicket=${value}`, {
    headers: { Upgrade: 'websocket', 'X-Member-Id': f.other, 'X-Room-Id': '99' },
  }), f.env)
  const expired = await ticket()
  await run(f.db, 'UPDATE chat_tickets SET expires_at = 0')
  expect((await upgrade(expired)).status).toBe(401)
  const live = await ticket()
  await run(f.db, `UPDATE chatroom_members SET chatroom_member_status = 'LEFT' WHERE member_id = ?`, f.member)
  expect((await upgrade(live)).status).toBe(401)
  await run(f.db, `UPDATE chatroom_members SET chatroom_member_status = 'ACTIVE' WHERE member_id = ?`, f.member)
  const next = await ticket()
  const { object } = bindRoom(f.env, room)
  const dispatched: Request[] = []
  f.env.CHAT = { getByName(name: string) {
    expect(name).toBe(String(room))
    return { async fetch(url: string, init: RequestInit) {
      const request = new Request(url, init)
      dispatched.push(request)
      await run(f.db, `UPDATE chatroom_members SET chatroom_member_status = 'LEFT' WHERE member_id = ?`, f.member)
      return object.fetch(request)
    } }
  } } as unknown as DurableObjectNamespace
  const attempts = await Promise.all([upgrade(next), upgrade(next)])
  expect(attempts.map(r => r.status)).toEqual([401, 401])
  expect(dispatched).toHaveLength(1)
  expect(dispatched[0].headers.get('X-Member-Id')).toBe(f.member)
  expect(dispatched[0].headers.get('X-Room-Id')).toBe(String(room))
  expect(dispatched[0].url).not.toContain(next)
  expect(await one(f.db, 'SELECT ticket FROM chat_tickets WHERE ticket = ?', next)).toBeNull()
})

chatTest('PING and validation errors stay local; TALK and block events reach both devices with server-derived identity', async f => {
  const room = await openRoom(f)
  const me = device(room, f.member)
  const peer = device(room, f.other)
  const { object, tasks } = bindRoom(f.env, room, me, peer)
  const send = (payload: object) => object.webSocketMessage(peer.ws, JSON.stringify(payload))
  await send({ type: 'PING' })
  await send({ type: 'TALK', content: 'x'.repeat(501) })
  await send({ content: 'no type' })
  expect(me.frames).toEqual([])
  expect(peer.frames).toEqual([
    { type: 'PONG', succeed: true, message: null, data: null },
    { type: 'ERROR', succeed: false, message: null, data: '메시지는 500자를 초과할 수 없습니다.' },
    { type: 'ERROR', succeed: false, message: null, data: 'WebSocketType이 지정되지 않았습니다.' },
  ])
  await send({ type: 'TALK', senderId: f.member, roomId: 99, content: 'hello' })
  await Promise.all(tasks)
  expect(me.frames).toEqual([{ succeed: true, type: 'TALK', message: null, data: {
    chatId: expect.any(Number), sentAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}$/),
    senderId: f.other, senderNickname: 'second', senderProfileUrl: null, senderThumbnailUrl: null,
    chatType: 'USER', chatContent: 'hello',
  } }])
  expect(peer.frames.at(-1)).toEqual(me.frames[0])
  expect((await response(f.request(rooms))).data).toMatchObject([{ unreadCount: 1, lastChatContent: 'hello' }])
  await run(f.db, 'INSERT INTO member_blocks (blocker_id, blocked_id) VALUES (?, ?)', f.member, f.other)
  await broadcastBlock(f.env, f.member, f.other)
  expect(me.frames.at(-1)).toEqual({ type: 'SYSTEM_BANNED', succeed: true, message: '차단된 회원과는 대화할 수 없습니다.', data: null })
  await send({ type: 'TALK', content: 'denied' })
  expect(peer.frames.at(-1)).toEqual({ type: 'ERROR', succeed: false, message: 'MESSAGE_SEND_BLOCKED',
    data: '해당 회원님과는 메시지를 주고받을 수 없습니다.' })
  expect(me.frames).toHaveLength(2)
  expect(await all(f.db, 'SELECT chat_content FROM chats')).toEqual([{ chat_content: 'hello' }])
})

chatTest('idle cleanup honors auto-answered heartbeats during hibernation', async f => {
  const room = await openRoom(f)
  const idle = device(room, f.member, 0)
  const online = device(room, f.other, 0)
  const { object, heartbeats, alarms } = bindRoom(f.env, room, idle, online)
  heartbeats.set(online.ws, new Date())
  await object.alarm()
  expect(idle.socket.closed).toBe(4000)
  expect(online.socket.closed).toBe(0)
  expect(alarms[0]).toBeGreaterThan(Date.now())
})
