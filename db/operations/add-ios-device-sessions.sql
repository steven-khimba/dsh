-- Apply as one D1 batch before deploying gateway code that uses token_kind.
-- Existing sessions remain browser sessions; their tokens and expiry are preserved.
ALTER TABLE sessions ADD COLUMN token_kind TEXT NOT NULL DEFAULT 'browser' CHECK(token_kind IN ('browser','ios'));
ALTER TABLE sessions ADD COLUMN device_id TEXT;
ALTER TABLE sessions ADD COLUMN access_hash TEXT;
ALTER TABLE sessions ADD COLUMN access_expires_at INTEGER;
ALTER TABLE sessions ADD COLUMN refresh_hash TEXT;
ALTER TABLE sessions ADD COLUMN absolute_expires_at INTEGER;
ALTER TABLE sessions ADD COLUMN previous_refresh_hash TEXT;
ALTER TABLE sessions ADD COLUMN refresh_request_id TEXT;
ALTER TABLE sessions ADD COLUMN refresh_recovery_until INTEGER;
ALTER TABLE sessions ADD COLUMN refresh_recovery_payload TEXT;
ALTER TABLE sessions ADD COLUMN last_used_at INTEGER;
CREATE UNIQUE INDEX sessions_ios_device ON sessions(device_id) WHERE token_kind='ios';
CREATE UNIQUE INDEX sessions_ios_access ON sessions(access_hash) WHERE token_kind='ios';
CREATE UNIQUE INDEX sessions_ios_refresh ON sessions(refresh_hash) WHERE token_kind='ios';
CREATE UNIQUE INDEX sessions_ios_previous_refresh ON sessions(previous_refresh_hash) WHERE token_kind='ios';
