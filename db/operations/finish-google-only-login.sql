-- Run after the Google-only Worker is active and every legacy-only user with
-- an active membership has an approved Google login transfer.
CREATE TABLE login_identities_google_only (
  provider TEXT NOT NULL CHECK(provider = 'google'),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(provider,issuer,subject)
);

INSERT INTO login_identities_google_only(provider,issuer,subject,user_id,created_at)
SELECT provider,issuer,subject,user_id,created_at FROM login_identities WHERE provider='google';

DROP TABLE login_identities;
ALTER TABLE login_identities_google_only RENAME TO login_identities;
CREATE INDEX login_identity_user ON login_identities(user_id);

DELETE FROM oauth_states WHERE purpose='login:auth0';
PRAGMA foreign_key_check;
