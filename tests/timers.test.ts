import { expect, test } from 'bun:test'
import { one, run } from '../src/core'
import { registerTimers } from '../src/timers'
import { fixture } from './helpers'

const simple = '/api/v1/simple-timers'
const custom = '/api/v1/custom-timers'
const key = (n: number) => `aaaaaaaa-1111-4222-8333-${String(n).padStart(12, '0')}`
const edit = (n: number, editedAt: number) => ({ editId: key(n), editedAt })
const step = (order: number) => ({ customTimerStepName: `Step ${order}`, customTimerStepOrder: order, customTimerStepTime: order + 1 })
const routine = { customTimerName: 'Intervals', customTimerSteps: [step(0), step(1)] }
type Simple = { simpleTimerId: number; updatedAt: string }
type Custom = { customTimerId: number; updatedAt: string }
type Detail = Custom & { customTimerName: string; customTimerStepCount: number; customTimerSteps: { customTimerStepId: number }[] }
type Fixture = {
  db: D1Database; member: string; other: string
  request(path: string, init?: RequestInit): Promise<Response>
}
type TimerClient = <T = unknown>(method: string, path: string, body?: object, status?: number) => Promise<{ code: string; data: T }>

function client(request: Fixture['request']): TimerClient {
  return async <T = unknown>(method: string, path: string, body?: object, status = method === 'POST' ? 201 : 200) => {
    const response = await request(path, body === undefined ? { method }
      : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    expect(response.status).toBe(status)
    return await response.json() as { code: string; data: T }
  }
}

function timerTest(name: string, check: (api: TimerClient, f: Fixture) => Promise<void>) {
  test(name, async () => {
    const f = fixture(registerTimers)
    try { await check(client(f.request), f) } finally { f.close() }
  })
}

timerTest('simple sync prunes by clock then ID, not duration, and an immediately pruned create still replays', async (api, { db }) => {
  await run(db, `UPDATE policies SET policy_value = '2' WHERE policy_key = 'SIMPLE_TIMER_MAX_COUNT'`)
  const create = { time: 30, createRequestId: key(1), editedAt: 100 }
  const [first, retry] = await Promise.all([api<Simple>('POST', simple, create), api('POST', simple, create)])
  expect(retry).toEqual(first)
  const second = await api<Simple>('POST', simple, { ...create, createRequestId: key(2) })
  expect((await api('GET', simple)).data).toEqual({ simpleTimerCount: 2,
    simpleTimers: [{ ...first.data, time: 30 }, { ...second.data, time: 30 }] })
  expect((await api('POST', simple, { time: 60 }, 409)).code).toBe('SIMPLE_TIMER_MAX_COUNT_VIOLATION')
  const third = await api<Simple>('POST', simple, { ...create, time: 5, createRequestId: key(3) })
  const old = { ...create, time: 3599, createRequestId: key(4), editedAt: 0 }
  const pruned = await api<Simple>('POST', simple, old)
  expect(await api('POST', simple, { ...old, time: 1, editedAt: 999 })).toEqual(pruned)
  expect((await api('GET', simple)).data).toEqual({ simpleTimerCount: 2,
    simpleTimers: [{ ...third.data, time: 5 }, { ...second.data, time: 30 }] })
  expect((await api('PATCH', `${simple}/${pruned.data.simpleTimerId}`, { time: 10, ...edit(5, 999) }, 410)).code).toBe('TIMER_DELETED')
  expect((await api('POST', custom, { ...routine, createRequestId: key(4) }, 400)).code).toBe('TIMER_REQUEST_ID_REUSED')
})

timerTest('pre-sync KST fallback is exact to a millisecond, a failed edit can retry, and deletion always wins', async (api, { db, member }) => {
  const updatedAt = '2020-01-01T09:00:00.123'
  const clock = Date.parse(`${updatedAt}+09:00`)
  await run(db, `INSERT INTO simple_timers (simple_timer_id, member_id, simple_timer_time, simple_timer_updated_at)
    VALUES (12, ?, 45, ?)`, member, updatedAt)
  const url = `${simple}/12`
  expect((await api('PATCH', url, { time: 45 })).data).toBeNull()
  const stale = await api('PATCH', url, { time: 90, ...edit(1, clock - 1) }, 409)
  expect(stale.code).toBe('TIMER_EDIT_CONFLICT')
  expect(stale.data).toEqual({ simpleTimerId: 12, time: 45, updatedAt })
  const update = { time: 90, ...edit(1, clock) }
  const changed = await api('PATCH', url, update)
  expect(changed.data).toEqual({ updatedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}$/) })
  expect((await api('DELETE', url, edit(1, 0), 400)).code).toBe('TIMER_REQUEST_ID_REUSED')
  const removed = await api('DELETE', url, edit(2, 0))
  expect(await api('DELETE', url, edit(3, clock + 10))).toEqual(removed)
  expect(await api('PATCH', url, update)).toEqual(changed)
  expect((await api('PATCH', url, { time: 1, ...edit(4, clock + 10) }, 410)).code).toBe('TIMER_DELETED')
  expect((await api('DELETE', url, undefined, 404)).code).toBe('SIMPLE_TIMER_NOT_FOUND')
  expect((await api('GET', simple)).data).toEqual({ simpleTimerCount: 0, simpleTimers: [] })
})

