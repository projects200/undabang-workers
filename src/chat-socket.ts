import { z } from 'zod'
import { ApiError, id, one, uuid, type Bindings } from './core'
import { errors } from './errors'
import { recordFailure } from './repairs'
import { saveMessage, type Session } from './chat'

const enrolled = `SELECT 1 FROM chatroom_members cm
  JOIN members m ON m.member_id = cm.member_id AND m.member_deleted_at IS NULL
  JOIN chatrooms r ON r.chatroom_id = cm.chatroom_id AND r.chatroom_deleted_at IS NULL
  WHERE cm.chatroom_member_status = 'ACTIVE'`

const ticketFormat = z.uuidv4()

function denied() {
  return new Response(null, { status: 401 })
}

export async function upgradeChat(request: Request, env: Bindings): Promise<Response> {
  if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } })
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return new Response(null, { status: 426, headers: { Upgrade: 'websocket' } })
  }
  const ticket = new URL(request.url).searchParams.get('chatTicket')
  if (!ticket || !ticketFormat.safeParse(ticket).success) return denied()
  const session = await one<Session>(env.DB, `DELETE FROM chat_tickets WHERE ticket = ? AND expires_at > ?
    AND EXISTS (${enrolled} AND cm.chatroom_id = chat_tickets.chatroom_id AND cm.member_id = chat_tickets.member_id)
    RETURNING chatroom_id AS roomId, member_id AS memberId`, ticket.toLowerCase(), Date.now())
  if (!session) return denied()
  // Never forward client-supplied identities, credentials or the ticket to the object.
  return env.CHAT.getByName(String(session.roomId)).fetch('https://chat.internal/connect', {
    headers: { Upgrade: 'websocket', 'X-Room-Id': String(session.roomId), 'X-Member-Id': session.memberId },
  })
}

async function emit(env: Bindings, roomId: number, path: 'leave' | 'block', body?: string) {
  const res = await env.CHAT.getByName(String(roomId)).fetch(`https://chat.internal/${path}`, { method: 'POST', body })
  if (!res.ok) throw new Error('Chat system event delivery failed')
}

export async function broadcastBlock(env: Bindings, blockerId: string, blockedId: string): Promise<void> {
  const pair = await one<{ roomId: number }>(env.DB, `SELECT r.chatroom_id AS roomId
    FROM chatroom_members a JOIN chatroom_members b USING (chatroom_id) JOIN chatrooms r USING (chatroom_id)
    WHERE a.member_id = ? AND b.member_id = ? AND r.chatroom_deleted_at IS NULL LIMIT 1`, blockerId, blockedId)
  if (pair) await emit(env, pair.roomId, 'block')
}

export function broadcastLeave(env: Bindings, roomId: number, memberId: string, content: string) {
  return emit(env, roomId, 'leave', JSON.stringify({ memberId, content }))
}

function success(type: 'TALK' | 'PONG' | 'SYSTEM_BANNED' | 'SYSTEM_LEAVE', message: string | null, data: unknown = null) {
  return JSON.stringify({ succeed: true, type, message, data })
}

function send(ws: WebSocket, message: string) {
  if (ws.readyState !== WebSocket.OPEN) return
  try {
    ws.send(message)
  } catch {
    // A slow or disconnected device must not interrupt delivery to the rest of the room.
    console.warn('Chat socket delivery failed')
  }
}

function error(ws: WebSocket, data: string, message: string | null = null) {
  send(ws, JSON.stringify({ succeed: false, type: 'ERROR', message, data }))
}

const pong = success('PONG', null)
const idleMs = 5 * 60_000
const maxContentError = '메시지는 500자를 초과할 수 없습니다.'
type Attachment = Session & { activeAt: number }

export class ChatRoom implements DurableObject {
  constructor(private readonly state: DurableObjectState, private readonly env: Bindings) {}

