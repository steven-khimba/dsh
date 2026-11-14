-- One-shot production operation. Execute as one D1 batch only after the
-- Estate migration gate is live, every estate_settings row is disabled and
-- no estate job is queued, retrying or running.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE estate_campaigns_rebuild (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  property_id TEXT NOT NULL,
  brand_version_id TEXT NOT NULL REFERENCES estate_brand_versions(id),
  version INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  property_revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('generating','draft','ready','approved','failed')),
  content_json TEXT NOT NULL DEFAULT '{}',
  issues_json TEXT NOT NULL DEFAULT '[]',
  photo_order_json TEXT NOT NULL DEFAULT '[]',
  crops_json TEXT NOT NULL DEFAULT '{}',
  asset_ids TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL REFERENCES users(id),
  updated_at INTEGER NOT NULL,
  approved_by TEXT REFERENCES users(id),
  approved_at INTEGER,
  UNIQUE (organisation_id, property_id, version)
);

CREATE TABLE estate_campaign_files_rebuild (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  campaign_id TEXT NOT NULL REFERENCES estate_campaigns_rebuild(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  bytes INTEGER NOT NULL,
  digest TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE estate_campaign_approvals_rebuild (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  campaign_id TEXT NOT NULL REFERENCES estate_campaigns_rebuild(id) ON DELETE CASCADE,
  campaign_revision INTEGER NOT NULL,
  property_revision INTEGER NOT NULL,
  brand_version_id TEXT NOT NULL REFERENCES estate_brand_versions(id),
  approved_by TEXT NOT NULL REFERENCES users(id),
  approved_at INTEGER NOT NULL
);

-- These inserts write no row when the production write pause is valid. If an
-- enabled agency or active job exists, omitted NOT NULL columns make the batch
-- fail and roll back before any canonical table is changed.
INSERT INTO estate_campaigns_rebuild(id)
SELECT 'migration-enabled-estate-guard' FROM estate_settings WHERE enabled=1 LIMIT 1;
INSERT INTO estate_campaigns_rebuild(id)
SELECT 'migration-active-job-guard' FROM estate_jobs WHERE status IN ('queued','retry','running') LIMIT 1;

INSERT INTO estate_campaigns_rebuild (
  id, organisation_id, property_id, brand_version_id, version, revision,
  property_revision, status, content_json, issues_json, photo_order_json,
  crops_json, asset_ids, created_by, created_at, updated_by, updated_at,
  approved_by, approved_at
)
SELECT
  id, organisation_id, property_id, brand_version_id, version, revision,
  property_revision, status, content_json, issues_json, photo_order_json,
  crops_json, asset_ids, created_by, created_at, updated_by, updated_at,
  approved_by, approved_at
FROM estate_campaigns;

INSERT INTO estate_campaign_files_rebuild (
  id, organisation_id, campaign_id, kind, filename, content_type, storage_key,
  bytes, digest, created_at
)
SELECT
  id, organisation_id, campaign_id, kind, filename, content_type, storage_key,
  bytes, digest, created_at
FROM estate_campaign_files;

INSERT INTO estate_campaign_approvals_rebuild (
  id, organisation_id, campaign_id, campaign_revision, property_revision,
  brand_version_id, approved_by, approved_at
)
SELECT
  id, organisation_id, campaign_id, campaign_revision, property_revision,
  brand_version_id, approved_by, approved_at
FROM estate_campaign_approvals;

DROP TABLE estate_campaign_approvals;
DROP TRIGGER estate_asset_storage_quota;
DROP TABLE estate_campaign_files;
DROP TABLE estate_campaigns;

ALTER TABLE estate_campaigns_rebuild RENAME TO estate_campaigns;
ALTER TABLE estate_campaign_files_rebuild RENAME TO estate_campaign_files;
ALTER TABLE estate_campaign_approvals_rebuild RENAME TO estate_campaign_approvals;

-- Keep the database-level write pause in force across the rename and through
-- post-migration verification/deployment. The resume operation removes these.
CREATE TRIGGER estate_campaigns_migration_pause_insert BEFORE INSERT ON estate_campaigns
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;
CREATE TRIGGER estate_campaigns_migration_pause_update BEFORE UPDATE ON estate_campaigns
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;
CREATE TRIGGER estate_campaigns_migration_pause_delete BEFORE DELETE ON estate_campaigns
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;
CREATE TRIGGER estate_campaign_files_migration_pause_insert BEFORE INSERT ON estate_campaign_files
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;
CREATE TRIGGER estate_campaign_files_migration_pause_update BEFORE UPDATE ON estate_campaign_files
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;
CREATE TRIGGER estate_campaign_files_migration_pause_delete BEFORE DELETE ON estate_campaign_files
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;
CREATE TRIGGER estate_campaign_approvals_migration_pause_insert BEFORE INSERT ON estate_campaign_approvals
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;
CREATE TRIGGER estate_campaign_approvals_migration_pause_update BEFORE UPDATE ON estate_campaign_approvals
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;
CREATE TRIGGER estate_campaign_approvals_migration_pause_delete BEFORE DELETE ON estate_campaign_approvals
BEGIN SELECT RAISE(ABORT,'Estate campaign migration in progress'); END;

CREATE TRIGGER estate_asset_storage_quota BEFORE INSERT ON estate_assets
WHEN (SELECT COALESCE(SUM(bytes),0) FROM estate_assets WHERE organisation_id=NEW.organisation_id AND deleted_at IS NULL)
   + (SELECT COALESCE(SUM(bytes),0) FROM estate_campaign_files WHERE organisation_id=NEW.organisation_id)
   + (SELECT COALESCE(SUM(bytes),0) FROM estate_storage_deletions WHERE organisation_id=NEW.organisation_id)
   + NEW.bytes > 1073741824
BEGIN SELECT RAISE(ABORT,'Agency property storage limit reached'); END;

CREATE TRIGGER estate_campaign_storage_quota BEFORE INSERT ON estate_campaign_files
WHEN (SELECT COALESCE(SUM(bytes),0) FROM estate_assets WHERE organisation_id=NEW.organisation_id AND deleted_at IS NULL)
   + (SELECT COALESCE(SUM(bytes),0) FROM estate_campaign_files WHERE organisation_id=NEW.organisation_id)
   + (SELECT COALESCE(SUM(bytes),0) FROM estate_storage_deletions WHERE organisation_id=NEW.organisation_id)
   + NEW.bytes > 1073741824
BEGIN SELECT RAISE(ABORT,'Agency property storage limit reached'); END;

PRAGMA foreign_key_check;
PRAGMA integrity_check;
