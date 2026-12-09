PRAGMA foreign_keys = ON;

CREATE TABLE organisations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  daily_model_requests INTEGER NOT NULL DEFAULT 100 CHECK(daily_model_requests > 0),
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE TABLE organisation_logos (
  organisation_id TEXT PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  image BLOB NOT NULL CHECK(length(image) BETWEEN 1 AND 262144)
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE memberships (
  organisation_id TEXT NOT NULL REFERENCES organisations(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK(role IN ('owner','admin','member')),
  status TEXT NOT NULL DEFAULT 'active',
  access_generation INTEGER NOT NULL DEFAULT 1 CHECK(access_generation > 0),
  PRIMARY KEY (organisation_id,user_id)
);

CREATE TABLE invitations (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id),
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('owner','admin','member')),
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  redeemed_at INTEGER,
  redemption_id TEXT
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  organisation_id TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  token_kind TEXT NOT NULL DEFAULT 'browser' CHECK(token_kind IN ('browser','ios')),
  device_id TEXT,
  access_hash TEXT,
  access_expires_at INTEGER,
  refresh_hash TEXT,
  absolute_expires_at INTEGER,
  previous_refresh_hash TEXT,
  refresh_request_id TEXT,
  refresh_recovery_until INTEGER,
  refresh_recovery_payload TEXT,
  last_used_at INTEGER
);
CREATE INDEX sessions_expiry ON sessions(expires_at);
CREATE UNIQUE INDEX sessions_ios_device ON sessions(device_id) WHERE token_kind='ios';
CREATE UNIQUE INDEX sessions_ios_access ON sessions(access_hash) WHERE token_kind='ios';
CREATE UNIQUE INDEX sessions_ios_refresh ON sessions(refresh_hash) WHERE token_kind='ios';
CREATE UNIQUE INDEX sessions_ios_previous_refresh ON sessions(previous_refresh_hash) WHERE token_kind='ios';


CREATE TABLE oauth_states (
  state_hash TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  session_hash TEXT,
  payload TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE login_identities (
  provider TEXT NOT NULL CHECK(provider IN ('google','apple')),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  provider_credential_encrypted TEXT,
  CHECK(provider_credential_encrypted IS NULL OR
    (provider='apple' AND length(provider_credential_encrypted) BETWEEN 1 AND 32768)),
  PRIMARY KEY(provider,issuer,subject)
);
CREATE INDEX login_identity_user ON login_identities(user_id);

CREATE TABLE user_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  appearance TEXT NOT NULL DEFAULT 'system' CHECK(appearance IN ('system','light','dark')),
  updated_at INTEGER NOT NULL,
  native_ai_consent_version TEXT,
  native_ai_consented_at INTEGER
);

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE UNIQUE INDEX one_active_workspace ON workspaces(organisation_id,user_id) WHERE deleted_at IS NULL;

CREATE TABLE workspace_tickets (
  token_hash TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  launch_intent TEXT
);

CREATE TABLE workspace_sessions (
  token_hash TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  launch_intent TEXT
);
CREATE INDEX workspace_tickets_expiry ON workspace_tickets(expires_at);
CREATE INDEX workspace_sessions_expiry ON workspace_sessions(expires_at);

-- organisation_id/user_id intentionally carry no FOREIGN KEY: organisations
-- are soft-deleted (deleted_at) rather than removed, and every access path
-- re-joins organisations/memberships with deleted_at IS NULL. Adding FKs here
-- would require table rebuilds on existing databases for no runtime gain.
CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('google','microsoft')),
  subject TEXT NOT NULL,
  email TEXT NOT NULL,
  scopes TEXT NOT NULL,
  status TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(organisation_id,user_id,provider)
);

-- No FK by design (see the connections note above); the writer verifies the
-- organisation exists, and scheduled maintenance prunes counters older than
-- the reporting retention window.
CREATE TABLE model_usage (
  organisation_id TEXT NOT NULL,
  day TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (organisation_id,day)
);

