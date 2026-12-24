import { expect, test } from 'bun:test'
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose'
import { one, run } from '../src/core'
import worker from '../src/index'
import { oidc } from '../src/oidc'
import { digest, exchangeProvider, randomToken, type Provider } from '../src/social'
import { fixture } from './helpers'

const issuer = 'https://login.preview.undabang.site'
const signing = await generateKeyPair('RS256', { extractable: true })
const key = { ...await exportJWK(signing.privateKey), kid: 'local' }
const upstream = await generateKeyPair('RS256')
const keys = createLocalJWKSet({ keys: [{ ...await exportJWK(upstream.publicKey), kid: 'upstream' }] })
const providers = { Google: { id: 'client-google', secret: 'local-google' }, kakao: { id: 'client-kakao', secret: 'local-kakao' } }
const origins = { Google: 'https://accounts.google.com', kakao: 'https://kauth.kakao.com' }
const subject = '2784123456'
const nonce = 'app-nonce'
const verifier = randomToken()
const challenge = await digest(verifier)
const scope = 'openid profile email offline_access'
const web = 'undabang-web'
const mobile = 'undabang-android'
const ctx = { waitUntil: (p: Promise<void>) => p } as unknown as ExecutionContext
const returnTo = (client: string) => client === web ? issuer + '/auth/callback' : 'com.project200.undabang://callback'

