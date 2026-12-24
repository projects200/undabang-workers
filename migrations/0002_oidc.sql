-- Pre-seed the existing member UUID for each (provider, OAuth app, provider subject).
-- New users need a stable UUID before they complete /auth/v1/sign-up.
CREATE TABLE oidc_accounts (
  provider_key TEXT PRIMARY KEY NOT NULL,
  subject TEXT NOT NULL
);

-- A non-null challenge denotes an unredeemed authorization code. Only a successful
-- S256 exchange changes it into a refresh session; neither credential is stored raw.
CREATE TABLE oidc_sessions (
  sid TEXT PRIMARY KEY NOT NULL,
  issuer TEXT NOT NULL,
  client_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  signup_email TEXT,
  nonce TEXT,
  challenge TEXT,
  credential_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX oidc_expiry ON oidc_sessions(expires_at);

CREATE TABLE oidc_used_refresh (
  credential_hash TEXT PRIMARY KEY NOT NULL,
  sid TEXT NOT NULL REFERENCES oidc_sessions(sid) ON DELETE CASCADE
);
CREATE INDEX oidc_refresh_session ON oidc_used_refresh(sid);
CREATE TRIGGER oidc_rotate_refresh AFTER UPDATE OF credential_hash ON oidc_sessions
WHEN OLD.challenge IS NULL
BEGIN
  INSERT INTO oidc_used_refresh (credential_hash, sid) VALUES (OLD.credential_hash, OLD.sid);
END;