CREATE TABLE model_usage_user_daily (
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
CREATE INDEX model_usage_user_daily_org_day ON model_usage_user_daily(organisation_id, day);

CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  organisation_id TEXT,
  user_id TEXT,
  action TEXT NOT NULL,
  target_id TEXT,
  outcome TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX audit_organisation ON audit_events(organisation_id,created_at);

CREATE TABLE estate_settings (
  voice_enabled INTEGER NOT NULL DEFAULT 0 CHECK(voice_enabled IN (0,1)),
  email_addresses_json TEXT NOT NULL DEFAULT '[]',
  valuation_learning_json TEXT NOT NULL DEFAULT '{}',
  valuation_learning_revision INTEGER NOT NULL DEFAULT 1,
  organisation_id TEXT PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  enabled_at INTEGER NOT NULL,
  enabled_by TEXT NOT NULL REFERENCES users(id),
  active_brand_id TEXT
);

CREATE TABLE estate_brand_versions (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK(status IN ('analysing','draft','active','superseded','failed')),
  source_asset_ids TEXT NOT NULL DEFAULT '[]',
  human_specification TEXT,
  specification_json TEXT,
  observations_json TEXT NOT NULL DEFAULT '[]',
  conflicts_json TEXT NOT NULL DEFAULT '[]',
  missing_assets_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  activated_by TEXT REFERENCES users(id),
  activated_at INTEGER,
  analysis_job_id TEXT REFERENCES estate_jobs(id),
  UNIQUE (organisation_id, version)
);
CREATE UNIQUE INDEX estate_one_active_brand ON estate_brand_versions(organisation_id) WHERE status='active';
CREATE UNIQUE INDEX estate_brand_analysis_job_owner ON estate_brand_versions(analysis_job_id) WHERE analysis_job_id IS NOT NULL;

CREATE TABLE estate_assets (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  property_id TEXT,
  brand_version_id TEXT REFERENCES estate_brand_versions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('photo','floor_plan','ber','particulars','brand','font','logo','guideline','example','generated_spec','other','voice_note','transcript')),
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  bytes INTEGER NOT NULL,
  digest TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  delete_requested_at INTEGER,
  deleted_at INTEGER,
  is_generated INTEGER NOT NULL DEFAULT 0 CHECK(is_generated IN (0,1)),
  generated_by_job_id TEXT REFERENCES estate_jobs(id),
  CHECK((property_id IS NOT NULL) != (brand_version_id IS NOT NULL))
);
CREATE INDEX estate_assets_property ON estate_assets(organisation_id,property_id,created_at);
CREATE INDEX estate_assets_brand ON estate_assets(organisation_id,brand_version_id,created_at);
CREATE INDEX estate_assets_provenance ON estate_assets(organisation_id,is_generated,brand_version_id,created_at);
CREATE INDEX estate_assets_generated_job ON estate_assets(organisation_id,brand_version_id,generated_by_job_id,deleted_at);

