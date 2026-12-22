import { expect, test } from 'bun:test'
import { all, one, run } from '../src/core'
import { deleteExpiredTokens, registerNotifications } from '../src/notifications'
import { recipients, reminderJob } from '../src/notifications-delivery'
import { fixture } from './helpers'

const settingsPath = '/api/v1/notification-settings/device'
const android = { platform: 'ANDROID', accessMode: 'APP' }
const chat = { type: 'CHAT_MESSAGE', enabled: true }
const workout = { type: 'WORKOUT_REMINDER', enabled: true }
const muted = { ...chat, enabled: false }

async function types(db: D1Database) {
  await run(db, `INSERT INTO notification_types
    (notification_type_code, notification_type_category, notification_type_default_enabled, notification_type_is_active)
    VALUES ('CHAT_MESSAGE','PERSONAL',1,1), ('WORKOUT_REMINDER','PERSONAL',1,1),
      ('OPT_IN','NOTICE',0,1), ('RETIRED','NOTICE',1,0)`)
}

function device(method: string, token: string, body?: unknown): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json', 'X-Fcm-Token': token }, body: JSON.stringify(body) }
}

async function addToken(db: D1Database, member: string, token: string, platform = 'ANDROID', mode = 'APP') {
  await run(db, `INSERT INTO fcm_tokens (member_id, fcm_token_value, fcm_token_platform,
    fcm_token_access_mode, fcm_token_expired_at) VALUES (?, ?, ?, ?, '2999-01-01T00:00:00.000')`,
  member, token, platform, mode)
  await run(db, `INSERT INTO device_notification_settings (fcm_token_id, notification_type_id)
    SELECT f.fcm_token_id, t.notification_type_id FROM fcm_tokens f CROSS JOIN notification_types t
    WHERE f.fcm_token_value = ? AND t.notification_type_code IN ('CHAT_MESSAGE','WORKOUT_REMINDER')`, token)
}

test('login accepts no token; token registration requires complete device information and an active member', async () => {
  const { request, db, member, close } = fixture(registerNotifications)
  try {
    expect(await (await request('/api/v1/login', { method: 'POST' })).json()).toEqual({
      succeed: true, code: 'LOGIN_SUCCESS', message: '로그인 성공', data: { memberId: member },
    })
    for (const body of [undefined, { platform: 'ANDROID' }]) {
      const res = await request('/api/v1/login', device('POST', 'phone', body))
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ code: 'FCM_DEVICE_INFO_REQUIRED' })
    }
    await run(db, `UPDATE members SET member_deleted_at = '2026-01-01T00:00:00.000' WHERE member_id = ?`, member)
    expect(await (await request('/api/v1/login', device('POST', 'phone', android))).json()).toMatchObject({ code: 'LOGIN_FAILED' })
    expect(await (await request('/api/v1/logout', device('POST', 'phone'))).json()).toMatchObject({ code: 'LOGOUT_FAILED' })
    expect(await one(db, 'SELECT 1 FROM fcm_tokens')).toBeNull()
  } finally { close() }
})

test('settings are atomic, last duplicate wins and login renews only this device without resetting choices', async () => {
  const { request, db, close } = fixture(registerNotifications)
  try {
    await types(db)
    for (const token of ['phone', 'tablet']) {
      expect((await request('/api/v1/login', device('POST', token, android))).status).toBe(200)
    }
    const read = async (token: string) => (await request(settingsPath, device('GET', token))).json()
    const patch = async (items: unknown[]) => (await request(settingsPath, device('PATCH', 'phone', items))).json()
    expect(await read('phone')).toMatchObject({ data: [chat, workout] })
    expect(await patch([])).toMatchObject({ code: 'INVALID_INPUT_VALUE', data: { requestList: '알림 타입을 입력해주세요' } })
    expect(await patch([muted, { type: 'OPT_IN', enabled: true }])).toMatchObject({ code: 'NOTIFICATION_TYPE_NOT_FOUND' })
    expect(await read('phone')).toMatchObject({ data: [chat, workout] })
    expect(await patch([chat, muted])).toMatchObject({ code: 'UPDATED', data: { fcmToken: 'phone', settings: [muted, workout] } })
    expect(await (await request('/api/v1/logout', device('POST', 'phone'))).json()).toEqual({
      succeed: true, code: 'LOGOUT_SUCCESS', message: '로그아웃 성공', data: null,
    })
    expect(await all(db, 'SELECT fcm_token_is_active AS active FROM fcm_tokens ORDER BY fcm_token_value')).toEqual([{ active: 0 }, { active: 1 }])
    await run(db, `UPDATE fcm_tokens SET fcm_token_expired_at = '2001-01-01T00:00:00.000' WHERE fcm_token_value = 'phone'`)
    await request('/api/v1/login', device('POST', 'phone', { platform: 'IOS', accessMode: 'PWA' }))
    expect(await read('phone')).toMatchObject({ data: [muted, workout] })
    expect(await read('tablet')).toMatchObject({ data: [chat, workout] })
    expect(await one(db, `SELECT fcm_token_is_active AS active, fcm_token_platform AS platform,
      fcm_token_access_mode AS mode, julianday(fcm_token_expired_at)-julianday(fcm_token_activated_at) AS lifetime
      FROM fcm_tokens WHERE fcm_token_value = 'phone'`)).toEqual({ active: 1, platform: 'IOS', mode: 'PWA', lifetime: 30 })
  } finally { close() }
})

