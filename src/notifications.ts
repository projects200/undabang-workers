import { z } from 'zod'
import { all, fail, now, ok, one, run, stmt, type App, type Bindings, type Ctx } from './core'
import { dispatch, reminderJob } from './notifications-delivery'

export { NotificationDelivery } from './notifications-delivery'

const deviceInfo = z.object({
  platform: z.enum(['IOS', 'ANDROID', 'PC', 'ETC']).nullish(),
  accessMode: z.enum(['APP', 'PWA', 'BROWSER']).nullish(),
}).nullable()
const settings = z.array(z.object({
  type: z.string('알림 타입을 입력해주세요.'),
  enabled: z.boolean('활성화 여부를 입력해주세요.'),
})).min(1, '알림 타입을 입력해주세요')

const activeMember = 'SELECT member_id FROM members WHERE member_id = ? AND member_deleted_at IS NULL'
const invalidBody = '요청 본문을 읽을 수 없거나 형식이 올바르지 않습니다.'

async function login(c: Ctx) {
  const db = c.env.DB
  const memberId = c.var.memberId
  const token = c.req.header('X-Fcm-Token')?.trim()
  const raw = await c.req.text()
  const device = deviceInfo.safeParse(raw ? JSON.parse(raw) : null)
  if (!device.success) fail('INVALID_INPUT_VALUE', invalidBody)
  if (!token || !device.data?.platform || !device.data.accessMode) {
    if (!await one(db, activeMember, memberId)) fail('LOGIN_FAILED')
    if (token) fail('FCM_DEVICE_INFO_REQUIRED')
  } else {
    const agent = c.req.header('User-Agent') ?? null
    if (token.length > 255 || (agent && agent.length > 255)) {
      fail('INVALID_INPUT_VALUE', '엔티티 유효성 검증에 실패했습니다.')
    }
    // The upsert changes a row only for a new device or a transfer. In the same
    // transaction, seed defaults only then, even if a returning device has none.
    const results = await db.batch([
      stmt(db, `DELETE FROM device_notification_settings WHERE fcm_token_id IN (
        SELECT fcm_token_id FROM fcm_tokens WHERE fcm_token_value = ? AND member_id <> ?
        AND EXISTS (${activeMember}))`, token, memberId, memberId),
      stmt(db, `INSERT INTO fcm_tokens (member_id, fcm_token_value)
        SELECT member_id, ? FROM members WHERE member_id = ? AND member_deleted_at IS NULL
        ON CONFLICT(fcm_token_value) DO UPDATE SET member_id = excluded.member_id
        WHERE fcm_tokens.member_id <> excluded.member_id`, token, memberId),
      stmt(db, `INSERT INTO device_notification_settings (fcm_token_id, notification_type_id)
        SELECT f.fcm_token_id, t.notification_type_id FROM fcm_tokens f CROSS JOIN notification_types t
        WHERE changes() > 0 AND f.fcm_token_value = ? AND f.member_id = ?
          AND t.notification_type_default_enabled = 1 AND t.notification_type_is_active = 1
        ORDER BY t.notification_type_id`, token, memberId),
      stmt(db, `UPDATE fcm_tokens SET fcm_token_is_active = 1, fcm_token_platform = ?,
        fcm_token_access_mode = ?, fcm_token_user_agent = ?,
        fcm_token_activated_at = strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'),
        fcm_token_expired_at = strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours', '+30 days')
        WHERE fcm_token_value = ? AND member_id = ? AND EXISTS (${activeMember})
        RETURNING fcm_token_id`, device.data.platform, device.data.accessMode, agent, token, memberId, memberId),
    ])
    if (!results[3].results.length) fail('LOGIN_FAILED')
  }
  return ok({ memberId }, 'LOGIN_SUCCESS', 200, '로그인 성공')
}

async function logout(c: Ctx) {
  const db = c.env.DB
  const memberId = c.var.memberId
  const token = c.req.header('X-Fcm-Token')?.trim()
  if (!await one(db, activeMember, memberId)) fail('LOGOUT_FAILED')
  const changes = []
  if (token) {
    changes.push(stmt(db, `UPDATE fcm_tokens SET fcm_token_is_active = 0
      WHERE fcm_token_value = ? AND member_id = ? AND EXISTS (${activeMember})`, token, memberId, memberId))
  }
  if (c.var.sessionId) {
    changes.push(stmt(db, 'DELETE FROM oidc_sessions WHERE sid=? AND subject=?', c.var.sessionId, memberId))
  }
  if (changes.length) await db.batch(changes)
  return ok(null, 'LOGOUT_SUCCESS', 200, '로그아웃 성공')
}

