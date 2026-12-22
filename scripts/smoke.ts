/// <reference types="bun" />
import assert from 'node:assert/strict'

const stage = process.argv[2]
assert(stage === 'dev' || stage === 'prod', 'Specify dev or prod')
const host = `https://undabang-${stage}.pedogunu.workers.dev`
const get = (path: string) => fetch(host + path, { signal: AbortSignal.timeout(12_000), redirect: 'manual' })
const [health, policy, profile, docs, chat] = await Promise.all([
  get('/_health'), get('/open/v1/policy-groups/exercise-score/policies'), get('/api/v1/profile'), get('/docs/index.html'), get('/ws/chat'),
])
assert.equal(health.status, 200)
assert.equal((await health.json()).status, 'UP')
assert.equal(policy.status, 200)
assert((await policy.json()).data.policies.some((p: { policyKey: string }) => p.policyKey === 'POINTS_PER_EXERCISE'))
assert.equal(profile.status, 401)
assert.equal((await profile.json()).code, 'AUTHENTICATION_FAILED')
assert.equal(docs.status, 200)
assert.match(docs.headers.get('content-type') ?? '', /^text\/html/)
assert.equal(chat.status, 426)
if (stage === 'prod') {
  const home = await get('/')
  assert.equal(home.status, 200)
  assert.match(await home.text(), /<title>운다방<\/title>/)
}
console.log(`${stage}: D1, policies, authenticated route, REST Docs and WebSocket boundary verified`)
