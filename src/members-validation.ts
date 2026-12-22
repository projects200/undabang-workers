import type { z } from 'zod'
import { fail, type Ctx } from './core'

// Spring distinguishes unreadable JSON (including unknown enum values) from bean
// validation failures, whose field messages are consumed by the signup form.
export async function memberBody<T>(c: Ctx, schema: z.ZodType<T>, fields = true) {
  const malformed = '요청 본문을 읽을 수 없거나 형식이 올바르지 않습니다.'
  const body = await c.req.json().catch(error => {
    if (error instanceof SyntaxError) fail('INVALID_INPUT_VALUE', malformed)
    throw error
  })
  const parsed = schema.safeParse(body)
  if (parsed.success) return parsed.data
  if (!fields || parsed.error.issues.some(issue => issue.path.length !== 1)) fail('INVALID_INPUT_VALUE', malformed)
  const messages = Object.fromEntries(parsed.error.issues.map(issue => [issue.path[0], issue.message]))
  fail('INVALID_INPUT_VALUE', '입력값 검증에 실패했습니다.', messages)
}
