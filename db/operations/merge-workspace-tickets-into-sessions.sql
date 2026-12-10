-- Merge workspace_tickets into workspace_sessions (approved 2026-12-09,
-- docs/TABLE-APPROVALS.md). One-time launch tickets become kind='ticket'
-- rows; existing browser sessions gain kind='session' via the column
-- default. Apply ONCE as one D1 batch per existing database before deploying
-- code that reads the merged shape:
--   npx wrangler d1 execute dsh-office --remote --file db/operations/merge-workspace-tickets-into-sessions.sql
-- A token collision fails and rolls back the batch instead of discarding an
-- outstanding ticket. This operation is intentionally not idempotent.
ALTER TABLE workspace_sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'session' CHECK(kind IN ('ticket','session'));
INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent,kind)
  SELECT token_hash,workspace_id,session_hash,expires_at,launch_intent,'ticket' FROM workspace_tickets;
DROP TABLE workspace_tickets;
CREATE INDEX IF NOT EXISTS workspace_sessions_expiry ON workspace_sessions(expires_at);
