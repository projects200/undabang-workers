import { createLocalJWKSet, importJWK, jwtVerify, SignJWT, type JWK } from 'jose'
import { fail, one, run, stmt, type Bindings } from './core'
import { digest, randomToken, type Providers } from './social'

const web = 'undabang-web'
const android = 'undabang-android'
const signingAlgorithm = 'RS256'
const lifetime = 600
const configs = new WeakMap<Bindings, ReturnType<typeof parseConfig>>()

function parseConfig(env: Bindings) {
  if (!env.OIDC_ISSUER || !env.OIDC_CONFIG) fail('SERVICE_UNAVAILABLE')
  const { providers, key } = JSON.parse(env.OIDC_CONFIG) as { providers: Providers; key: JWK }
  const { kid, kty, n, e } = key
  const jwks = { keys: [{ kty, kid, n, e, alg: signingAlgorithm, use: 'sig' }] }
  return {
    issuer: env.OIDC_ISSUER, providers, jwks, verify: createLocalJWKSet(jwks),
    privateKey: importJWK(key, signingAlgorithm), header: { alg: signingAlgorithm, kid },
  }
}

export function loginConfig(env: Bindings) {
  let config = configs.get(env)
  if (!config) {
    config = parseConfig(env)
    configs.set(env, config)
  }
  return config
}

export function redirectFor(client: string, issuer: string) {
  if (client === web) return issuer + '/auth/callback'
  if (client === android) return 'com.project200.undabang://callback'
  return null
}

export async function authorizationCode(env: Bindings, client: string, challenge: string, nonce: string | null,
  identity: { key: string; email: string | null }) {
  const db = env.DB
  const linked = await one<{ subject: string; deleted: string | null }>(db,
    `SELECT a.subject, m.member_deleted_at AS deleted FROM oidc_accounts a
     LEFT JOIN members m ON m.member_id = a.subject WHERE a.provider_key = ?`, identity.key)
  if (linked?.deleted || (!linked && !identity.email)) return null
  const code = randomToken()
  const now = Date.now()
  // A concurrent first login uses the winner's UUID. An email match never establishes ownership.
  await db.batch([
    stmt(db, 'DELETE FROM oidc_sessions WHERE expires_at <= ?', now),
    stmt(db, 'INSERT INTO oidc_accounts (provider_key,subject) VALUES (?,?) ON CONFLICT(provider_key) DO NOTHING',
      identity.key, linked?.subject ?? crypto.randomUUID()),
    stmt(db, `INSERT INTO oidc_sessions (sid,issuer,client_id,subject,signup_email,nonce,challenge,credential_hash,expires_at)
      SELECT ?,?,?,a.subject,CASE WHEN m.member_id IS NULL THEN ? END,?,?,?,? FROM oidc_accounts a
      LEFT JOIN members m ON m.member_id=a.subject WHERE a.provider_key=? AND m.member_deleted_at IS NULL`,
      crypto.randomUUID(), env.OIDC_ISSUER, client, identity.email, nonce, challenge, await digest(code), now + 90_000, identity.key),
  ])
  return code
}

export function revokeSession(env: Bindings, client: string, hash: string) {
  return run(env.DB, `DELETE FROM oidc_sessions WHERE issuer=?1 AND client_id=?2 AND challenge IS NULL
    AND (credential_hash=?3 OR sid=(SELECT sid FROM oidc_used_refresh WHERE credential_hash=?3))`,
    env.OIDC_ISSUER, client, hash)
}

type Grant = { sid: string; subject: string; nonce: string | null; signup_email: string | null; expires_at: number }

export async function redeem(env: Bindings, client: string, credential: string, verifier?: string) {
  const hash = await digest(credential)
  const refresh = randomToken()
  const now = Date.now()
  const challenge = verifier ? await digest(verifier) : null
  const grant = await one<Grant>(env.DB, `UPDATE oidc_sessions SET credential_hash=?1, challenge=NULL,
    expires_at=CASE WHEN challenge IS NOT NULL THEN ?2 ELSE expires_at END
    WHERE issuer=?3 AND client_id=?4 AND credential_hash=?5 AND expires_at>?6 AND challenge IS ?7
    AND NOT EXISTS (SELECT 1 FROM members WHERE member_id=oidc_sessions.subject AND member_deleted_at IS NOT NULL)
    RETURNING sid,subject,nonce,signup_email,expires_at`, await digest(refresh), now + 30 * 86400_000,
    env.OIDC_ISSUER, client, hash, now, challenge)
  if (!grant) {
    // A spent refresh token revokes that login, never the member's other devices.
    if (!verifier) await revokeSession(env, client, hash)
    return null
  }
  const config = loginConfig(env)
  const key = await config.privateKey
  const seconds = Math.floor(now / 1000)
  const expires = Math.min(seconds + lifetime, Math.floor(grant.expires_at / 1000))
  const claims = { sid: grant.sid, client_id: client }
  const email = (await one<{ member_email: string | null }>(env.DB,
    'SELECT member_email FROM members WHERE member_id=?', grant.subject))?.member_email ?? grant.signup_email
  const sign = (kind: 'id' | 'access') => new SignJWT({
    ...claims, token_use: kind,
    ...(kind === 'id' && email ? { email } : {}),
    ...(kind === 'id' && grant.nonce ? { nonce: grant.nonce } : {}),
  }).setProtectedHeader({ ...config.header, typ: kind === 'id' ? 'JWT' : 'at+jwt' })
    .setIssuer(config.issuer).setSubject(grant.subject).setAudience(kind === 'id' ? client : 'undabang-api')
    .setIssuedAt(seconds).setExpirationTime(expires).setJti(crypto.randomUUID()).sign(key)
  const [id_token, access_token] = await Promise.all([sign('id'), sign('access')])
  return { token_type: 'Bearer', id_token, access_token, refresh_token: refresh, expires_in: expires - seconds,
    scope: 'openid profile email offline_access' }
}

export async function authenticatedMember(env: Bindings, jwt: string, isAuth: boolean) {
  const config = loginConfig(env)
  const { payload, protectedHeader } = await jwtVerify(jwt, config.verify, {
    algorithms: [signingAlgorithm], issuer: config.issuer, requiredClaims: ['sub', 'iat', 'exp', 'sid', 'client_id'],
  })
  const id = payload.token_use === 'id'
  if ((payload.client_id !== web && payload.client_id !== android) || typeof payload.sid !== 'string' ||
      (id ? protectedHeader.typ !== 'JWT' || payload.aud !== payload.client_id
        : isAuth || payload.token_use !== 'access' || protectedHeader.typ !== 'at+jwt' || payload.aud !== 'undabang-api')) {
    fail('AUTHENTICATION_FAILED')
  }
  const session = await one<{ sid: string; subject: string; email: string | null; registered: number }>(env.DB,
    `SELECT s.sid, s.subject, COALESCE(m.member_email,s.signup_email) AS email, m.member_id IS NOT NULL AS registered
     FROM oidc_sessions s LEFT JOIN members m ON m.member_id=s.subject
     WHERE s.sid=? AND s.issuer=? AND s.client_id=? AND s.subject=? AND s.challenge IS NULL AND s.expires_at>?
       AND m.member_deleted_at IS NULL`, payload.sid, config.issuer, payload.client_id, payload.sub, Date.now())
  if (!session || (!isAuth && !session.registered)) fail('AUTHENTICATION_FAILED')
  return session
}
