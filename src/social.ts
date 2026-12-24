import { base64url, createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'

export type Provider = 'Google' | 'kakao'
type Client = { id: string; secret: string }
export type Providers = Record<Provider, Client>

const providers = {
  Google: {
    issuer: 'https://accounts.google.com', authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token', scope: 'openid email',
    keys: createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs')),
  },
  kakao: {
    issuer: 'https://kauth.kakao.com', authorize: 'https://kauth.kakao.com/oauth/authorize',
    token: 'https://kauth.kakao.com/oauth/token', scope: 'openid,account_email',
    keys: createRemoteJWKSet(new URL('https://kauth.kakao.com/.well-known/jwks.json')),
  },
}

export function randomToken() {
  return base64url.encode(crypto.getRandomValues(new Uint8Array(32)))
}

export async function digest(value: string) {
  return base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))
}

export function callbackPath(provider: Provider) {
  return '/oauth2/callback/' + provider.toLowerCase()
}

export async function authorizeProvider(provider: Provider, client: Client, issuer: string,
  state: string, nonce: string, verifier: string) {
  const p = providers[provider]
  const url = new URL(p.authorize)
  url.search = new URLSearchParams({
    client_id: client.id, redirect_uri: issuer + callbackPath(provider), response_type: 'code',
    scope: p.scope, state, nonce, prompt: 'select_account',
    code_challenge_method: 'S256', code_challenge: await digest(verifier),
  }).toString()
  return url.toString()
}

// Kakao's ID token can carry an email, but does not attest to its verification.
async function kakaoEmail(accessToken: unknown, sub: string, send: typeof fetch) {
  if (typeof accessToken !== 'string' || !accessToken) return null
  const res = await send('https://kapi.kakao.com/v2/user/me', {
    headers: { Authorization: 'Bearer ' + accessToken }, redirect: 'error', signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) return null
  const { id, kakao_account: account } = await res.json<{
    id: number; kakao_account?: { is_email_valid: boolean; is_email_verified: boolean; email: string }
  }>()
  return String(id) === sub && account?.is_email_valid === true && account.is_email_verified === true ? account.email : null
}

export async function exchangeProvider(provider: Provider, client: Client, issuer: string,
  code: string, verifier: string, nonce: string, send: typeof fetch = fetch, keys: JWTVerifyGetKey = providers[provider].keys) {
  const p = providers[provider]
  const response = await send(p.token, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: client.id, client_secret: client.secret,
      redirect_uri: issuer + callbackPath(provider), code, code_verifier: verifier }),
  })
  if (!response.ok) return null
  const tokens = await response.json<{ id_token?: string; access_token?: string }>()
  if (!tokens.id_token) return null
  const { payload } = await jwtVerify(tokens.id_token, keys, {
    algorithms: ['RS256'], issuer: p.issuer, audience: client.id, maxTokenAge: '10m', clockTolerance: 30,
    requiredClaims: ['exp', 'iat', 'sub', 'nonce'],
  })
  if (typeof payload.sub !== 'string' || !payload.sub || payload.nonce !== nonce ||
      (payload.azp !== undefined && payload.azp !== client.id) ||
      (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== client.id)) return null
  const key = await digest(`${provider}:${client.id}:${payload.sub}`)
  const email = provider === 'Google' ? (payload.email_verified === true ? payload.email : null)
    : await kakaoEmail(tokens.access_token, payload.sub, send)
  return { key, email: typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email) ? email : null }
}