timerTest('custom PUT replaces the aggregate once; rename shares its clock and stale edits return only active steps', async (api, { db }) => {
  const create = { ...routine, createRequestId: key(1), editedAt: 10 }
  const [created, retry] = await Promise.all([api<Custom>('POST', custom, create), api('POST', custom, create)])
  expect(retry).toEqual(created)
  const url = `${custom}/${created.data.customTimerId}`
  const replace = { customTimerName: 'Circuit', customTimerSteps: Array.from({ length: 50 }, (_, i) => step(i)), ...edit(2, 10) }
  const [updated, retried] = await Promise.all([api('PUT', url, replace), api('PUT', url, replace)])
  expect(retried).toEqual(updated)
  const beforeRename = (await api<Detail>('GET', url)).data
  expect(beforeRename.customTimerStepCount).toBe(50)
  expect(beforeRename.customTimerSteps).toMatchObject(replace.customTimerSteps)
  const rename = { customTimerName: 'After', ...edit(3, 15) }
  const renamed = await api<{ updatedAt: string }>('PATCH', url, rename)
  expect((await api('DELETE', url, edit(3, 20), 400)).code).toBe('TIMER_REQUEST_ID_REUSED')
  expect(await api('PUT', url, { ...replace, customTimerSteps: [], editedAt: 99 })).toEqual(updated)
  const detail = (await api<Detail>('GET', url)).data
  expect(detail).toEqual({ ...beforeRename, customTimerName: 'After', ...renamed.data })
  const stale = await api('PUT', url, { ...routine, ...edit(4, 14) }, 409)
  expect(stale.code).toBe('TIMER_EDIT_CONFLICT')
  expect(stale.data).toEqual(detail)
  expect((await api('GET', custom)).data).toEqual({ customTimerCount: 1,
    customTimers: [{ customTimerId: created.data.customTimerId, customTimerName: 'After', updatedAt: detail.updatedAt }] })
  const deleted = await api('DELETE', url, edit(5, 0))
  expect(await api('DELETE', url, edit(6, 100))).toEqual(deleted)
  expect(await api('PATCH', url, rename)).toEqual(renamed)
  expect(await api('POST', custom, create)).toEqual(created)
  expect((await api('PATCH', url, { ...rename, ...edit(7, 500) }, 410)).code).toBe('TIMER_DELETED')
  expect((await api('GET', url, undefined, 404)).code).toBe('CUSTOM_TIMER_NOT_FOUND')
  expect((await api('GET', custom)).data).toEqual({ customTimerCount: 0, customTimers: [] })
  expect(await one(db, `SELECT count(*) AS total, count(custom_timer_steps_deleted_at) AS deleted FROM custom_timer_steps`))
    .toEqual({ total: 52, deleted: 52 })
})

