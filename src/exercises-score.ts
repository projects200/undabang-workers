import { all, fail, now, one, policies, run, type Bindings, type Ctx } from './core'
import { exerciseCalendar } from './members-calendar'

const day = 86_400_000
export function nextDay(date: string) {
  return new Date(Date.parse(date) + day).toISOString().slice(0, 10)
}

function value(p: Record<string, string>, key: string) {
  if (!p[key] || !/^-?\d+$/.test(p[key]) || !Number.isSafeInteger(+p[key])) fail('POLICY_NOT_FOUND')
  return +p[key]
}

export async function scoring(db: D1Database, end: string, started?: string) {
  const rows = await all<{ policy_key: string; policy_value: string; policy_unit: string }>(db, `
    SELECT policy_key, policy_value, policy_unit FROM policies WHERE policy_key IN
    ('EXERCISE_RECORD_VALIDITY_PERIOD','EXERCISE_RECORD_MAX_PER_DAY','EXERCISE_SCORE_MAX_POINTS',
     'EXERCISE_SCORE_MIN_POINTS','POINTS_PER_EXERCISE')`)
  const p = Object.fromEntries(rows.map(r => [r.policy_key, r.policy_value]))
  const unit = rows.find(r => r.policy_key === 'EXERCISE_RECORD_VALIDITY_PERIOD')?.policy_unit?.toUpperCase()
  const step = unit === 'DAYS' ? day : unit === 'HOURS' ? 3_600_000 : unit === 'MINUTES' ? 60_000 : fail('POLICY_NOT_FOUND')
  const from = (Math.floor(Date.parse(end + 'Z') / step) - value(p, 'EXERCISE_RECORD_VALIDITY_PERIOD')) * step
  const startDateTime = new Date(from).toISOString().slice(0, 23)
  if (started && started < startDateTime) return null
  return {
    startDateTime,
    limit: value(p, 'EXERCISE_RECORD_MAX_PER_DAY'),
    pointsPerExercise: value(p, 'POINTS_PER_EXERCISE'),
    maxScore: value(p, 'EXERCISE_SCORE_MAX_POINTS'),
    minScore: started ? value(p, 'EXERCISE_SCORE_MIN_POINTS') : 0,
  }
}

export async function expected(c: Ctx) {
  const endDateTime = now()
  const { startDateTime, limit, pointsPerExercise, maxScore } = (await scoring(c.env.DB, endDateTime))!
  const member = await one<{ member_score: number }>(c.env.DB,
    'SELECT member_score FROM members WHERE member_id=? AND member_deleted_at IS NULL', c.var.memberId)
  if (!member) fail('MEMBER_NOT_FOUND')
  const days = await exerciseCalendar(c.env.DB, c.var.memberId, startDateTime.slice(0, 10), endDateTime.slice(0, 10))
  return {
    pointsPerExercise, currentUserScore: member.member_score, maxScore,
    validWindow: { startDateTime: wireTime(startDateTime), endDateTime: wireTime(endDateTime) },
    earnableScoreDates: days.filter(d => d.exerciseCount < limit).map(d => d.date),
  }
}

// Jackson's ISO_LOCAL_DATE_TIME keeps seconds but omits insignificant fractional digits.
export function wireTime(time: string) {
  return time.includes('.') ? time.replace(/0+$/, '').replace(/\.$/, '') : time
}

export async function decreaseScores(env: Bindings, date: string): Promise<void> {
  const p = await policies(env.DB)
  const threshold = value(p, 'PENALTY_INACTIVITY_THRESHOLD_DAYS')
  const cutoff = new Date(Date.parse(date) - day * threshold).toISOString().slice(0, 23)
  await run(env.DB, `UPDATE members SET member_score=max(0,member_score-?)
    WHERE member_deleted_at IS NULL AND member_score>0 AND coalesce(
      (SELECT max(exercise_started_at) FROM exercises WHERE member_id=members.member_id AND exercise_deleted_at IS NULL),
      member_created_at) < ?`, value(p, 'PENALTY_SCORE_DECREMENT_POINTS'), cutoff)
}
