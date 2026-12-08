-- Add per-user, per-day model usage aggregates for the administrator Usage
-- report. The existing model_usage table remains the organisation-wide daily
-- request quota counter. Apply after taking a D1 bookmark and before deploying
-- the Worker that writes and reads this table.
CREATE TABLE IF NOT EXISTS model_usage_user_daily (
  organisation_id TEXT NOT NULL REFERENCES organisations(id),
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0 CHECK(requests >= 0),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK(input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK(output_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK(cache_read_tokens >= 0),
  cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK(cache_write_tokens >= 0),
  reasoning_tokens INTEGER NOT NULL DEFAULT 0 CHECK(reasoning_tokens >= 0),
  PRIMARY KEY (organisation_id, user_id, day)
);
CREATE INDEX IF NOT EXISTS model_usage_user_daily_org_day ON model_usage_user_daily(organisation_id, day);
