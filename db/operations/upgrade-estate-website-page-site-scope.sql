-- Approved one-shot D1 operation. Execute this whole file as one atomic batch.
-- The single helper holds both parent and child rows because dropping the parent
-- while its ON DELETE CASCADE child exists would erase the version history.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE estate_website_pages_site_scope_migration (
  row_kind TEXT NOT NULL CHECK(row_kind IN ('page','version')),
  id TEXT NOT NULL,
  organisation_id TEXT NOT NULL,
  site_id TEXT,
  page_type TEXT,
  slug TEXT,
  revision INTEGER,
  published_version_id TEXT,
  published_revision INTEGER,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_by TEXT,
  updated_at INTEGER,
  published_by TEXT,
  published_at INTEGER,
  page_id TEXT,
  version INTEGER,
  content_json TEXT,
  PRIMARY KEY(row_kind,id),
  CHECK(
    (row_kind='page' AND site_id IS NOT NULL AND page_type IS NOT NULL
      AND slug IS NOT NULL AND revision IS NOT NULL AND updated_by IS NOT NULL
      AND updated_at IS NOT NULL AND page_id IS NULL AND version IS NULL
      AND content_json IS NULL)
    OR
    (row_kind='version' AND site_id IS NULL AND page_type IS NULL
      AND slug IS NULL AND revision IS NULL AND published_version_id IS NULL
      AND published_revision IS NULL AND updated_by IS NULL AND updated_at IS NULL
      AND published_by IS NULL AND published_at IS NULL AND page_id IS NOT NULL
      AND version IS NOT NULL AND content_json IS NOT NULL)
  )
);

INSERT INTO estate_website_pages_site_scope_migration(
  row_kind,id,organisation_id,site_id,page_type,slug,revision,
  published_version_id,published_revision,created_by,created_at,updated_by,
  updated_at,published_by,published_at
)
SELECT
  'page',id,organisation_id,site_id,page_type,slug,revision,
  published_version_id,published_revision,created_by,created_at,updated_by,
  updated_at,published_by,published_at
FROM estate_website_pages;

INSERT INTO estate_website_pages_site_scope_migration(
  row_kind,id,organisation_id,created_by,created_at,page_id,version,content_json
)
SELECT
  'version',id,organisation_id,created_by,created_at,page_id,version,content_json
FROM estate_website_page_versions;

-- The Worker-level editor pause does not cover legacy signed-in write routes.
-- Require the exact database guards before touching either canonical table.
WITH expected(name,table_name,definition) AS (
  VALUES
    ('estate_website_pages_migration_pause_insert','estate_website_pages',
      'CREATE TRIGGER estate_website_pages_migration_pause_insert BEFORE INSERT ON estate_website_pages' || char(10) ||
      'BEGIN SELECT RAISE(ABORT,''Estate website page migration in progress''); END'),
    ('estate_website_pages_migration_pause_update','estate_website_pages',
      'CREATE TRIGGER estate_website_pages_migration_pause_update BEFORE UPDATE ON estate_website_pages' || char(10) ||
      'BEGIN SELECT RAISE(ABORT,''Estate website page migration in progress''); END'),
    ('estate_website_pages_migration_pause_delete','estate_website_pages',
      'CREATE TRIGGER estate_website_pages_migration_pause_delete BEFORE DELETE ON estate_website_pages' || char(10) ||
      'BEGIN SELECT RAISE(ABORT,''Estate website page migration in progress''); END'),
    ('estate_website_page_versions_migration_pause_insert','estate_website_page_versions',
      'CREATE TRIGGER estate_website_page_versions_migration_pause_insert BEFORE INSERT ON estate_website_page_versions' || char(10) ||
      'BEGIN SELECT RAISE(ABORT,''Estate website page migration in progress''); END'),
    ('estate_website_page_versions_migration_pause_update','estate_website_page_versions',
      'CREATE TRIGGER estate_website_page_versions_migration_pause_update BEFORE UPDATE ON estate_website_page_versions' || char(10) ||
      'BEGIN SELECT RAISE(ABORT,''Estate website page migration in progress''); END'),
    ('estate_website_page_versions_migration_pause_delete','estate_website_page_versions',
      'CREATE TRIGGER estate_website_page_versions_migration_pause_delete BEFORE DELETE ON estate_website_page_versions' || char(10) ||
      'BEGIN SELECT RAISE(ABORT,''Estate website page migration in progress''); END')
)
INSERT INTO estate_website_pages_site_scope_migration(row_kind,id,organisation_id,created_by,created_at)
SELECT 'invalid','website-write-pause-incomplete','','',0 WHERE EXISTS(
  SELECT 1 FROM expected
  WHERE NOT EXISTS(
    SELECT 1 FROM sqlite_schema object
    WHERE object.type='trigger' AND object.name=expected.name
      AND object.tbl_name=expected.table_name AND object.sql=expected.definition
  )
);