test('foreign settings cannot be read, patched or deactivated; account transfer resets settings on the same registration', async () => {
  const { request, db, member, other, close } = fixture(registerNotifications)
  try {
    await types(db)
    await addToken(db, other, 'shared')
    await run(db, 'UPDATE device_notification_settings SET is_enabled = 0')
    const before = await one(db, 'SELECT fcm_token_id AS id FROM fcm_tokens')
    expect(await (await request(settingsPath, device('GET', 'shared'))).json()).toMatchObject({ code: 'FCM_TOKEN_NOT_FOUND' })
    expect(await (await request(settingsPath, device('PATCH', 'shared', [chat]))).json()).toMatchObject({ code: 'AUTHORIZATION_DENIED' })
    await request('/api/v1/logout', device('POST', 'shared'))
    expect(await one(db, `SELECT member_id, fcm_token_is_active AS active, sum(is_enabled) AS enabled FROM fcm_tokens
      JOIN device_notification_settings USING (fcm_token_id)`)).toEqual({ member_id: other, active: 1, enabled: 0 })
    await request('/api/v1/login', device('POST', 'shared', android))
    expect(await one(db, 'SELECT fcm_token_id AS id FROM fcm_tokens WHERE member_id = ?', member)).toEqual(before)
    expect(await (await request(settingsPath, device('GET', 'shared'))).json()).toMatchObject({ data: [chat, workout] })
  } finally { close() }
})

test('expired-token cleanup is strictly before KST midnight and cascades to settings', async () => {
  const { env, db, member, close } = fixture(registerNotifications)
  try {
    await types(db)
    await addToken(db, member, 'old')
    await addToken(db, member, 'boundary')
    await run(db, `UPDATE fcm_tokens SET fcm_token_expired_at = CASE fcm_token_value
      WHEN 'old' THEN '2026-03-31T23:59:59.999' ELSE '2026-04-01T00:00:00.000' END`)
    await deleteExpiredTokens(env, '2026-04-01')
    expect(await all(db, `SELECT fcm_token_value AS token FROM fcm_tokens`)).toEqual([{ token: 'boundary' }])
    expect(await one(db, 'SELECT count(*) AS remaining FROM device_notification_settings')).toEqual({ remaining: 2 })
  } finally { close() }
})

test('chat push is data-only, excludes sender and unsupported devices, and rechecks membership and blocks', async () => {
  const { db, member, other, close } = fixture(registerNotifications)
  try {
    await types(db)
    await addToken(db, member, 'sender')
    await addToken(db, other, 'phone')
    await addToken(db, other, 'pwa', 'IOS', 'PWA')
    await addToken(db, other, 'browser', 'IOS', 'BROWSER')
    await run(db, `UPDATE members SET member_nickname = '발신자' WHERE member_id = ?`, member)
    await run(db, 'INSERT INTO chatrooms (chatroom_id) VALUES (1)')
    await run(db, 'INSERT INTO chatroom_members (chatroom_id,member_id) VALUES (1,?),(1,?)', member, other)
    await run(db, `INSERT INTO chats (chat_id,chatroom_id,sender_id,chat_content) VALUES (9,1,?,'안녕하세요')`, member)
    const job = { kind: 'chat' as const, roomId: 1, senderId: member, chatId: 9, content: '안녕하세요' }
    const page = () => recipients(db, { job, cursor: 0 })
    const first = await page()
    expect(first.payload).toEqual({ data: { type: 'CHAT_MESSAGE', chatroomId: '1', memberId: member, nickname: '발신자', content: job.content } })
    expect(first.rows.map(r => r.token)).toEqual(['phone', 'pwa'])
    await run(db, `UPDATE device_notification_settings SET is_enabled = 0 WHERE fcm_token_id = ?
      AND notification_type_id = (SELECT notification_type_id FROM notification_types WHERE notification_type_code = 'CHAT_MESSAGE')`, first.rows[0].id)
    expect((await page()).rows.map(r => r.token)).toEqual(['pwa'])
    await run(db, `INSERT INTO member_blocks (blocker_id,blocked_id) VALUES (?,?)`, other, member)
    expect((await page()).rows).toEqual([])
    await run(db, `UPDATE member_blocks SET member_block_deleted_at = '2026-01-01T00:00:00.000'`)
    await run(db, `UPDATE chatroom_members SET chatroom_member_status = 'LEFT' WHERE member_id = ?`, other)
    expect((await page()).rows).toEqual([])
  } finally { close() }
})

