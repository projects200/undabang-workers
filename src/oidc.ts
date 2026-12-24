import { errors, jwtVerify, SignJWT } from 'jose'
import type { Bindings } from './core'
import { authorizationCode, loginConfig, redeem, redirectFor, revokeSession } from './sessions'
import { authorizeProvider, callbackPath, digest, exchangeProvider, randomToken, type Provider } from './social'

const cookie = '__Host-undabang-flow'
const scopes = ['openid', 'profile', 'email', 'offline_access']
const tokenPattern = /^[A-Za-z0-9_-]{43}$/
const privateHeaders = {
  'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
}

function reject(error = 'invalid_request', status = 400) {
  return Response.json({ error }, { status, headers: privateHeaders })
}

function redirect(location: string, flow = '') {
  return new Response(null, { status: 302, headers: {
    ...privateHeaders, Location: location,
    'Set-Cookie': `${cookie}=${flow}; Max-Age=${flow ? 600 : 0}; Path=/; Secure; HttpOnly; SameSite=Lax`,
  } })
}

function duplicate(params: URLSearchParams) {
  return new Set(params.keys()).size !== [...params].length
}

async function authorize(env: Bindings, params: URLSearchParams) {
  const cfg = loginConfig(env)
  const client = params.get('client_id') ?? ''
  const destination = redirectFor(client, cfg.issuer)
  const provider = params.get('identity_provider')
  const challenge = params.get('code_challenge') ?? ''
  const state = params.get('state')
  const nonce = params.get('nonce')
  const requested = new Set(params.get('scope')?.split(' '))
  if (!destination || params.get('redirect_uri') !== destination || params.get('response_type') !== 'code' ||
      (provider !== 'Google' && provider !== 'kakao') || !tokenPattern.test(challenge) ||
      params.get('code_challenge_method') !== 'S256' || !state || state.length > 256 || !nonce || nonce.length > 256 ||
      requested.size !== scopes.length || scopes.some(s => !requested.has(s))) return reject()
  const flowId = randomToken()
  const upstreamNonce = randomToken()
  const verifier = randomToken()
  // The app's PKCE verifier stays in the app. A separate browser-bound transaction
  // protects the upstream exchange; neither verifier appears in the redirect URL.
  const flow = await new SignJWT({ client, challenge, state, nonce, provider, upstreamNonce, verifier })
    .setProtectedHeader({ ...cfg.header, typ: 'oauth-flow+jwt' }).setIssuer(cfg.issuer).setAudience('oauth-flow')
    .setJti(flowId).setIssuedAt().setExpirationTime('10m').sign(await cfg.privateKey)
  return redirect(await authorizeProvider(provider, cfg.providers[provider], cfg.issuer, flowId, upstreamNonce, verifier), flow)
}

type Flow = { client: string; challenge: string; nonce: string; state: string; provider: Provider;
  verifier: string; upstreamNonce: string }

async function callback(req: Request, url: URL, env: Bindings, exchange: typeof exchangeProvider) {
  const cfg = loginConfig(env)
  const signed = req.headers.get('Cookie')?.split(/;\s*/).find(c => c.startsWith(cookie + '='))?.slice(cookie.length + 1)
  if (!signed) return reject()
  const { payload } = await jwtVerify<Flow>(signed, cfg.verify, { issuer: cfg.issuer, audience: 'oauth-flow',
    typ: 'oauth-flow+jwt', algorithms: ['RS256'], requiredClaims: ['exp', 'jti'] })
  if (payload.jti !== url.searchParams.get('state') || url.pathname !== callbackPath(payload.provider)) return reject()
  const destination = redirectFor(payload.client, cfg.issuer)
  if (!destination) return reject()
  const back = new URL(destination)
  back.searchParams.set('state', payload.state)
  const code = url.searchParams.get('code')
  const identity = code && !url.searchParams.has('error') ? await exchange(payload.provider,
    cfg.providers[payload.provider], cfg.issuer, code, payload.verifier, payload.upstreamNonce) : null
  const grant = identity && await authorizationCode(env, payload.client, payload.challenge, payload.nonce, identity)
  if (grant) back.searchParams.set('code', grant)
  else back.searchParams.set('error', 'access_denied')
  return redirect(back.href)
}

async function tokenRequest(req: Request, env: Bindings, revoke: boolean) {
  if (req.method !== 'POST') return reject('invalid_request', 405)
  if (req.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/x-www-form-urlencoded') return reject()
  if (req.headers.has('Origin') && req.headers.get('Origin') !== env.OIDC_ISSUER) return reject('invalid_request', 403)
  const form = new URLSearchParams(await req.text())
  const client = form.get('client_id') ?? ''
  const destination = redirectFor(client, loginConfig(env).issuer)
  if (duplicate(form) || !destination) return reject()
  if (revoke) {
    const token = form.get('token') ?? ''
    if (tokenPattern.test(token)) await revokeSession(env, client, await digest(token))
    return new Response(null, { headers: privateHeaders })
  }
  const type = form.get('grant_type')
  if (type !== 'authorization_code' && type !== 'refresh_token') return reject('unsupported_grant_type')
  const credential = form.get(type === 'refresh_token' ? type : 'code') ?? ''
  const verifier = type === 'authorization_code' ? form.get('code_verifier') ?? '' : undefined
  if (!tokenPattern.test(credential) || (verifier !== undefined &&
      (form.get('redirect_uri') !== destination || !/^[\w.~-]{43,128}$/.test(verifier)))) return reject('invalid_grant')
  const result = await redeem(env, client, credential, verifier)
  return result ? Response.json(result, { headers: privateHeaders }) : reject('invalid_grant')
}

export async function oidc(req: Request, env: Bindings, url: URL, exchange = exchangeProvider) {
  const { pathname: path, origin } = url
  if (origin !== env.OIDC_ISSUER) return reject('not_found', 404)
  const cfg = loginConfig(env)
  if (url.href.length > 8192 || duplicate(url.searchParams)) return reject()
  if (path === '/oauth2/token' || path === '/oauth2/revoke') {
    const length = Number(req.headers.get('content-length') ?? 'NaN')
    if (req.body && (!Number.isSafeInteger(length) || length > 8192)) return reject('invalid_request', 413)
    return tokenRequest(req, env, path === '/oauth2/revoke')
  }
  if (req.method !== 'GET') return reject('invalid_request', 405)
  if (path === '/.well-known/openid-configuration') return Response.json({
    issuer: origin, authorization_endpoint: origin + '/oauth2/authorize', token_endpoint: origin + '/oauth2/token',
    jwks_uri: origin + '/.well-known/jwks.json', revocation_endpoint: origin + '/oauth2/revoke',
    response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
    grant_types_supported: ['authorization_code', 'refresh_token'], scopes_supported: scopes,
    token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
  }, { headers: privateHeaders })
  if (path === '/.well-known/jwks.json') return Response.json(cfg.jwks, { headers: privateHeaders })
  if (path === '/oauth2/authorize') return authorize(env, url.searchParams)
  if (path === callbackPath('Google') || path === callbackPath('kakao')) {
    try { return await callback(req, url, env, exchange) }
    catch (error) {
      if (error instanceof errors.JWKSTimeout || error instanceof TypeError || error instanceof DOMException) {
        return reject('temporarily_unavailable', 503)
      }
      if (error instanceof errors.JOSEError) return reject()
      throw error
    }
  }
  return reject('not_found', 404)
}