-- DSH shares this database with CRM. Refuse to drop either canonical table if
-- another owner has introduced an inbound relationship. The only supported
-- inbound foreign key is the staged version child pointing to its page parent.
-- Filter D1 internal tables before invoking the table-valued PRAGMA.
WITH candidate_owners AS MATERIALIZED (
  SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'_cf_KV'
)
INSERT INTO estate_website_pages_site_scope_migration(row_kind,id,organisation_id,created_by,created_at)
SELECT 'invalid','unexpected-inbound-foreign-key','','',0 WHERE EXISTS(
  SELECT 1
  FROM candidate_owners owner, pragma_foreign_key_list(owner.name) foreign_key
  WHERE (
    (foreign_key."table"='estate_website_pages' AND owner.name<>'estate_website_page_versions')
    OR foreign_key."table"='estate_website_page_versions'
  )
);

-- Dropping a table also drops every attached index and trigger. Refuse unknown
-- DSH or shared-database objects instead of silently discarding them.
INSERT INTO estate_website_pages_site_scope_migration(row_kind,id,organisation_id,created_by,created_at)
SELECT 'invalid','unexpected-attached-schema-object','','',0 WHERE EXISTS(
  SELECT 1 FROM sqlite_schema object
  WHERE object.tbl_name IN ('estate_website_pages','estate_website_page_versions')
    AND object.type IN ('index','trigger')
    AND object.name NOT LIKE 'sqlite_autoindex_%'
    AND object.name NOT IN (
      'estate_website_pages_site','estate_website_page_versions_page',
      'estate_website_page_publish_guard','estate_website_version_media_guard',
      'estate_website_pages_migration_pause_insert',
      'estate_website_pages_migration_pause_update',
      'estate_website_pages_migration_pause_delete',
      'estate_website_page_versions_migration_pause_insert',
      'estate_website_page_versions_migration_pause_update',
      'estate_website_page_versions_migration_pause_delete'
    )
);

DROP TRIGGER estate_website_version_media_guard;
DROP TRIGGER estate_website_page_publish_guard;
DROP TABLE estate_website_page_versions;
DROP TABLE estate_website_pages;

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

INSERT INTO estate_website_pages(
  id,organisation_id,site_id,page_type,slug,revision,published_version_id,
  published_revision,created_by,created_at,updated_by,updated_at,published_by,published_at
)
SELECT
  id,organisation_id,site_id,page_type,slug,revision,published_version_id,
  published_revision,created_by,created_at,updated_by,updated_at,published_by,published_at
FROM estate_website_pages_site_scope_migration WHERE row_kind='page';

INSERT INTO estate_website_page_versions(
  id,organisation_id,page_id,version,content_json,created_by,created_at
)
SELECT id,organisation_id,page_id,version,content_json,created_by,created_at
FROM estate_website_pages_site_scope_migration WHERE row_kind='version';

-- Fail the batch before dropping the helper if any stored value changed. EXCEPT
-- treats matching NULL values as equal and therefore covers the nullable
-- publication fields as well as the raw JSON text.
INSERT INTO estate_website_pages_site_scope_migration(row_kind,id,organisation_id,created_by,created_at)
SELECT 'invalid','page-parity-failed','','',0 WHERE EXISTS(
  SELECT 1 FROM (
    SELECT id,organisation_id,site_id,page_type,slug,revision,published_version_id,
      published_revision,created_by,created_at,updated_by,updated_at,published_by,published_at
    FROM estate_website_pages_site_scope_migration WHERE row_kind='page'
    EXCEPT
    SELECT id,organisation_id,site_id,page_type,slug,revision,published_version_id,
      published_revision,created_by,created_at,updated_by,updated_at,published_by,published_at
    FROM estate_website_pages
  )
  UNION ALL
  SELECT 1 FROM (
    SELECT id,organisation_id,site_id,page_type,slug,revision,published_version_id,
      published_revision,created_by,created_at,updated_by,updated_at,published_by,published_at
    FROM estate_website_pages
    EXCEPT
    SELECT id,organisation_id,site_id,page_type,slug,revision,published_version_id,
      published_revision,created_by,created_at,updated_by,updated_at,published_by,published_at
    FROM estate_website_pages_site_scope_migration WHERE row_kind='page'
  )
);