test('reminders use creation time, not workout date, and filter inactive devices and deleted records at the cutoff', async () => {
  const { db, member, other, close } = fixture(registerNotifications)
  try {
    await types(db)
    await run(db, `INSERT INTO policies (policy_key,policy_value) VALUES ('PENALTY_INACTIVITY_THRESHOLD_DAYS','7')
      ON CONFLICT(policy_key) DO UPDATE SET policy_value = excluded.policy_value`)
    await run(db, `INSERT INTO notification_scenarios (scenario_id,scenario_code,scenario_description)
      VALUES (1,'POST_INACTIVITY_NUDGE','reminder')`)
    await run(db, `INSERT INTO notification_messages (message_id,message_title,message_body,message_image_url)
      VALUES (1,'운동','함께 운동해요','https://example.invalid/exercise.jpg')`)
    await run(db, 'INSERT INTO scenario_message_mappings (scenario_id,message_id) VALUES (1,1)')
    await run(db, `UPDATE members SET member_created_at = '2026-01-01T00:00:00.000'`)
    await addToken(db, member, 'eligible')
    await addToken(db, other, 'recent')
    await addToken(db, member, 'expired')
    await addToken(db, member, 'inactive')
    await addToken(db, member, 'browser', 'ANDROID', 'BROWSER')
    await run(db, `UPDATE fcm_tokens SET fcm_token_is_active = 0 WHERE fcm_token_value = 'inactive'`)
    await run(db, `UPDATE fcm_tokens SET fcm_token_expired_at = '2001-01-01T00:00:00.000' WHERE fcm_token_value = 'expired'`)
    await run(db, `INSERT INTO exercises (member_id,exercise_started_at,exercise_ended_at,exercise_created_at,exercise_title)
      VALUES (?,'2026-01-01T00:00:00.000','2026-01-01T01:00:00.000','2026-01-01T00:00:00.001','recent')`, other)
    const job = (await reminderJob(db, '2026-01-08'))!
    const first = await recipients(db, { job, cursor: 0 })
    expect(first.rows.map(r => r.token)).toEqual(['eligible'])
    expect(first.payload).toEqual({ notification: { title: '운동', body: '함께 운동해요', image: 'https://example.invalid/exercise.jpg' } })
    await run(db, `UPDATE exercises SET exercise_deleted_at = '2026-01-02T00:00:00.000'`)
    expect((await recipients(db, { job, cursor: 0 })).rows.map(r => r.token)).toEqual(['eligible', 'recent'])
    await run(db, `UPDATE notification_messages SET message_deleted_at = '2026-01-02T00:00:00.000'`)
    expect(await reminderJob(db, '2026-01-08')).toBeNull()
  } finally { close() }
})

test('continuation survives token deletion; retry selection never sends to a new owner or an already successful device', async () => {
  const { db, member, other, close } = fixture(registerNotifications)
  try {
    await types(db)
    await run(db, `UPDATE members SET member_created_at = '2026-01-01T00:00:00.000'`)
    await run(db, `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 40)
      INSERT INTO fcm_tokens (member_id, fcm_token_value, fcm_token_platform, fcm_token_access_mode)
      SELECT ?, 'device-' || i, 'ANDROID', 'APP' FROM n`, member)
    await run(db, `INSERT INTO device_notification_settings (fcm_token_id, notification_type_id)
      SELECT fcm_token_id, notification_type_id FROM fcm_tokens CROSS JOIN notification_types
      WHERE notification_type_code = 'WORKOUT_REMINDER'`)
    const job = { kind: 'reminder' as const, cutoff: '2026-01-02T00:00:00.000', notification: { body: '운동' } }
    const first = await recipients(db, { job, cursor: 0 })
    const devices = first.rows.slice(0, 2).map(({ id, owner, activated }) => ({ id, owner, activated }))
    await run(db, 'UPDATE fcm_tokens SET member_id = ? WHERE fcm_token_id = ?', other, devices[0].id)
    const retry = await recipients(db, { job, cursor: first.next, retry: { devices, attempt: 1 } })
    expect(retry.rows.map(r => r.token)).toEqual(['device-2'])
    await run(db, 'DELETE FROM fcm_tokens WHERE fcm_token_id = ?', devices[1].id)
    const last = await recipients(db, { job, cursor: retry.next })
    expect([...first.rows, ...last.rows].map(r => r.token)).toEqual(Array.from({ length: 40 }, (_, i) => `device-${i + 1}`))
    expect(last.next).toBeNull()
  } finally { close() }
})
