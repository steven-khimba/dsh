-- Apply before deploying the Paper appearance release.
ALTER TABLE user_preferences
  ADD COLUMN appearance TEXT NOT NULL DEFAULT 'system'
  CHECK(appearance IN ('system','light','dark'));
