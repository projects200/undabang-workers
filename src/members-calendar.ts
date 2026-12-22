import { all, fail } from './core'

// Bind the profile owner first and the viewer second. Either block direction hides the member.
export const visibleMember = `m.member_id = ?1 AND m.member_deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM member_blocks b WHERE b.member_block_deleted_at IS NULL
    AND ((b.blocker_id = ?1 AND b.blocked_id = ?2) OR (b.blocker_id = ?2 AND b.blocked_id = ?1)))`

type CalendarDay = { date: string; exerciseCount: number }

export async function exerciseCalendar(db: D1Database, memberId: string, start: string, end: string,
  viewerId = memberId): Promise<CalendarDay[]> {
  // Keep the visibility check and counts in the same snapshot. An empty calendar still has
  // a member row (null date), whereas a hidden or absent member yields no rows at all.
  const rows = await all<{ date: string | null; exerciseCount: number }>(db, `
    SELECT substr(e.exercise_started_at, 1, 10) AS date, count(e.exercise_id) AS exerciseCount
    FROM members m LEFT JOIN exercises e ON e.member_id = m.member_id AND e.exercise_deleted_at IS NULL
      AND e.exercise_started_at >= ?3 AND e.exercise_started_at < date(?4, '+1 day')
    WHERE ${visibleMember} GROUP BY date ORDER BY date`, memberId, viewerId, start, end)
  if (!rows.length) fail('MEMBER_NOT_FOUND')
  const days: CalendarDay[] = []
  const last = Date.parse(end)
  let i = 0
  for (let time = Date.parse(start); time <= last; time += 86_400_000) {
    const date = new Date(time).toISOString().slice(0, 10)
    days.push({ date, exerciseCount: rows[i]?.date === date ? rows[i++].exerciseCount : 0 })
  }
  return days
}