timerTest('invalid metadata or step sets do not consume IDs or remove steps; legacy edits and empty deletes return null', async api => {
  for (const data of [{ editedAt: 0 }, { createRequestId: 'bad' }, { createRequestId: key(1), editedAt: -1 },
    { time: 0 }, { time: 3600 }]) {
    expect((await api('POST', simple, { time: 60, ...data }, 400)).code).toBe('INVALID_INPUT_VALUE')
  }
  const { data } = await api<Custom>('POST', custom, routine)
  const url = `${custom}/${data.customTimerId}`
  const original = await api('GET', url)
  expect(original.data).toMatchObject({ ...routine, customTimerStepCount: 2 })
  for (const invalid of [{ editId: key(2) }, { editedAt: 1 }, edit(2, -1)]) {
    expect((await api('DELETE', url, invalid, 400)).code).toBe('INVALID_INPUT_VALUE')
  }
  const put = { ...routine, ...edit(2, Date.parse(`${data.updatedAt}+09:00`)) }
  expect((await api('PUT', url, { ...put, customTimerSteps: [] }, 409)).code).toBe('CUSTOM_TIMER_MIN_COUNT_VIOLATION')
  expect((await api('PUT', url, { ...put, customTimerSteps: [step(1)] }, 409)).code).toBe('CUSTOM_TIMER_STEP_ORDER_INVALID')
  const overflow = Array.from({ length: 51 }, (_, i) => step(i))
  expect((await api('PUT', url, { ...put, customTimerSteps: overflow }, 409)).code).toBe('CUSTOM_TIMER_STEP_MAX_COUNT_VIOLATION')
  const invalidTime = await api('PUT', url, { ...put, customTimerSteps: [{ ...step(0), customTimerStepTime: 3600 }] }, 400)
  expect(invalidTime.data).toEqual({ 'customTimerSteps[0].customTimerStepTime': '1시간 보다 작아야 합니다.' })
  await api('PATCH', url, { customTimerName: '   ' }, 400)
  expect(await api('GET', url)).toEqual(original)
  expect((await api('PATCH', url, { customTimerName: 'Rename', ...edit(2, put.editedAt) })).code).toBe('UPDATED')
  expect((await api('PUT', url, routine)).data).toBeNull()
  expect((await api('DELETE', url, {})).data).toBeNull()
  const plain = await api<Simple>('POST', simple, { time: 1 })
  expect((await api('DELETE', `${simple}/${plain.data.simpleTimerId}`)).data).toBeNull()
})

timerTest('foreign timers cannot be read or mutated through another member’s receipts', async (api, { db, other }) => {
  await run(db, `INSERT INTO custom_timers (custom_timer_id, member_id, custom_timer_name) VALUES (9, ?, 'Private')`, other)
  await run(db, `INSERT INTO custom_timer_steps (custom_timer_id, custom_timer_steps_order, custom_timer_steps_time) VALUES (9, 0, 2)`)
  await run(db, `INSERT INTO timer_edit_receipts (member_id, timer_type, timer_id, edit_id, operation, updated_at)
    VALUES (?, 'CUSTOM', 9, ?, 'REPLACE', '2020-01-01T00:00:00.000')`, other, key(1))
  const url = `${custom}/9`
  expect((await api('GET', url, undefined, 403)).code).toBe('AUTHORIZATION_DENIED')
  expect((await api('PUT', url, { ...routine, ...edit(1, 1) }, 404)).code).toBe('CUSTOM_TIMER_NOT_FOUND')
  await api('DELETE', url, edit(1, 1), 404)
  expect(await one(db, `SELECT custom_timer_steps_deleted_at FROM custom_timer_steps WHERE custom_timer_id = 9`))
    .toEqual({ custom_timer_steps_deleted_at: null })
  expect((await api('GET', custom)).data).toEqual({ customTimerCount: 0, customTimers: [] })
})
