PRAGMA foreign_keys = ON;
CREATE TABLE organisations (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, workos_id TEXT NOT NULL UNIQUE,
  daily_model_requests INTEGER NOT NULL DEFAULT 100 CHECK(daily_model_requests > 0),
  created_at INTEGER NOT NULL, deleted_at INTEGER
);
CREATE TABLE users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE memberships (
  organisation_id TEXT NOT NULL REFERENCES organisations(id), user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK(role IN ('owner','admin','member')), status TEXT NOT NULL DEFAULT 'active',
  workos_id TEXT UNIQUE, PRIMARY KEY (organisation_id,user_id)
);
CREATE TABLE invitations (
  id TEXT PRIMARY KEY, organisation_id TEXT NOT NULL REFERENCES organisations(id), email TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('owner','admin','member')), token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL, expires_at INTEGER NOT NULL, redeemed_at INTEGER
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), organisation_id TEXT,
  workos_session_id TEXT, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE oauth_states (
  state_hash TEXT PRIMARY KEY, purpose TEXT NOT NULL, session_hash TEXT,
  payload TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY, organisation_id TEXT NOT NULL REFERENCES organisations(id),
  user_id TEXT NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL, deleted_at INTEGER
);
CREATE UNIQUE INDEX one_active_workspace ON workspaces(organisation_id,user_id) WHERE deleted_at IS NULL;
CREATE TABLE workspace_tickets (
  token_hash TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE, expires_at INTEGER NOT NULL
);
CREATE TABLE workspace_sessions (
  token_hash TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE, expires_at INTEGER NOT NULL
);
CREATE TABLE connections (
  id TEXT PRIMARY KEY, organisation_id TEXT NOT NULL, user_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('google','microsoft')), subject TEXT NOT NULL,
  email TEXT NOT NULL, scopes TEXT NOT NULL, status TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(organisation_id,user_id,provider)
);
CREATE TABLE model_usage (
  organisation_id TEXT NOT NULL, day TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (organisation_id,day)
);
CREATE TABLE audit_events (
  id TEXT PRIMARY KEY, organisation_id TEXT, user_id TEXT, action TEXT NOT NULL,
  target_id TEXT, outcome TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE webhook_receipts (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL);
CREATE INDEX sessions_expiry ON sessions(expires_at);
CREATE INDEX audit_organisation ON audit_events(organisation_id,created_at);
