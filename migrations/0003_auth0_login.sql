-- Keep existing identity ownership; an email never links a new Auth0 account.
CREATE TABLE login_identities_next (
  provider TEXT NOT NULL CHECK(provider IN ('google','microsoft','auth0')),
  issuer TEXT NOT NULL, subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL,
  PRIMARY KEY(provider,issuer,subject)
);
INSERT INTO login_identities_next SELECT * FROM login_identities;
DROP TABLE login_identities;
ALTER TABLE login_identities_next RENAME TO login_identities;
CREATE INDEX login_identity_user ON login_identities(user_id);
-- Require a fresh Auth0 login after switching the identity authority.
DELETE FROM sessions;
DELETE FROM oauth_states WHERE purpose LIKE 'login:%';
