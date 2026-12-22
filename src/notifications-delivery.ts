import { importPKCS8, SignJWT } from 'jose'
import { all, fail, now, one, run, type Bindings } from './core'
import { recordFailure } from './repairs';

type Chat = { kind: 'chat'; roomId: number; senderId: string; chatId: number; content: string }
type Notification = { title?: string; body: string; image?: string }
type Reminder = { kind: 'reminder'; cutoff: string; notification: Notification }
type Job = Chat | Reminder
type Device = { id: number; owner: string; activated: string }
type Recipient = Device & { token: string; nickname?: string }
type Delivery = { job: Job; cursor: number | null; retry?: { devices: Device[]; attempt: number } }

// One OAuth exchange and one HTTP v1 request per token. Leave room for the
// caller's own DB operations, the continuation and a single cleanup query.
const pageSize = 24
const oauthUrl = 'https://oauth2.googleapis.com/token'

export async function reminderJob(db: D1Database, date: string): Promise<Reminder | null> {
  const message = await one<{ title: string | null; body: string; image: string | null; days: string | null }>(db, `
    SELECT m.message_title AS title, m.message_body AS body, m.message_image_url AS image,
      (SELECT policy_value FROM policies WHERE policy_key = 'PENALTY_INACTIVITY_THRESHOLD_DAYS') AS days
    FROM notification_scenarios s JOIN scenario_message_mappings sm ON sm.scenario_id = s.scenario_id
    JOIN notification_messages m ON m.message_id = sm.message_id
    WHERE s.scenario_code = 'POST_INACTIVITY_NUDGE' AND s.scenario_is_enabled = 1
      AND s.scenario_deleted_at IS NULL AND m.message_deleted_at IS NULL
    ORDER BY random() LIMIT 1`)
  if (!message) return null
  if (!message.days || !/^\d+$/.test(message.days)) fail('POLICY_NOT_FOUND')
  const cutoff = new Date(Date.parse(date) - Number(message.days) * 86_400_000).toISOString().slice(0, 23)
  return {
    kind: 'reminder', cutoff,
    notification: { title: message.title ?? undefined, body: message.body, image: message.image ?? undefined },
  }
}

const deviceKeys = `SELECT json_extract(value, '$.id'), json_extract(value, '$.owner'),
  json_extract(value, '$.activated') FROM json_each(?)`

export async function recipients(db: D1Database, { job, cursor, retry }: Delivery) {
  const chat = job.kind === 'chat'
  const query = `SELECT f.fcm_token_id AS id, f.member_id AS owner, f.fcm_token_activated_at AS activated,
      f.fcm_token_value AS token ${chat ? ', sender.member_nickname AS nickname' : ''}
    FROM fcm_tokens f JOIN members m ON m.member_id = f.member_id
    JOIN device_notification_settings s ON s.fcm_token_id = f.fcm_token_id
    JOIN notification_types t ON t.notification_type_id = s.notification_type_id
    ${chat ? `JOIN chatroom_members cm ON cm.member_id = m.member_id AND cm.chatroom_member_status = 'ACTIVE'
      JOIN chatrooms room ON room.chatroom_id = cm.chatroom_id AND room.chatroom_deleted_at IS NULL
      JOIN chats c ON c.chatroom_id = room.chatroom_id AND c.chat_type = 'USER'
      JOIN members sender ON sender.member_id = c.sender_id AND sender.member_deleted_at IS NULL
      JOIN chatroom_members author ON author.chatroom_id = cm.chatroom_id AND author.member_id = sender.member_id
        AND author.chatroom_member_status = 'ACTIVE'` : ''}
    WHERE m.member_deleted_at IS NULL AND f.fcm_token_is_active = 1 AND s.is_enabled = 1
      AND ((f.fcm_token_platform = 'ANDROID' AND f.fcm_token_access_mode = 'APP')
        OR (f.fcm_token_platform = 'IOS' AND f.fcm_token_access_mode = 'PWA'))
      AND t.notification_type_is_active = 1 AND t.notification_type_code = ?
      AND ${retry ? `(f.fcm_token_id, f.member_id, f.fcm_token_activated_at) IN (${deviceKeys})` : 'f.fcm_token_id > ?'}
      AND ${chat ? `c.chat_id = ? AND c.chatroom_id = ? AND c.sender_id = ? AND c.chat_content = ?
        AND m.member_id <> sender.member_id AND NOT EXISTS (SELECT 1 FROM member_blocks b
          WHERE b.member_block_deleted_at IS NULL AND ((b.blocker_id = m.member_id AND b.blocked_id = sender.member_id)
            OR (b.blocker_id = sender.member_id AND b.blocked_id = m.member_id)))`
      : `f.fcm_token_expired_at >= ? AND m.member_created_at <= ? AND NOT EXISTS (
        SELECT 1 FROM exercises e WHERE e.member_id = m.member_id
          AND e.exercise_deleted_at IS NULL AND e.exercise_created_at > ?)`}
    ORDER BY f.fcm_token_id LIMIT ${pageSize + 1}`
  const rows = await all<Recipient>(db, query, chat ? 'CHAT_MESSAGE' : 'WORKOUT_REMINDER',
    retry ? JSON.stringify(retry.devices) : cursor,
    ...(chat ? [job.chatId, job.roomId, job.senderId, job.content] : [now(), job.cutoff, job.cutoff]))
  const more = rows.length > pageSize
  if (more) rows.pop()
  const next = retry ? cursor : more ? rows[rows.length - 1].id : null
  const payload = chat ? { data: {
    type: 'CHAT_MESSAGE', chatroomId: String(job.roomId), memberId: job.senderId,
    nickname: rows[0]?.nickname, content: job.content,
  } } : { notification: job.notification }
  return { rows, next, payload }
}