CREATE TABLE estate_campaigns (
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

CREATE TABLE estate_campaign_files (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  campaign_id TEXT NOT NULL REFERENCES estate_campaigns(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  bytes INTEGER NOT NULL,
  digest TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX estate_campaign_files_campaign_lookup
  ON estate_campaign_files(organisation_id,campaign_id,created_at);

-- No FK by design (see the connections note above); rows are a deletion
-- queue keyed by storage_key and are removed as R2 deletions complete.
CREATE TABLE estate_storage_deletions (
  storage_key TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK(bytes>=0),
  created_at INTEGER NOT NULL
);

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

CREATE TABLE estate_campaign_approvals (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  campaign_id TEXT NOT NULL REFERENCES estate_campaigns(id) ON DELETE CASCADE,
  campaign_revision INTEGER NOT NULL,
  property_revision INTEGER NOT NULL,
  brand_version_id TEXT NOT NULL REFERENCES estate_brand_versions(id),
  approved_by TEXT NOT NULL REFERENCES users(id),
  approved_at INTEGER NOT NULL
);
CREATE INDEX estate_campaign_approvals_campaign ON estate_campaign_approvals(campaign_id,organisation_id);
CREATE INDEX invitations_organisation ON invitations(organisation_id);
CREATE INDEX invitations_expiry ON invitations(expires_at) WHERE redeemed_at IS NULL;

CREATE TABLE estate_jobs (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  workspace_id TEXT,
  type TEXT NOT NULL CHECK(type IN ('brand_analysis','property_extraction','property_assistant','campaign_render','property_transcription')),
  target_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','retry','succeeded','failed','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT,
  snapshot_json TEXT NOT NULL,
  result_json TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  updated_at INTEGER NOT NULL,
  retry_of TEXT REFERENCES estate_jobs(id),
  UNIQUE (organisation_id, type, idempotency_key)
);
CREATE INDEX estate_jobs_status ON estate_jobs(status,updated_at);
CREATE UNIQUE INDEX estate_job_one_retry ON estate_jobs(retry_of) WHERE retry_of IS NOT NULL;
CREATE TRIGGER estate_job_access_guard BEFORE INSERT ON estate_jobs
WHEN NOT EXISTS(
  SELECT 1
  FROM memberships access
  JOIN estate_settings settings ON settings.organisation_id=access.organisation_id
  JOIN organisations organisation ON organisation.id=access.organisation_id
  WHERE access.organisation_id=NEW.organisation_id
    AND access.user_id=NEW.actor_user_id
    AND access.status='active'
    AND settings.enabled=1
    AND organisation.deleted_at IS NULL
)
BEGIN SELECT RAISE(ABORT,'Estate job access changed'); END;

CREATE TRIGGER estate_job_asset_guard BEFORE INSERT ON estate_jobs
WHEN EXISTS(
  SELECT 1
  FROM json_each(NEW.snapshot_json,'$.assetIds') input
  LEFT JOIN estate_assets asset
    ON asset.id=input.value
   AND asset.organisation_id=NEW.organisation_id
   AND asset.deleted_at IS NULL
   AND asset.delete_requested_at IS NULL
  WHERE asset.id IS NULL
)
BEGIN SELECT RAISE(ABORT,'Estate job asset unavailable'); END;

CREATE TABLE estate_property_messages (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  property_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK(role IN ('user','assistant')),
  content TEXT NOT NULL,
  job_id TEXT REFERENCES estate_jobs(id) DEFERRABLE INITIALLY DEFERRED,
  created_at INTEGER NOT NULL
);
CREATE INDEX estate_property_messages_property_history
  ON estate_property_messages(organisation_id,property_id,created_at DESC);

CREATE TABLE estate_history (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  property_id TEXT,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  target_id TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX estate_history_property ON estate_history(organisation_id,property_id,created_at DESC);
CREATE TABLE estate_operation_receipts (
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(organisation_id,user_id,operation_id)
);
CREATE INDEX estate_operation_receipts_expiry ON estate_operation_receipts(created_at);
CREATE INDEX estate_jobs_target_updated ON estate_jobs(organisation_id,type,target_id,created_at DESC);
CREATE INDEX IF NOT EXISTS estate_jobs_extraction_revision ON estate_jobs(organisation_id,type,target_id,(CAST(json_extract(snapshot_json,'$.property.revision') AS INTEGER)));

CREATE TABLE office_drafts (
  organisation_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL,
  resource_id TEXT,
  base_revision TEXT NOT NULL,
  revision TEXT NOT NULL,
  data_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (organisation_id, user_id, id),
  FOREIGN KEY (organisation_id, user_id) REFERENCES memberships(organisation_id, user_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS office_drafts_expiry ON office_drafts(updated_at);

CREATE TRIGGER IF NOT EXISTS office_drafts_membership_revoked
AFTER UPDATE OF status ON memberships
WHEN NEW.status <> 'active'
BEGIN
  DELETE FROM office_drafts WHERE organisation_id=NEW.organisation_id AND user_id=NEW.user_id;
END;

CREATE TRIGGER IF NOT EXISTS office_drafts_brand_role_removed
AFTER UPDATE OF role ON memberships
WHEN NEW.role NOT IN ('owner', 'admin')
BEGIN
  DELETE FROM office_drafts WHERE organisation_id=NEW.organisation_id AND user_id=NEW.user_id AND kind='brand';
END;

CREATE TRIGGER IF NOT EXISTS office_drafts_brand_deleted
AFTER DELETE ON estate_brand_versions
BEGIN
  DELETE FROM office_drafts WHERE organisation_id=OLD.organisation_id AND resource_id=OLD.id AND kind='brand';
END;

CREATE TRIGGER IF NOT EXISTS office_drafts_workspace_deleted
AFTER UPDATE OF deleted_at ON workspaces
WHEN NEW.deleted_at IS NOT NULL
BEGIN
  DELETE FROM office_drafts WHERE organisation_id=NEW.organisation_id AND user_id=NEW.user_id AND kind IN ('chat', 'schedule');
END;

CREATE TABLE estate_voice_drafts (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  property_id TEXT,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  expected_chunks INTEGER CHECK(expected_chunks BETWEEN 1 AND 720)
);
CREATE INDEX estate_voice_drafts_owner ON estate_voice_drafts(organisation_id,user_id,property_id,updated_at);
CREATE TABLE estate_voice_chunks (
  draft_id TEXT NOT NULL REFERENCES estate_voice_drafts(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  digest TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  PRIMARY KEY (draft_id,chunk_index)
);
CREATE TABLE estate_voice_notes (
  asset_id TEXT PRIMARY KEY REFERENCES estate_assets(id) ON DELETE CASCADE,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  property_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  operation_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  draft_id TEXT UNIQUE,
  provider_json TEXT,
  UNIQUE (organisation_id,user_id,operation_key)
);
CREATE INDEX estate_voice_notes_property ON estate_voice_notes(organisation_id,property_id);
CREATE TABLE estate_transcripts (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  property_id TEXT NOT NULL,
  source_asset_id TEXT NOT NULL REFERENCES estate_voice_notes(asset_id) ON DELETE CASCADE,
  document_asset_id TEXT NOT NULL REFERENCES estate_assets(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision>0),
  segments_json TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  UNIQUE(source_asset_id,revision)
);
CREATE TABLE estate_voice_quota (
  source_asset_id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  utc_day INTEGER NOT NULL,
  seconds INTEGER NOT NULL CHECK(seconds>0)
);
CREATE INDEX estate_voice_quota_day ON estate_voice_quota(organisation_id,utc_day);
CREATE TRIGGER estate_voice_draft_chunk_cleanup BEFORE DELETE ON estate_voice_drafts
BEGIN
  INSERT OR IGNORE INTO estate_storage_deletions(storage_key,organisation_id,bytes,created_at)
  SELECT storage_key,OLD.organisation_id,bytes,unixepoch() FROM estate_voice_chunks WHERE draft_id=OLD.id;
END;
CREATE TRIGGER estate_voice_note_source_deleted AFTER UPDATE OF delete_requested_at ON estate_assets
WHEN OLD.kind='voice_note' AND OLD.delete_requested_at IS NULL AND NEW.delete_requested_at IS NOT NULL
BEGIN
  UPDATE estate_assets SET delete_requested_at=NEW.delete_requested_at
  WHERE id IN (SELECT document_asset_id FROM estate_transcripts WHERE source_asset_id=NEW.id)
    AND deleted_at IS NULL AND delete_requested_at IS NULL;
  UPDATE estate_voice_notes SET provider_json=NULL WHERE asset_id=NEW.id;
  UPDATE estate_transcripts SET segments_json='[]' WHERE source_asset_id=NEW.id;
END;

CREATE TABLE estate_draft_material (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  property_id TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('photo','floor_plan','ber','particulars','other')),
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  bytes INTEGER NOT NULL CHECK(bytes>0),
  digest TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  delete_requested_at INTEGER,
  UNIQUE(organisation_id,user_id,operation_id)
);
CREATE INDEX estate_draft_material_owner ON estate_draft_material(organisation_id,user_id,created_at);
CREATE INDEX estate_draft_material_expiry ON estate_draft_material(created_at);
CREATE TRIGGER estate_draft_material_cleanup BEFORE DELETE ON estate_draft_material
WHEN OLD.property_id IS NULL
BEGIN
  INSERT OR IGNORE INTO estate_storage_deletions(storage_key,organisation_id,bytes,created_at)
  SELECT OLD.storage_key,OLD.organisation_id,OLD.bytes,unixepoch()
  WHERE EXISTS(SELECT 1 FROM organisations WHERE id=OLD.organisation_id);
END;

CREATE TABLE estate_website_pages (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  site_id TEXT NOT NULL,
  page_type TEXT NOT NULL CHECK(page_type IN ('standard','buying','services','about','legal')),
  slug TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
  published_version_id TEXT,
  published_revision INTEGER CHECK(published_revision IS NULL OR published_revision>0),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL REFERENCES users(id),
  updated_at INTEGER NOT NULL,
  published_by TEXT REFERENCES users(id),
  published_at INTEGER,
  UNIQUE(id,organisation_id),
  UNIQUE(site_id,slug),
  CHECK(length(site_id) BETWEEN 1 AND 100),
  CHECK(length(slug) BETWEEN 1 AND 80),
  CHECK((published_version_id IS NULL)=(published_revision IS NULL)),
  CHECK((published_version_id IS NULL)=(published_at IS NULL)),
  CHECK((published_version_id IS NULL)=(published_by IS NULL))
);
CREATE INDEX estate_website_pages_site ON estate_website_pages(site_id,slug);

CREATE TABLE estate_website_page_versions (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  content_json TEXT NOT NULL CHECK(json_valid(content_json)),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  UNIQUE(page_id,version),
  FOREIGN KEY(page_id,organisation_id) REFERENCES estate_website_pages(id,organisation_id) ON DELETE CASCADE
);
CREATE INDEX estate_website_page_versions_page ON estate_website_page_versions(page_id,version DESC);
CREATE TRIGGER estate_website_page_publish_guard BEFORE UPDATE OF published_version_id ON estate_website_pages
WHEN NEW.published_version_id IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM estate_website_page_versions version
  WHERE version.id=NEW.published_version_id AND version.page_id=NEW.id
    AND version.organisation_id=NEW.organisation_id
)
BEGIN SELECT RAISE(ABORT,'Published website page version is unavailable'); END;

CREATE TABLE estate_website_media (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id),
  kind TEXT NOT NULL CHECK(kind='news_hero'),
  storage_key TEXT NOT NULL UNIQUE,
  digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
  content_type TEXT NOT NULL CHECK(content_type IN ('image/jpeg','image/png','image/webp')),
  bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND 2097152),
  width INTEGER NOT NULL CHECK(width BETWEEN 1 AND 3840),
  height INTEGER NOT NULL CHECK(height BETWEEN 1 AND 3840),
  state TEXT NOT NULL CHECK(state IN ('pending','ready','delete_pending','deleted')),
  upload_operation_id TEXT NOT NULL,
  upload_fingerprint TEXT NOT NULL,
  reservation_expires_at INTEGER NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  verified_at INTEGER,
  last_error_code TEXT,
  lease_token TEXT,
  lease_expires_at INTEGER,
  delete_requested_at INTEGER,
  deleted_at INTEGER,
  UNIQUE(organisation_id,created_by,upload_operation_id),
  CHECK(state!='pending' OR verified_at IS NULL),
  CHECK(state!='ready' OR verified_at IS NOT NULL),
  CHECK((state IN ('delete_pending','deleted'))=(delete_requested_at IS NOT NULL)),
  CHECK((state='deleted')=(deleted_at IS NOT NULL)),
  CHECK(reservation_expires_at>=created_at),
  CHECK(verified_at IS NULL OR verified_at>=created_at),
  CHECK(delete_requested_at IS NULL OR delete_requested_at>=created_at),
  CHECK(deleted_at IS NULL OR deleted_at>=delete_requested_at),
  CHECK((lease_token IS NULL)=(lease_expires_at IS NULL)),
  CHECK(state!='deleted' OR lease_token IS NULL)
);
CREATE INDEX estate_website_media_recovery
  ON estate_website_media(state,reservation_expires_at,lease_expires_at,created_at);
CREATE INDEX estate_website_media_organisation_state
  ON estate_website_media(organisation_id,state,created_at);
CREATE TRIGGER estate_website_version_media_guard BEFORE INSERT ON estate_website_page_versions
WHEN json_type(NEW.content_json,'$.heroImage') IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM estate_website_media media
  WHERE media.id=json_extract(NEW.content_json,'$.heroImage.mediaId')
    AND media.organisation_id=NEW.organisation_id AND media.kind='news_hero' AND media.state='ready'
)
BEGIN SELECT RAISE(ABORT,'Website media is unavailable'); END;

CREATE TABLE eircode_address_cache (
  eircode TEXT PRIMARY KEY NOT NULL,
  address TEXT NOT NULL,
  county TEXT,
  latitude REAL,
  longitude REAL,
  source TEXT NOT NULL,
  source_url TEXT NOT NULL,
  source_version TEXT NOT NULL,
  source_record_reference TEXT NOT NULL,
  source_published_at TEXT NOT NULL,
  details_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  verified_at INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  history_json TEXT NOT NULL,
  CHECK(length(eircode)=7 AND eircode=upper(eircode) AND eircode NOT GLOB '*[^A-Z0-9]*'),
  CHECK(length(trim(address)) BETWEEN 1 AND 1500),
  CHECK(county IS NULL OR length(trim(county)) BETWEEN 1 AND 100),
  CHECK((latitude IS NULL)=(longitude IS NULL)),
  CHECK(latitude IS NULL OR latitude BETWEEN -90.0 AND 90.0),
  CHECK(longitude IS NULL OR longitude BETWEEN -180.0 AND 180.0),
  CHECK(length(trim(source)) BETWEEN 1 AND 100),
  CHECK(length(trim(source_url)) BETWEEN 1 AND 2000),
  CHECK(length(trim(source_version)) BETWEEN 1 AND 200),
  CHECK(length(trim(source_record_reference)) BETWEEN 1 AND 500),
  CHECK(source_published_at GLOB '????-??-??T??:??:??*Z' AND unixepoch(source_published_at) IS NOT NULL),
  CHECK(json_valid(details_json) AND json_type(details_json)='object'),
  CHECK(latitude IS NULL OR coalesce(json_type(details_json,'$.coordinateSource')='text'
    AND length(trim(json_extract(details_json,'$.coordinateSource'))) BETWEEN 1 AND 500,0)),
  CHECK(created_at>0 AND verified_at>=created_at),
  CHECK(revision>0),
  CHECK(json_valid(history_json) AND json_type(history_json)='array' AND json_array_length(history_json)<=24)
);


-- Standalone CRM consumer integration.
-- Owner note: the dsh_brochure_* tables below are DSH-owned. They were
-- renamed from crm_brochure_* (see db/operations/upgrade-dsh-brochure-table-names.sql);
-- CRM-owned directory tables such as crm_agencies live in the CRM service
-- schema, not here. See docs/DATA-OWNERSHIP.md.
CREATE TABLE dsh_brochure_reservations (
  agency_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL, request_digest TEXT NOT NULL, job_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK(status IN ('queued','running','retry','succeeded','blocked','failed')), attempts INTEGER NOT NULL DEFAULT 0,
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)), brand_json TEXT NOT NULL CHECK(json_valid(brand_json)),
  issues_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(issues_json)), error TEXT,
  actor_user_id TEXT NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(agency_id,idempotency_key), UNIQUE(agency_id,job_id)
);
CREATE INDEX IF NOT EXISTS dsh_brochure_reservations_job ON dsh_brochure_reservations(agency_id,job_id);
CREATE INDEX IF NOT EXISTS dsh_brochure_reservations_due ON dsh_brochure_reservations(status,updated_at);
CREATE TABLE dsh_brochure_source_assets (
  id TEXT PRIMARY KEY, agency_id TEXT NOT NULL, job_id TEXT NOT NULL, filename TEXT NOT NULL, kind TEXT NOT NULL,
  content_type TEXT NOT NULL, storage_key TEXT NOT NULL UNIQUE, bytes INTEGER NOT NULL, digest TEXT NOT NULL, created_at INTEGER NOT NULL,
  FOREIGN KEY(agency_id,job_id) REFERENCES dsh_brochure_reservations(agency_id,job_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS dsh_brochure_source_job ON dsh_brochure_source_assets(agency_id,job_id);
CREATE TABLE dsh_brochure_files (
  id TEXT PRIMARY KEY, agency_id TEXT NOT NULL, job_id TEXT NOT NULL, kind TEXT NOT NULL, filename TEXT NOT NULL,
  content_type TEXT NOT NULL, storage_key TEXT NOT NULL UNIQUE, bytes INTEGER NOT NULL, digest TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(job_id,filename), FOREIGN KEY(agency_id,job_id) REFERENCES dsh_brochure_reservations(agency_id,job_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS dsh_brochure_files_job ON dsh_brochure_files(agency_id,job_id);

CREATE TABLE dsh_brochure_styles (
  agency_id TEXT PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision > 0),
  style_json TEXT NOT NULL CHECK(json_valid(style_json))
);
