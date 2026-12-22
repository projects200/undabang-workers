import { expect, test } from 'bun:test'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import worker, { createApi, schedule } from '../src/index'
import { authenticate } from '../src/auth'
import { one, run } from '../src/core'
import { fixture } from './helpers'

const pool = 'ap-northeast-2_Test'
const issuer = `https://cognito-idp.ap-northeast-2.amazonaws.com/${pool}`
const external = '117f8584-2170-43a2-9905-df7918588071'
const pair = await generateKeyPair('RS256')
const keys = createLocalJWKSet({ keys: [{ ...await exportJWK(pair.publicKey), kid: 'one' }] })
async function token(claims = {}) {
  return 'Bearer ' + await new SignJWT({ sub: external, iss: issuer, token_use: 'id', aud: 'android',
    email: 'tester@example.invalid', email_verified: false, exp: Math.floor(Date.now()/1000)+180, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'one' }).sign(pair.privateKey)
}

test('mapped social subjects survive the pool move; unverified email and caller headers cannot link accounts', async () => {
  const f = fixture(() => {})
  try {
    const app = createApi(authenticate(() => keys))
    const env = { ...f.env, POOL_ID: pool, CLIENT_IDS: 'web,android' }
    const fetch = (path: string, authorization: string) => app.request('https://api.undabang.site' + path, {
      headers: { Authorization: authorization, 'X-User-Id': f.other, 'X-User-Email': 'second@example.invalid' },
    }, env)
    const valid = await token()
    const score = '/api/v1/members/score'
    const status = '/auth/v1/registration-status'
    expect((await fetch(score, valid)).status).toBe(401)
    expect(await (await fetch(status, valid)).json()).toMatchObject({ data: { isRegistered: false } })
    await run(f.db, 'INSERT INTO identities(subject,member_id) VALUES(?,?)', external, f.member)
    expect(await (await fetch(status, valid)).json()).toMatchObject({ data: { isRegistered: true, memberId: f.member } })
    const access = await token({ aud: undefined, token_use: 'access', client_id: 'web', email: undefined })
    expect(await (await fetch(score, access)).json()).toMatchObject({ data: { memberId: f.member } })
    expect((await fetch(status, access)).status).toBe(401)
    for (const invalid of [{ iss: issuer+'2' }, { aud: 'wrong' }, { exp: 1 }, { token_use: 'access' }, { token_use: 'refresh' }]) {
      expect((await fetch(score, await token(invalid))).status).toBe(401)
    }
    const data = valid.split('.')
    data[2] = (data[2][0] === 'x' ? 'a' : 'x') + data[2].slice(1)
    expect((await fetch(score, data.join('.'))).status).toBe(401)
    await run(f.db, 'UPDATE members SET member_deleted_at=? WHERE member_id=?', '2025-01-01', f.member)
    expect((await fetch(score, valid)).status).toBe(401)
  } finally { f.close() }
})

test('development API has a separate routing, CORS, media and web trust boundary', async () => {
  const f = fixture(() => {})
  try {
    const ctx = { waitUntil(task: Promise<unknown>) { return task } } as unknown as ExecutionContext
    const call = (url: string, init?: RequestInit) => worker.fetch(
      new Request('https://' + url, init) as Request<unknown, IncomingRequestCfProperties>, f.env, ctx)
    const api = 'api.undabang.site/dev/api/v1/profile'
    const preflight = (origin: string) => call(api, { method: 'OPTIONS', headers: { Origin: origin,
      'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'Authorization,Content-Type' } })
    expect((await preflight('https://undabang.site')).status).toBe(403)
    expect((await preflight('https://dev.undabang.site')).status).toBe(204)
    expect((await call(api)).status).toBe(401)
    expect((await call('api.undabang.site/open/v1/nicknames/check?nickname=abc')).status).toBe(404)
    expect((await call('api.undabang.site/dev/open/v1/nicknames/check?nickname=abc')).status).toBe(200)
    expect((await call('dev.undabang.site/')).status).toBe(403)
    f.env.WEB_PREFIX = 'site/one'
    f.env.DEV_WEB_IPS = '192.0.2.8'
    await f.env.MEDIA.put('site/one/index.html', 'home')
    await f.env.MEDIA.put('site/one/404.html', 'missing')
    const allowed = { headers: { 'CF-Connecting-IP': '192.0.2.8' } }
    expect(await (await call('dev.undabang.site/', allowed)).text()).toBe('home')
    expect((await call('dev.undabang.site/missing', allowed)).status).toBe(404)
    expect((await call('dev-chat.undabang.site/ws/chat')).status).toBe(426)
    const image = 'uploads/exercises/x/a b.png'
    await f.env.MEDIA.put(image, 'picture')
    await f.env.MEDIA.put('trash/'+image, 'private')
    expect(await (await call(`media.undabang.site/dev/${image}`)).text()).toBe('picture')
    for (const key of ['prod/'+image, 'dev/trash/'+image, 'dev/site/index.html', 'dev/uploads/%2E%2E/trash/'+image]) {
      expect((await call('media.undabang.site/'+key)).status).toBe(404)
    }
  } finally { f.close() }
})

test('a repeated 03:00 KST scheduled event deducts the inactivity penalty only once', async () => {
  const f = fixture(() => {})
  try {
    await run(f.db, "UPDATE members SET member_created_at='2020-01-01T00:00:00.000'")
    const epoch = Date.parse('2026-05-01T18:00:00Z')
    await schedule(f.env, epoch)
    await schedule(f.env, epoch)
    expect(await one(f.db, 'SELECT member_score AS score FROM members WHERE member_id=?', f.member)).toEqual({ score: 34 })
    expect(await one(f.db, 'SELECT run_date FROM scheduled_runs')).toEqual({ run_date: '2026-05-02' })
  } finally { f.close() }
})
