-- Indexes for scheduled maintenance and campaign-approval lookups.
-- Canonical definitions now live in db/schema.sql; this file exists only so
-- databases created before them can be brought up to date. Apply once per
-- existing database (idempotent):
--   npx wrangler d1 execute dsh-office --remote --file db/operations/add-maintenance-indexes.sql
CREATE INDEX IF NOT EXISTS workspace_tickets_expiry ON workspace_tickets(expires_at);
CREATE INDEX IF NOT EXISTS workspace_sessions_expiry ON workspace_sessions(expires_at);
CREATE INDEX IF NOT EXISTS estate_campaign_approvals_campaign ON estate_campaign_approvals(campaign_id,organisation_id);
CREATE INDEX IF NOT EXISTS invitations_organisation ON invitations(organisation_id);
CREATE INDEX IF NOT EXISTS invitations_expiry ON invitations(expires_at) WHERE redeemed_at IS NULL;
