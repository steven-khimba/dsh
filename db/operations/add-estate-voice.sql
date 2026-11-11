-- Apply as one atomic migration. Back up the D1 database before applying.
PRAGMA defer_foreign_keys=ON;
ALTER TABLE estate_settings ADD COLUMN voice_enabled INTEGER NOT NULL DEFAULT 0 CHECK(voice_enabled IN (0,1));
DROP TRIGGER estate_job_asset_guard;
DROP TRIGGER estate_campaign_storage_quota;
CREATE TABLE estate_assets_voice_new (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  property_id TEXT REFERENCES estate_properties(id) ON DELETE CASCADE,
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
  generated_by_job_id TEXT REFERENCES estate_jobs_voice_new(id),
  CHECK((property_id IS NOT NULL) != (brand_version_id IS NOT NULL))
);
CREATE TABLE estate_jobs_voice_new (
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
  retry_of TEXT REFERENCES estate_jobs_voice_new(id),
  UNIQUE (organisation_id, type, idempotency_key)
);

INSERT INTO estate_jobs_voice_new (
  id,organisation_id,actor_user_id,workspace_id,type,target_id,status,attempts,idempotency_key,
  snapshot_json,result_json,error,created_at,started_at,finished_at,updated_at,retry_of
)
SELECT id,organisation_id,actor_user_id,workspace_id,type,target_id,status,attempts,idempotency_key,
  snapshot_json,result_json,error,created_at,started_at,finished_at,updated_at,retry_of
FROM estate_jobs;
INSERT INTO estate_assets_voice_new (
  id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,
  digest,created_by,created_at,delete_requested_at,deleted_at,is_generated,generated_by_job_id
)
SELECT id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,
  digest,created_by,created_at,delete_requested_at,deleted_at,is_generated,generated_by_job_id
FROM estate_assets;
CREATE TABLE estate_voice_migration_brand_jobs AS SELECT id,analysis_job_id FROM estate_brand_versions WHERE analysis_job_id IS NOT NULL;
CREATE TABLE estate_voice_migration_message_jobs AS SELECT id,job_id FROM estate_property_messages WHERE job_id IS NOT NULL;
UPDATE estate_brand_versions SET analysis_job_id=NULL WHERE analysis_job_id IS NOT NULL;
UPDATE estate_property_messages SET job_id=NULL WHERE job_id IS NOT NULL;
DROP TABLE estate_assets;
DROP TABLE estate_jobs;
ALTER TABLE estate_jobs_voice_new RENAME TO estate_jobs;
ALTER TABLE estate_assets_voice_new RENAME TO estate_assets;
UPDATE estate_brand_versions SET analysis_job_id=backup.analysis_job_id FROM estate_voice_migration_brand_jobs backup WHERE backup.id=estate_brand_versions.id;
UPDATE estate_property_messages SET job_id=backup.job_id FROM estate_voice_migration_message_jobs backup WHERE backup.id=estate_property_messages.id;
DROP TABLE estate_voice_migration_brand_jobs;
DROP TABLE estate_voice_migration_message_jobs;
CREATE INDEX estate_assets_property ON estate_assets(organisation_id,property_id,created_at);
CREATE INDEX estate_assets_brand ON estate_assets(organisation_id,brand_version_id,created_at);
CREATE INDEX estate_assets_provenance ON estate_assets(organisation_id,is_generated,brand_version_id,created_at);
CREATE INDEX estate_assets_generated_job ON estate_assets(organisation_id,brand_version_id,generated_by_job_id,deleted_at);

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

CREATE TABLE estate_voice_drafts (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  property_id TEXT REFERENCES estate_properties(id) ON DELETE CASCADE,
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
  property_id TEXT NOT NULL REFERENCES estate_properties(id) ON DELETE CASCADE,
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
  property_id TEXT NOT NULL REFERENCES estate_properties(id) ON DELETE CASCADE,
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
  UPDATE estate_properties SET
    fact_suggestions_json=COALESCE((SELECT json_group_array(json(s.value)) FROM json_each(fact_suggestions_json) s
      WHERE COALESCE(json_extract(s.value,'$.sourceAssetId'),'') NOT IN
        (SELECT document_asset_id FROM estate_transcripts WHERE source_asset_id=NEW.id)), '[]'),
    fact_suggestions_job_id=NULL,
    facts_status=CASE WHEN facts_status='conflicted' THEN 'unconfirmed' ELSE facts_status END
  WHERE id=NEW.property_id AND organisation_id=NEW.organisation_id
    AND EXISTS(SELECT 1 FROM json_each(fact_suggestions_json) s JOIN estate_transcripts t
      ON t.document_asset_id=json_extract(s.value,'$.sourceAssetId') WHERE t.source_asset_id=NEW.id);
  UPDATE estate_assets SET delete_requested_at=NEW.delete_requested_at
  WHERE id IN (SELECT document_asset_id FROM estate_transcripts WHERE source_asset_id=NEW.id)
    AND deleted_at IS NULL AND delete_requested_at IS NULL;
  UPDATE estate_voice_notes SET provider_json=NULL WHERE asset_id=NEW.id;
  UPDATE estate_transcripts SET segments_json='[]' WHERE source_asset_id=NEW.id;
END;
