-- Preserve customer records while removing the former identity-provider columns.
PRAGMA defer_foreign_keys = ON;
CREATE TABLE organisations_next (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  daily_model_requests INTEGER NOT NULL DEFAULT 100 CHECK(daily_model_requests > 0),
  created_at INTEGER NOT NULL, deleted_at INTEGER
);
INSERT INTO organisations_next SELECT id,name,daily_model_requests,created_at,deleted_at FROM organisations;
DROP TABLE organisations;
ALTER TABLE organisations_next RENAME TO organisations;

CREATE TABLE memberships_next (
  organisation_id TEXT NOT NULL REFERENCES organisations(id), user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK(role IN ('owner','admin','member')), status TEXT NOT NULL DEFAULT 'active',
  PRIMARY KEY (organisation_id,user_id)
);
INSERT INTO memberships_next SELECT organisation_id,user_id,role,status FROM memberships;
DROP TABLE memberships;
ALTER TABLE memberships_next RENAME TO memberships;

-- Old sessions and pending login flows must not survive the authentication change.
DELETE FROM sessions;
DELETE FROM oauth_states WHERE purpose='login';
CREATE TABLE sessions_next (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), organisation_id TEXT,
  expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
);
DROP TABLE sessions;
ALTER TABLE sessions_next RENAME TO sessions;
CREATE INDEX sessions_expiry ON sessions(expires_at);
DROP TABLE webhook_receipts;

CREATE TABLE login_identities (
  provider TEXT NOT NULL CHECK(provider IN ('google','microsoft')),
  issuer TEXT NOT NULL, subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL,
  PRIMARY KEY(provider,issuer,subject)
);
CREATE INDEX login_identity_user ON login_identities(user_id);
ALTER TABLE invitations ADD COLUMN redemption_id TEXT;
PRAGMA defer_foreign_keys = OFF;
