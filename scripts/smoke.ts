/// <reference types="bun" />
import assert from 'node:assert/strict'

const branch = process.argv[2]
if (branch) assert.match(branch, /^[a-z0-9-]{1,48}$/)
const host = branch === 'login' ? 'https://login.preview.undabang.site' :
  `https://${branch ? branch + '-' : ''}undabang-prod.pedogunu.workers.dev`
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
const home = await get('/')
assert.equal(home.status, 200)
assert.match(await home.text(), branch ? /<title>운다방 DEV<\/title>/ : /<title>운다방<\/title>/)
assert.equal((await get('/_internal/repairs/status')).status, branch ? 404 : 401)
if (branch === 'login') {
  const discovery = await get('/.well-known/openid-configuration')
  assert.equal(discovery.status, 200)
  const metadata = await discovery.json()
  assert.equal(metadata.issuer, host)
  assert.equal(metadata.authorization_endpoint, host + '/oauth2/authorize')
  assert.equal(metadata.token_endpoint, host + '/oauth2/token')
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256'])
  const { keys } = await (await get('/.well-known/jwks.json')).json()
  assert(keys.some((k: JsonWebKey) => k.kty === 'RSA' && k.e && k.n))
  assert(keys.every((k: JsonWebKey) => !k.d && !k.p && !k.q))
}
console.log(`${host}: D1, policies, protected routes, REST Docs, WebSocket, website and executor boundary verified`)
