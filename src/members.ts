import { z } from 'zod'
import { fail, now, ok, one, policies, stmt, uuid, type App, type Ctx } from './core'
import { exerciseCalendar, visibleMember } from './members-calendar'
import { registerPictures } from './members-pictures'
import { preferenceQuery, profilePreference, registerPreferences, type Preference } from './members-preferences'
import { memberBody } from './members-validation'

const nick = (required: string) => z.string({ error: required }).superRefine((value, ctx) => {
  const message = !value.trim() ? required : value.length > 30 ? '닉네임은 30자 이내로 설정해주세요'
    : !/^[가-힣a-zA-Z0-9]+$/.test(value) ? '닉네임은 한글, 영문, 숫자만 사용 가능합니다' : null
  if (message) ctx.addIssue({ code: 'custom', message })
})
const nickname = nick('닉네임을 설정해주세요')
const genders = { M: 'MALE', F: 'FEMALE', U: 'UNKNOWN' } as const
const gender = z.string({ error: '성별을 입력해주세요' }).transform(value => {
  const code = value.toUpperCase().charAt(0)
  if (code !== 'M' && code !== 'F' && code !== 'U') fail('MEMBER_GENDER_ERROR', `유효하지 않은 성별 코드입니다: ${value}`)
  return code
})
const date = z.iso.date()
const signup = z.object({
  memberNickname: nickname,
  memberGender: gender,
  memberBday: z.string({ error: '생일을 입력하세요' }).transform(value => {
    if (!date.safeParse(value).success) fail('INVALID_INPUT_VALUE', '요청 본문을 읽을 수 없거나 형식이 올바르지 않습니다.')
    return value
  }),
})
const profileEdit = z.object({
  nickname: nick('닉네임을 입력해주세요'), gender,
  bio: z.string({ error: '올바른 형식으로 입력해주세요.' }).max(500, '크기가 0에서 500 사이여야 합니다').nullish(),
})

function policy(p: Record<string, string>, key: string) {
  return p[key] ?? fail('POLICY_NOT_FOUND', `요청한 정책 키(${key})가 존재하지 않습니다.`)
}

function integer(value: string) {
  if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) fail('POLICY_NOT_FOUND')
  return Number(value)
}