INSERT INTO estate_website_pages_site_scope_migration(row_kind,id,organisation_id,created_by,created_at)
SELECT 'invalid','version-parity-failed','','',0 WHERE EXISTS(
  SELECT 1 FROM (
    SELECT id,organisation_id,page_id,version,content_json,created_by,created_at
    FROM estate_website_pages_site_scope_migration WHERE row_kind='version'
    EXCEPT
    SELECT id,organisation_id,page_id,version,content_json,created_by,created_at
    FROM estate_website_page_versions
  )
  UNION ALL
  SELECT 1 FROM (
    SELECT id,organisation_id,page_id,version,content_json,created_by,created_at
    FROM estate_website_page_versions
    EXCEPT
    SELECT id,organisation_id,page_id,version,content_json,created_by,created_at
    FROM estate_website_pages_site_scope_migration WHERE row_kind='version'
  )
);

-- Publication pointers are not foreign keys, so validate them explicitly.
INSERT INTO estate_website_pages_site_scope_migration(row_kind,id,organisation_id,created_by,created_at)
SELECT 'invalid','publication-pointer-failed','','',0 WHERE EXISTS(
  SELECT 1 FROM estate_website_pages page
  WHERE page.published_version_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM estate_website_page_versions version
    WHERE version.id=page.published_version_id AND version.page_id=page.id
      AND version.organisation_id=page.organisation_id
  )
);

-- Historical versions are restored byte-for-byte before the current guards are
-- recreated. This avoids reinterpreting retained publication or media history
-- under insertion-time policy while preserving that policy for all new writes.
CREATE TRIGGER estate_website_page_publish_guard BEFORE UPDATE OF published_version_id ON estate_website_pages
WHEN NEW.published_version_id IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM estate_website_page_versions version
  WHERE version.id=NEW.published_version_id AND version.page_id=NEW.id
    AND version.organisation_id=NEW.organisation_id
)
BEGIN SELECT RAISE(ABORT,'Published website page version is unavailable'); END;
CREATE TRIGGER estate_website_version_media_guard BEFORE INSERT ON estate_website_page_versions
WHEN json_type(NEW.content_json,'$.heroImage') IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM estate_website_media media
  WHERE media.id=json_extract(NEW.content_json,'$.heroImage.mediaId')
    AND media.organisation_id=NEW.organisation_id AND media.kind='news_hero' AND media.state='ready'
)
BEGIN SELECT RAISE(ABORT,'Website media is unavailable'); END;

-- Keep the database-level pause active through post-migration verification,
-- deployment and signed-in acceptance. The resume operation removes it.
CREATE TRIGGER estate_website_pages_migration_pause_insert BEFORE INSERT ON estate_website_pages
BEGIN SELECT RAISE(ABORT,'Estate website page migration in progress'); END;
CREATE TRIGGER estate_website_pages_migration_pause_update BEFORE UPDATE ON estate_website_pages
BEGIN SELECT RAISE(ABORT,'Estate website page migration in progress'); END;
CREATE TRIGGER estate_website_pages_migration_pause_delete BEFORE DELETE ON estate_website_pages
BEGIN SELECT RAISE(ABORT,'Estate website page migration in progress'); END;
CREATE TRIGGER estate_website_page_versions_migration_pause_insert BEFORE INSERT ON estate_website_page_versions
BEGIN SELECT RAISE(ABORT,'Estate website page migration in progress'); END;
CREATE TRIGGER estate_website_page_versions_migration_pause_update BEFORE UPDATE ON estate_website_page_versions
BEGIN SELECT RAISE(ABORT,'Estate website page migration in progress'); END;
CREATE TRIGGER estate_website_page_versions_migration_pause_delete BEFORE DELETE ON estate_website_page_versions
BEGIN SELECT RAISE(ABORT,'Estate website page migration in progress'); END;

PRAGMA foreign_key_check;
PRAGMA quick_check;
DROP TABLE estate_website_pages_site_scope_migration;