type FirebaseClient = { url: string; headers: { Authorization: string; 'Content-Type': string } }

async function firebase(secret: string): Promise<FirebaseClient> {
  let account: { project_id: string; client_email: string; private_key: string }
  try {
    account = JSON.parse(secret)
  } catch {
    // JSON parse errors can include fragments of the secret.
    throw new Error('Invalid Firebase service account JSON')
  }
  const key = await importPKCS8(account.private_key, 'RS256')
  const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/firebase.messaging' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' }).setIssuer(account.client_email)
    .setAudience(oauthUrl).setIssuedAt().setExpirationTime('1h').sign(key)
  const response = await fetch(oauthUrl, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Firebase OAuth failed (${response.status})`)
  }
  const { access_token } = await response.json<{ access_token?: string }>().catch(error => {
    if (error instanceof SyntaxError) throw new Error('Invalid Firebase OAuth response')
    throw error
  })
  if (!access_token) throw new Error('Firebase OAuth did not return an access token')
  return {
    url: `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`,
    headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json' },
  }
}

type FcmError = { error?: { details?: { '@type': string; errorCode?: string }[] } }

async function send(client: FirebaseClient, token: string, payload: object) {
  const response = await fetch(client.url, {
    method: 'POST', headers: client.headers, redirect: 'error', signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ message: { token, ...payload } }),
  })
  if (response.ok || response.status === 429 || response.status >= 500) {
    await response.body?.cancel()
    return response.ok ? 'sent' : 'retry'
  }
  const { error } = await response.json<FcmError>()
  // Generic INVALID_ARGUMENT can be a payload error, not a bad registration.
  const code = error?.details?.find(d => d['@type'] === 'type.googleapis.com/google.firebase.fcm.v1.FcmError')?.errorCode
  if (code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH' || code === 'INVALID_ARGUMENT') return 'invalid'
  console.warn(`FCM rejected notification (${response.status})`)
  return 'rejected'
}

async function deliver(env: Bindings, delivery: Delivery, save: (next: Delivery | null) => Promise<void>) {
  const { rows, next, payload } = await recipients(env.DB, delivery)
  const invalid: Device[] = []
  const pending: Device[] = []
  if (rows.length) {
    const client = await firebase(env.FIREBASE_SERVICE_ACCOUNT)
    // Do not let a network failure on one device replay successful sends.
    const outcomes = await Promise.allSettled(rows.map(row => send(client, row.token, payload)))
    outcomes.forEach((result, i) => {
      const { id, owner, activated } = rows[i]
      if (result.status === 'rejected') {
        const error = result.reason
        if (error instanceof TypeError || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
          pending.push({ id, owner, activated })
        } else {
          console.warn('Unexpected FCM response')
        }
      } else if (result.value === 'retry') pending.push({ id, owner, activated })
      else if (result.value === 'invalid') invalid.push({ id, owner, activated })
    })
  }
  const attempt = delivery.retry?.attempt ?? 0
  if (pending.length && attempt < 3) {
    await save({ job: delivery.job, cursor: next, retry: { devices: pending, attempt: attempt + 1 } })
  } else {
    if (pending.length) console.warn(`FCM retries exhausted for ${pending.length} devices`)
    await save(next === null ? null : { job: delivery.job, cursor: next })
  }
  // Only remove the exact activations we sent to, never a subsequent login.
  if (invalid.length) await run(env.DB, `DELETE FROM fcm_tokens
    WHERE (fcm_token_id, member_id, fcm_token_activated_at) IN (${deviceKeys})`, JSON.stringify(invalid))
}

export async function dispatch(env: Bindings, job: Job) {
  await deliver(env, { job, cursor: 0 }, async next => {
    if (!next) return
    const queue = env.NOTIFICATIONS
    if (!queue) throw new Error('Notification continuation binding is missing')
    const response = await queue.get(queue.newUniqueId()).fetch('https://notifications.internal/', {
      method: 'POST', body: JSON.stringify(next),
    })
    if (!response.ok) throw new Error('Notification continuation could not be scheduled')
  })
}

// Each overflow job owns one alarm. Only the keyset cursor and failed device
// identities survive a page; tokens and OAuth credentials stay in memory.
export class NotificationDelivery implements DurableObject {
  constructor(private readonly state: DurableObjectState, private readonly env: Bindings) {}

  private async schedule(next: Delivery | null) {
    if (!next) return this.state.storage.deleteAll()
    const delay = next.retry ? 60_000 * 2 ** (next.retry.attempt - 1) : 0
    await this.state.storage.transaction(async tx => {
      await tx.put('delivery', next)
      await tx.setAlarm(Date.now() + delay)
    })
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return new Response(null, { status: 405 })
    await this.schedule(await request.json<Delivery>())
    return new Response(null, { status: 202 })
  }

  async alarm(): Promise<void> {
    const delivery = await this.state.storage.get<Delivery>('delivery')
    if (!delivery) return
    if (!this.env.FIREBASE_SERVICE_ACCOUNT) return this.state.storage.deleteAll()
    try { await deliver(this.env, delivery, next => this.schedule(next)) }
    catch (error) {
      this.state.waitUntil(recordFailure(this.env, 'INTERNAL', 'notification', error))
      throw error
    }
  }
}