type SettingRow = { owner: string | null; type: string | null; enabled: number }
const readSettings = `SELECT f.member_id AS owner, t.notification_type_code AS type, s.is_enabled AS enabled
  FROM members m LEFT JOIN fcm_tokens f ON f.fcm_token_value = ?
  LEFT JOIN device_notification_settings s ON s.fcm_token_id = f.fcm_token_id AND f.member_id = m.member_id
  LEFT JOIN notification_types t ON t.notification_type_id = s.notification_type_id
  WHERE m.member_id = ? AND m.member_deleted_at IS NULL ORDER BY s.setting_id`

async function deviceSettings(c: Ctx) {
  const db = c.env.DB
  const memberId = c.var.memberId
  const fcmToken = c.req.header('X-Fcm-Token')?.trim()
  const validation = '요청 파라미터 유효성 검증에 실패했습니다.'
  if (!fcmToken) fail('INVALID_INPUT_VALUE', validation, { fcmToken: 'FCM TOKEN 값은 공백일 수 없습니다.' })
  const patch = c.req.method === 'PATCH'
  let rows: SettingRow[]
  let updated = false
  if (patch) {
    const parsed = settings.safeParse(await c.req.json())
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      if (issue.code === 'invalid_type' && issue.path.length < 2) fail('INVALID_INPUT_VALUE', invalidBody)
      fail('INVALID_INPUT_VALUE', validation, { requestList: issue.message })
    }
    // Duplicate codes apply in request order, last value wins. Matching the whole
    // patch in one statement prevents partial writes for an unknown setting.
    const changes = Object.fromEntries(parsed.data.map(item => [item.type, item.enabled]))
    const [update, read] = await db.batch<SettingRow>([
      stmt(db, `WITH requested AS (SELECT key, value FROM json_each(?)),
        matched AS (SELECT s.setting_id, r.value FROM requested r
          JOIN notification_types t ON t.notification_type_code = r.key
          JOIN device_notification_settings s ON s.notification_type_id = t.notification_type_id
          JOIN fcm_tokens f ON f.fcm_token_id = s.fcm_token_id
          WHERE f.fcm_token_value = ? AND f.member_id = ? AND EXISTS (${activeMember}))
        UPDATE device_notification_settings SET is_enabled = matched.value, updated_at = ?
        FROM matched WHERE device_notification_settings.setting_id = matched.setting_id
          AND (SELECT count(*) FROM matched) = (SELECT count(*) FROM requested)`,
      JSON.stringify(changes), fcmToken, memberId, memberId, now()),
      stmt(db, readSettings, fcmToken, memberId),
    ])
    updated = update.meta.changes > 0
    rows = read.results
  } else {
    rows = await all<SettingRow>(db, readSettings, fcmToken, memberId)
  }
  if (!rows.length) fail('MEMBER_NOT_FOUND')
  if (!rows[0].owner) fail('FCM_TOKEN_NOT_FOUND')
  if (rows[0].owner !== memberId) fail(patch ? 'AUTHORIZATION_DENIED' : 'FCM_TOKEN_NOT_FOUND')
  if (patch && !updated) fail('NOTIFICATION_TYPE_NOT_FOUND')
  const values = rows[0].type === null ? [] : rows.map(row => ({ type: row.type, enabled: !!row.enabled }))
  return patch ? ok({ fcmToken, settings: values }, 'UPDATED') : ok(values)
}

export function registerNotifications(app: App): void {
  app.post('/api/v1/login', login)
  app.post('/api/v1/logout', logout)
  app.get('/api/v1/notification-settings/device', deviceSettings)
  app.patch('/api/v1/notification-settings/device', deviceSettings)
}

export async function notifyChat(env: Bindings, roomId: number, senderId: string, chatId: number, content: string): Promise<void> {
  if (!env.FIREBASE_SERVICE_ACCOUNT) return
  await dispatch(env, { kind: 'chat', roomId, senderId, chatId, content })
}

export async function notifyInactive(env: Bindings, date: string): Promise<void> {
  if (!env.FIREBASE_SERVICE_ACCOUNT) return
  const job = await reminderJob(env.DB, date)
  if (job) await dispatch(env, job)
}

export async function deleteExpiredTokens(env: Bindings, date: string): Promise<void> {
  await run(env.DB, 'DELETE FROM fcm_tokens WHERE fcm_token_expired_at < ?', `${date}T00:00:00`)
}