function setup() {
  const f = fixture(() => {})
  const env = { ...f.env, OIDC_ISSUER: issuer, OIDC_CONFIG: JSON.stringify({ providers, key }) }
  const request = (path: string, init?: RequestInit) => worker.fetch(
    new Request(issuer + path, init) as Request<unknown, IncomingRequestCfProperties>, env, ctx)
  const api = (path: string, token: string, body?: object) => request(path, {
    method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const post = (args: Record<string, string>, route = 'token', origin = issuer) => {
    const body = new URLSearchParams(args).toString()
    return request('/oauth2/' + route, { method: 'POST', body, headers: { Origin: origin,
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', 'Content-Length': String(body.length) } })
  }
  const start = (provider: Provider, client: string, overrides = {}) => request('/oauth2/authorize?' + new URLSearchParams({
    client_id: client, redirect_uri: returnTo(client), state: 'app-state', response_type: 'code', nonce,
    code_challenge: challenge, code_challenge_method: 'S256', scope, identity_provider: provider, ...overrides,
  }))
  const seed = async (provider: Provider) => run(f.db, 'INSERT INTO oidc_accounts(provider_key, subject) VALUES (?,?)',
    await digest(`${provider}:${providers[provider].id}:${subject}`), f.member)
  async function startFlow(provider: Provider, client = web) {
    const res = await start(provider, client)
    expect(res.status).toBe(302)
    const url = new URL(res.headers.get('Location')!)
    expect(url.origin).toBe(origins[provider])
    expect(url.href).not.toContain(providers[provider].secret)
    const cookie = res.headers.get('Set-Cookie')!
    expect(cookie).toContain('Secure; HttpOnly; SameSite=Lax')
    const back = new URL(url.searchParams.get('redirect_uri')!)
    back.searchParams.set('state', url.searchParams.get('state')!)
    back.searchParams.set('code', 'provider-code')
    async function complete(overrides = {}, target = back, browser = cookie.split(';')[0]) {
      const send = (async (address: RequestInfo | URL, init?: RequestInit) => {
        if (String(address).includes('/v2/user/me')) {
          return Response.json({ id: Number(subject), kakao_account: { is_email_valid: true, is_email_verified: true,
            email: 'second@example.invalid' } })
        }
        const form = init?.body as URLSearchParams
        expect(form.get('client_id')).toBe(providers[provider].id)
        expect(await digest(form.get('code_verifier')!)).toBe(url.searchParams.get('code_challenge')!)
        expect(form.get('redirect_uri')).toBe(url.searchParams.get('redirect_uri'))
        const id_token = await new SignJWT({ sub: subject, iss: origins[provider], aud: providers[provider].id,
          nonce: url.searchParams.get('nonce'), email: 'second@example.invalid', email_verified: true,
          exp: Math.floor(Date.now() / 1000) + 300, ...overrides })
          .setProtectedHeader({ alg: 'RS256', kid: 'upstream' }).setIssuedAt().sign(upstream.privateKey)
        return Response.json({ id_token, access_token: 'local' })
      }) as typeof fetch
      const req = new Request(target, { headers: { Cookie: browser } })
      return oidc(req, env, target, (p, c, i, code, v, n) => exchangeProvider(p, c, i, code, v, n, send, keys))
    }
    return { back, complete }
  }
  async function grant(provider: Provider, client = web) {
    const flow = await startFlow(provider, client)
    const res = await flow.complete()
    const back = new URL(res.headers.get('Location')!)
    expect(back.searchParams.get('state')).toBe('app-state')
    expect(back.href.split('?')[0]).toBe(returnTo(client))
    expect(res.headers.get('Set-Cookie')).toContain('Max-Age=0')
    const code = back.searchParams.get('code')!
    expect(code).toBeTruthy()
    return { code, grant_type: 'authorization_code', code_verifier: verifier, client_id: client, redirect_uri: returnTo(client) }
  }
  return { ...f, request, api, post, start, seed, startFlow, grant }
}

type Tokens = { id_token: string; access_token: string; refresh_token: string }
const status = '/auth/v1/registration-status'
const score = '/api/v1/members/score'
const refresh = (token: string) => ({ grant_type: 'refresh_token', client_id: web, refresh_token: token })

for (const [provider, client] of [['Google', web], ['kakao', mobile]] as const) {
  test(`${provider} retains the imported member despite an email collision, with client-bound tokens`, async () => {
    const f = setup()
    try {
      await f.seed(provider)
      const doc = await (await f.request('/.well-known/openid-configuration')).json<{ issuer: string; jwks_uri: string }>()
      expect(doc.issuer).toBe(issuer)
      const publicKeys = await (await f.request(new URL(doc.jwks_uri).pathname)).json<{ keys: JsonWebKey[] }>()
      expect(publicKeys.keys[0]).not.toHaveProperty('d')
      const args = await f.grant(provider, client)
      for (const wrong of [{ redirect_uri: 'https://other.invalid/' }, { code_verifier: randomToken() },
        { client_id: client === web ? mobile : web, redirect_uri: returnTo(client === web ? mobile : web) }]) {
        expect((await f.post({ ...args, ...wrong })).status).toBe(400)
      }
      expect((await f.post(args, 'token', 'https://other.invalid')).status).toBe(403)
      const first = await f.post(args)
      expect(first.status).toBe(200)
      expect((await f.post(args)).status).toBe(400)
      const tokens = await first.json<Tokens>()
      const { payload } = await jwtVerify(tokens.id_token, createLocalJWKSet(publicKeys), { issuer, audience: client })
      expect(payload).toMatchObject({ sub: f.member, email: 'tester@example.invalid', nonce })
      expect(await (await f.api(status, tokens.id_token)).json()).toMatchObject({ data: { isRegistered: true, memberId: f.member } })
      expect((await f.api(status, tokens.access_token)).status).toBe(401)
      expect((await f.api(score, tokens.access_token)).status).toBe(200)
      expect((await f.api(score, tokens.id_token)).status).toBe(200)
      if (client === mobile) {
        expect((await f.api('/api/v1/logout', tokens.id_token, {})).status).toBe(200)
      } else {
        expect((await f.post({ client_id: client, token: tokens.refresh_token }, 'revoke')).status).toBe(200)
      }
      expect((await f.api(score, tokens.id_token)).status).toBe(401)
      expect((await f.post({ ...refresh(tokens.refresh_token), client_id: client })).status).toBe(400)
    } finally { f.close() }
  })
}

test('a rotated refresh cannot be replayed and only the compromised login is revoked', async () => {
  const f = setup()
  try {
    await f.seed('Google')
    const a = await (await f.post(await f.grant('Google'))).json<Tokens>()
    const b = await (await f.post(await f.grant('Google'))).json<Tokens>()
    const next = await (await f.post(refresh(a.refresh_token))).json<Tokens>()
    expect(next.refresh_token).not.toBe(a.refresh_token)
    expect((await f.api(score, next.id_token)).status).toBe(200)
    expect((await f.post(refresh(a.refresh_token))).status).toBe(400)
    expect((await f.api(score, next.access_token)).status).toBe(401)
    expect((await f.api(score, b.access_token)).status).toBe(200)
    await run(f.db, 'UPDATE members SET member_deleted_at=? WHERE member_id=?', '2026-01-01', f.member)
    expect((await f.api(score, b.access_token)).status).toBe(401)
    expect((await f.post(refresh(b.refresh_token))).status).toBe(400)
  } finally { f.close() }
})

test('a verified provider email alone cannot sign into another member or complete their registration', async () => {
  const f = setup()
  try {
    const collision = await (await f.post(await f.grant('Google'))).json<Tokens>()
    expect(await (await f.api(status, collision.id_token)).json()).toMatchObject({ data: { isRegistered: false } })
    expect((await f.api(score, collision.access_token)).status).toBe(401)
    const signup = { memberNickname: 'Newuser', memberBday: '2000-01-01', memberGender: 'F' }
    expect((await f.api('/auth/v1/sign-up', collision.id_token, signup)).status).toBe(409)
    const newUser = await f.startFlow('Google')
    const res = await newUser.complete({ sub: 'new', email: 'fresh@example.invalid' })
    const code = new URL(res.headers.get('Location')!).searchParams.get('code')!
    const user = await (await f.post({ grant_type: 'authorization_code', code, code_verifier: verifier,
      redirect_uri: returnTo(web), client_id: web })).json<Tokens>()
    expect((await f.api('/auth/v1/sign-up', user.id_token, signup)).status).toBe(200)
    expect((await f.api(score, user.access_token)).status).toBe(200)
    expect(await one(f.db, 'SELECT member_email FROM members WHERE member_nickname=?', 'Newuser')).toEqual({ member_email: 'fresh@example.invalid' })
  } finally { f.close() }
})

test('the login Preview accepts only its configured host and exact browser origin', async () => {
  const f = setup()
  try {
    const endpoint = '/.well-known/openid-configuration'
    for (const host of ['undabang.site', 'develop.preview.undabang.site', 'login-undabang-prod.pedogunu.workers.dev']) {
      const req = new Request(`https://${host}${endpoint}`) as Request<unknown, IncomingRequestCfProperties>
      expect((await worker.fetch(req, f.env, ctx)).status).toBe(404)
    }
    const preflight = (origin: string) => f.request(status, { method: 'OPTIONS',
      headers: { Origin: origin, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'Authorization' } })
    expect((await preflight(issuer)).status).toBe(204)
    expect((await preflight('https://develop-undabang-prod.pedogunu.workers.dev')).status).toBe(403)
    expect((await preflight('https://undabang.site')).status).toBe(403)
  } finally { f.close() }
})

test('the provider callback is tied to its browser, state, issuer, provider, audience and nonce', async () => {
  const f = setup()
  try {
    for (const extra of [{ code_challenge_method: 'plain' }, { state: '' }, { nonce: '' },
      { redirect_uri: issuer + '/wrong' }, { identity_provider: 'other' }]) {
      expect((await f.start('Google', web, extra)).status).toBe(400)
    }
    const { complete, back } = await f.startFlow('Google')
    expect((await complete({}, back, '')).status).toBe(400)
    expect((await complete({}, new URL(back.href.replace('/google?', '/kakao?')))).status).toBe(400)
    const changedState = new URL(back)
    changedState.searchParams.set('state', 'unrelated')
    expect((await complete({}, changedState)).status).toBe(400)
    for (const bad of [{ iss: 'https://other.invalid' }, { aud: 'other-client' }, { exp: 1 }]) {
      const reply = await complete(bad)
      expect(reply.status).toBe(400)
    }
    for (const bad of [{ nonce: 'different' }, { azp: 'other-client' }, { email_verified: false }]) {
      const reply = new URL((await complete(bad)).headers.get('Location')!)
      expect(reply.searchParams.get('error')).toBe('access_denied')
      expect(reply.searchParams.has('code')).toBe(false)
    }
    expect(await one(f.db, 'SELECT 1 FROM oidc_sessions')).toBeNull()
  } finally { f.close() }
})