  private broadcast(message: string) {
    for (const socket of this.state.getWebSockets()) send(socket, message)
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname
    if (request.method === 'POST' && path === '/block') {
      this.broadcast(success('SYSTEM_BANNED', '차단된 회원과는 대화할 수 없습니다.'))
    } else if (request.method === 'POST' && path === '/leave') {
      const { memberId, content } = await request.json<{ memberId: string; content: string }>()
      this.broadcast(success('SYSTEM_LEAVE', content))
      for (const socket of this.state.getWebSockets(memberId)) socket.close(1000)
    } else if (request.method === 'GET' && path === '/connect' && request.headers.get('Upgrade') === 'websocket') {
      const roomId = id(request.headers.get('X-Room-Id'))
      const memberId = uuid(request.headers.get('X-Member-Id'))
      // A leave may commit between ticket consumption and the request reaching this object's isolate.
      if (!await one(this.env.DB, `${enrolled} AND cm.chatroom_id = ? AND cm.member_id = ?`, roomId, memberId)) return denied()
      const [client, server] = Object.values(new WebSocketPair())
      this.state.acceptWebSocket(server, [memberId])
      server.serializeAttachment({ roomId, memberId, activeAt: Date.now() } satisfies Attachment)
      // Both clients send this exact heartbeat every 30 seconds. Respond without waking the object.
      this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"PING"}', pong))
      if (await this.state.storage.getAlarm() === null) await this.state.storage.setAlarm(Date.now() + idleMs)
      return new Response(null, { status: 101, webSocket: client })
    } else {
      return new Response(null, { status: 404 })
    }
    return new Response(null, { status: 204 })
  }

  async webSocketMessage(ws: WebSocket, payload: string | ArrayBuffer) {
    if (typeof payload !== 'string') return ws.close(1003)
    let request: { type?: unknown; content?: unknown } | null
    try {
      request = JSON.parse(payload)
    } catch {
      return error(ws, errors.INVALID_INPUT_VALUE[2])
    }
    if (request?.type == null) return error(ws, 'WebSocketType이 지정되지 않았습니다.')
    const session = ws.deserializeAttachment() as Attachment | null
    if (!session?.memberId || !session.roomId) return error(ws, errors.INVALID_INPUT_VALUE[2], 'INVALID_INPUT_VALUE')
    session.activeAt = Date.now()
    ws.serializeAttachment(session)
    if (request.type === 'PING') return send(ws, pong)
    const content = request.content
    if (request.type !== 'TALK' || typeof content !== 'string') return error(ws, errors.INVALID_INPUT_VALUE[2])
    if (content.length > 500) return error(ws, maxContentError)

    // D1 is external I/O. Keep sends ordered across that await, without serializing FCM delivery.
    await this.state.blockConcurrencyWhile(async () => {
      try {
        await saveMessage(this.env, this.state, session, content, chat => this.broadcast(success('TALK', null, chat)))
      } catch (e) {
        if (e instanceof ApiError) return error(ws, e.message, e.code)
        this.state.waitUntil(recordFailure(this.env, 'WS', 'chat', e))
        console.error('Chat message processing failed')
        error(ws, '시스템 오류가 발생했습니다.')
      }
    })
  }

  async alarm() {
    const now = Date.now()
    let next = Infinity
    for (const socket of this.state.getWebSockets()) {
      const { activeAt } = socket.deserializeAttachment() as Attachment
      const heartbeat = this.state.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0
      const deadline = Math.max(activeAt, heartbeat) + idleMs
      if (deadline <= now) socket.close(4000, 'Idle timeout')
      else next = Math.min(next, deadline)
    }
    if (Number.isFinite(next)) await this.state.storage.setAlarm(next)
  }

  webSocketClose(ws: WebSocket) {
    if (ws.readyState !== WebSocket.CLOSED) ws.close()
  }

  webSocketError(ws: WebSocket) {
    ws.close(1011)
  }
}
