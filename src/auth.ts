import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose'
import type { MiddlewareHandler } from 'hono'
import { fail, one, run, type AppEnv } from './core'
import { authenticatedMember } from './sessions'

const jwks = new Map<string, JWTVerifyGetKey>()
function signingKeys(issuer: string) {
  let keys = jwks.get(issuer)
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`))
    jwks.set(issuer, keys)
  }
  return keys
}

const memberQuery = `SELECT member_id, member_email, member_deleted_at FROM members
  WHERE member_id = COALESCE((SELECT member_id FROM identities WHERE subject=?1), ?1)`
type Member = { member_id: string; member_email: string | null; member_deleted_at: string | null }

export function authenticate(resolveKeys = signingKeys): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const { DB, POOL_ID, CLIENT_IDS } = c.env
    const jwt = /^Bearer +([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(c.req.header('Authorization') ?? '')?.[1]
    if (!jwt) fail('AUTHENTICATION_FAILED')
    const isAuth = c.req.path.startsWith('/auth/')
    if (c.env.OIDC_ISSUER) {
      // A deployment has exactly one issuer. Never fall back to Cognito on verification failure.
      const session = await authenticatedMember(c.env, jwt, isAuth).catch(error => {
        if (error instanceof errors.JOSEError) fail('AUTHENTICATION_FAILED')
        throw error
      })
      c.set('sessionId', session.sid)
      c.set('memberId', session.subject)
      c.set('subject', session.subject)
      c.set('email', session.email ?? '')
      return next()
    }
    const issuer = `https://cognito-idp.ap-northeast-2.amazonaws.com/${POOL_ID}`
    let claims
    try {
      claims = (await jwtVerify(jwt, resolveKeys(issuer), {
        issuer, algorithms: ['RS256'], requiredClaims: ['exp', 'sub', 'token_use'],
      })).payload
    } catch (error) {
      if (error instanceof errors.JWKSTimeout || error instanceof TypeError) fail('SERVICE_UNAVAILABLE')
      if (error instanceof errors.JOSEError) fail('AUTHENTICATION_FAILED')
      throw error
    }
    // Android uses ID tokens throughout. The website uses access tokens only under /api.
    const client = claims.token_use === 'id' ? claims.aud : !isAuth && claims.token_use === 'access' ? claims.client_id : null
    if (typeof client !== 'string' || !CLIENT_IDS.split(',').includes(client) || !claims.sub ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(claims.sub)) fail('AUTHENTICATION_FAILED')
    const subject = claims.sub.toLowerCase()
    const email = typeof claims.email === 'string' && /^[^\s@]+@[^\s@]+$/.test(claims.email) ? claims.email : ''
    let member = await one<Member>(DB, memberQuery, subject)
    // Existing social accounts are linked during migration, not by trusting a request header
    // or an unverified email claim. Only a verified address may link a returning legacy user.
    if (!member && email && claims.email_verified === true) {
      await run(DB, `INSERT INTO identities(subject,member_id)
        SELECT ?,member_id FROM members WHERE member_email=? AND member_deleted_at IS NULL
        ON CONFLICT(subject) DO NOTHING`, subject, email)
      member = await one<Member>(DB, memberQuery, subject)
    }
    if (member?.member_deleted_at || (!member && !isAuth)) fail('AUTHENTICATION_FAILED')
    if (!member && c.req.path === '/auth/v1/sign-up') {
      const social = Array.isArray(claims.identities) && claims.identities.some(p => p?.providerName === 'Google' || p?.providerName === 'kakao')
      if (!email || (!social && claims.email_verified !== true)) fail('AUTHENTICATION_FAILED')
    }
    c.set('memberId', member?.member_id ?? subject)
    c.set('subject', subject)
    c.set('email', member?.member_email ?? email)
    await next()
  }
}
