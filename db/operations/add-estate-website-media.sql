PRAGMA foreign_keys=ON;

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
