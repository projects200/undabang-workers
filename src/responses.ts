import { ZodError } from 'zod'
import { HTTPException } from 'hono/http-exception'
import { ApiError, all, fail, ok, type App } from './core'

export function handleError(error: Error): Response {
  let failure: ApiError
  if (error instanceof ApiError) failure = error
  else if (error instanceof ZodError) {
    const fields = Object.fromEntries(error.issues.map(issue => [
      issue.path.reduce<string>((s, key) => typeof key === 'number' ? `${s}[${key}]` : s ? `${s}.${String(key)}` : String(key), '') || 'request',
      issue.message,
    ]))
    failure = new ApiError('INVALID_INPUT_VALUE', '입력값 검증에 실패했습니다.', fields)
  } else if (error instanceof SyntaxError || error instanceof URIError ||
    (error instanceof HTTPException && error.status === 400)) {
    failure = new ApiError('INVALID_INPUT_VALUE')
  } else {
    // Never return D1 SQL, request data, FCM credentials or provider errors.
    console.error('Unhandled request failure', error.name)
    failure = new ApiError('INTERNAL_SERVER_ERROR')
  }
  return Response.json({ succeed: false, code: failure.code, message: failure.message, data: failure.data }, {
    status: failure.status,
    headers: failure.status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {},
  })
}

type Item = { policyKey: string; policyValue: string; policyUnit: string; policyDescription: string }

export function registerPolicies(app: App) {
  app.get('/open/v1/policy-groups/:groupName/policies', async c => {
    const groupName = c.req.param('groupName')
    const items = await all<Item>(c.env.DB, `SELECT p.policy_key AS policyKey, p.policy_value AS policyValue,
        p.policy_unit AS policyUnit, p.policy_description AS policyDescription
      FROM policy_groups g JOIN policy_group_mappings m USING (policy_groups_id)
      JOIN policies p USING (policy_id) WHERE g.policy_groups_name = ? ORDER BY m.mapping_id`, groupName)
    if (!items.length) fail('POLICY_NOT_EXIST')
    return ok({ groupName, size: items.length, policies: items })
  })
}
