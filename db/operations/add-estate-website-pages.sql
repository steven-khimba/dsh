-- Approved 2026-11-16. Apply once to an existing DSH D1 database before the
-- gateway version that exposes staff page publishing. No helper table is used.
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
  UNIQUE(organisation_id,slug),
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