async function signUp(c: Ctx) {
  const db = c.env.DB
  const { subject, memberId, email: memberEmail } = c.var
  if (!memberEmail) fail('USER_EMAIL_HEADER_MISSING')
  const { memberNickname, memberGender, memberBday } = await memberBody(c, signup)
  const memberCreatedAt = now()
  if (memberBday >= memberCreatedAt.slice(0, 10)) fail('MEMBER_BDAY_ERROR')
  const p = await policies(db)
  const memberScore = integer(policy(p, 'SIGNUP_INITIAL_POINTS'))
  const count = Math.max(0, Math.min(integer(policy(p, 'SIMPLE_TIMER_MAX_COUNT')), integer(policy(p, 'SIMPLE_TIMER_INIT_COUNT'))))
  const timers = policy(p, 'SIMPLE_TIMER_INIT_VALUES').split(',').slice(0, count).map(v => integer(v.trim()))

  // Unique constraints on all three member fields and the subject roll the entire batch
  // back on a collision, including races between a registration check and signup.
  try {
    await db.batch([
      stmt(db, `INSERT INTO members (member_id, member_email, member_nickname, member_gender,
          member_bday, member_score, member_created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        memberId, memberEmail, memberNickname, memberGender, memberBday, memberScore, memberCreatedAt),
      stmt(db, 'INSERT INTO identities (subject, member_id) VALUES (?, ?)', subject, memberId),
      stmt(db, `INSERT INTO simple_timers (member_id, simple_timer_time)
        SELECT ?, value FROM json_each(?) ORDER BY key`, memberId, JSON.stringify(timers)),
    ])
  } catch (error) {
    if (!String(error).includes('UNIQUE constraint failed')) throw error
    const conflict = await one<{ idUsed: number; emailUsed: number }>(db, `SELECT
      EXISTS (SELECT 1 FROM members WHERE member_id = ?) OR EXISTS (SELECT 1 FROM identities WHERE subject = ?) AS idUsed,
      EXISTS (SELECT 1 FROM members WHERE member_email = ?) AS emailUsed`, memberId, subject, memberEmail)
    if (conflict?.idUsed) fail('MEMBER_ID_DUPLICATED')
    if (conflict?.emailUsed) fail('MEMBER_EMAIL_DUPLICATED')
    fail('MEMBER_NICKNAME_DUPLICATED')
  }
  return ok({ memberId, memberEmail, memberNickname, memberDesc: null, memberGender, memberBday, memberScore, memberCreatedAt })
}

async function updateProfile(c: Ctx) {
  const { nickname, gender, bio = null } = await memberBody(c, profileEdit)
  const result = await one(c.env.DB, `UPDATE members SET member_nickname = ?1, member_gender = ?2, member_desc = ?3
    WHERE member_id = ?4 AND member_deleted_at IS NULL
      AND (member_nickname COLLATE BINARY = ?1 OR NOT EXISTS (SELECT 1 FROM members WHERE member_nickname = ?1))
    RETURNING member_id`, nickname, gender, bio, c.var.memberId)
  if (!result) {
    if (!await one(c.env.DB, 'SELECT 1 FROM members WHERE member_id = ? AND member_deleted_at IS NULL', c.var.memberId)) {
      fail('MEMBER_NOT_FOUND')
    }
    fail('MEMBER_NICKNAME_DUPLICATED')
  }
  return ok({ nickname, gender: genders[gender], bio }, 'UPDATED')
}

async function profile(c: Ctx, memberId: string) {
  const db = c.env.DB
  const [member, preferences] = await db.batch([
    stmt(db, `SELECT m.member_nickname AS nickname, m.member_gender AS gender, m.member_bday AS birthDate,
        m.member_desc AS bio, m.member_score AS exerciseScore, p.picture_url AS profileImageUrl,
        CASE WHEN p.picture_id IS NOT NULL THEN mp.member_pictures_url END AS profileThumbnailUrl,
        (SELECT count(DISTINCT substr(exercise_started_at, 1, 10)) FROM exercises
          WHERE member_id = m.member_id AND exercise_deleted_at IS NULL
            AND exercise_started_at >= date(?3, 'start of year') AND exercise_started_at < date(?3, '+1 day')) AS yearlyExerciseDays,
        (SELECT count(*) FROM exercises WHERE member_id = m.member_id AND exercise_deleted_at IS NULL
          AND exercise_started_at >= date(?3, '-30 days') AND exercise_started_at < date(?3, '+1 day')) AS exerciseCountInLast30Days
      FROM members m LEFT JOIN member_pictures mp ON mp.picture_id = m.member_picture_id
        AND mp.member_id = m.member_id AND mp.member_pictures_deleted_at IS NULL
      LEFT JOIN pictures p ON p.picture_id = mp.picture_id AND p.picture_deleted_at IS NULL
      WHERE ${visibleMember}`, memberId, c.var.memberId, now().slice(0, 10)),
    preferenceQuery(db, memberId),
  ])
  const row = member.results[0] as { gender: keyof typeof genders } | undefined
  if (!row) fail('MEMBER_NOT_FOUND')
  return ok({ ...row, gender: genders[row.gender] ?? 'UNKNOWN', preferredExercises: (preferences.results as Preference[]).map(profilePreference) })
}

function otherMember(c: Ctx) {
  const memberId = uuid(c.req.param('memberId'))
  if (memberId === c.var.memberId) fail('MEMBER_SELF_REQUEST_NOT_ALLOWED')
  return memberId
}

function requiredQuery(c: Ctx, key: string) {
  return c.req.query(key) ?? fail('INVALID_INPUT_VALUE', '필수 파라미터를 입력해주세요', { [key]: '필수 파라미터가 누락되었습니다' })
}

function dateQuery(c: Ctx, key: string) {
  const value = requiredQuery(c, key)
  if (!date.safeParse(value).success) fail('INVALID_INPUT_VALUE', '잘못된 형식의 입력값입니다.', { [key]: '올바른 형식으로 입력해주세요.' })
  return value
}

export function registerMembers(app: App): void {
  app.post('/auth/v1/sign-up', signUp)
  app.get('/auth/v1/registration-status', async c => {
    const memberId = c.var.memberId
    const found = await one(c.env.DB, 'SELECT 1 FROM members WHERE member_id = ?', memberId)
    return ok({ memberId, isRegistered: Boolean(found) })
  })
  app.get('/open/v1/nicknames/check', async c => {
    const parsed = nickname.safeParse(requiredQuery(c, 'nickname'))
    if (!parsed.success) fail('INVALID_INPUT_VALUE', '요청 파라미터 유효성 검증에 실패했습니다.', { nickname: parsed.error.issues[0].message })
    const taken = await one(c.env.DB, 'SELECT 1 FROM members WHERE member_nickname = ?', parsed.data)
    return ok({ available: !taken })
  })
  app.get('/api/v1/members/score', async c => {
    const memberId = c.var.memberId
    const member = await one<{ memberScore: number }>(c.env.DB,
      'SELECT member_score AS memberScore FROM members WHERE member_id = ? AND member_deleted_at IS NULL', memberId)
    if (!member) fail('MEMBER_NOT_FOUND')
    const p = await policies(c.env.DB)
    return ok({ memberId, memberScore: member.memberScore, policyMaxScore: integer(policy(p, 'EXERCISE_SCORE_MAX_POINTS')),
      policyMinScore: integer(policy(p, 'EXERCISE_SCORE_MIN_POINTS')) })
  })
  app.get('/api/v1/profile', c => profile(c, c.var.memberId))
  app.put('/api/v1/profile', updateProfile)
  app.get('/api/v1/members/:memberId/profile', c => profile(c, otherMember(c)))
  app.get('/api/v1/members/:memberId/calendars', async c => {
    const memberId = otherMember(c)
    const start = dateQuery(c, 'start')
    const end = dateQuery(c, 'end')
    if (start < '1945-08-15' || end > now().slice(0, 10)) fail('INVALID_INPUT_VALUE')
    if (start > end) fail('IMPOSSIBLE_INPUT_DATE')
    return ok(await exerciseCalendar(c.env.DB, memberId, start, end, c.var.memberId))
  })
  registerPictures(app)
  registerPreferences(app)
}
