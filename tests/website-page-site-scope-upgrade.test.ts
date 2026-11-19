import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { assertDatabaseSchema, schemaMetadataQuery } from '../scripts/database-schema.mjs';
import {
  assertWebsitePageSiteScopeReady,
  assertWebsitePageSiteScopeVerified,
  assertWebsitePageSiteScopeSchemaState,
  inspectWebsitePageSiteScope,
} from '../scripts/upgrade-estate-website-page-site-scope.mjs';

const canonicalSchema = readFileSync('db/schema.sql', 'utf8');
const initialOperation = readFileSync('db/operations/add-estate-website-pages.sql', 'utf8');
const legacySchema = canonicalSchema.replace(
  '  UNIQUE(id,organisation_id),\n  UNIQUE(site_id,slug),',
  '  UNIQUE(id,organisation_id),\n  UNIQUE(organisation_id,slug),\n  UNIQUE(site_id,slug),',
);
const operation = readFileSync('db/operations/upgrade-estate-website-page-site-scope.sql', 'utf8');
const pause = readFileSync('db/operations/pause-estate-website-page-writes.sql', 'utf8');
const resume = readFileSync('db/operations/resume-estate-website-page-writes.sql', 'utf8');

function fixture(options: { invalidPublishedPointer?: boolean } = {}) {
  const database = new DatabaseSync(':memory:');
  database.exec(legacySchema);
  const publishedVersion = options.invalidPublishedPointer ? 'missing-version' : 'version-a';
  database.exec(`
    INSERT INTO organisations(id,name,created_at) VALUES('org-a','Agency',1);
    INSERT INTO users(id,email,name,created_at) VALUES('alice','alice@example.test','Alice',1);
    INSERT INTO estate_website_media(
      id,organisation_id,kind,storage_key,digest,content_type,bytes,width,height,state,
      upload_operation_id,upload_fingerprint,reservation_expires_at,created_by,created_at,verified_at
    ) VALUES(
      'media-a','org-a','news_hero','website/news/media-a','${'a'.repeat(64)}','image/png',100,20,10,'ready',
      'upload-a','fingerprint-a',100,'alice',2,3
    );
    INSERT INTO estate_website_pages(
      id,organisation_id,site_id,page_type,slug,revision,published_version_id,published_revision,
      created_by,created_at,updated_by,updated_at,published_by,published_at
    ) VALUES(
      'page-a','org-a','site-a','standard','news/story',2,'${publishedVersion}',2,
      'alice',4,'alice',8,'alice',8
    );
    INSERT INTO estate_website_page_versions(
      id,organisation_id,page_id,version,content_json,created_by,created_at
    ) VALUES(
      'version-a','org-a','page-a',1,'{ "schemaVersion": 1, "heroImage": { "mediaId": "media-a", "alt": "Front view" } }','alice',5
    ),(
      'version-b','org-a','page-a',2,'{"schemaVersion":1,"title":"Published"}','alice',7
    );
    UPDATE estate_website_media SET state='delete_pending',delete_requested_at=9 WHERE id='media-a';
  `);
  return database;
}

function migrate(database: DatabaseSync) {
  try { database.exec(`BEGIN IMMEDIATE;\n${pause}\n${operation}\nCOMMIT;`); }
  catch (error) { database.exec('ROLLBACK;'); throw error; }
}

function definition(database: DatabaseSync) {
  return String(database.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='estate_website_pages'").get()?.sql);
}

function inspection(database: DatabaseSync) {
  const pauseGuards = Number(database.prepare(`SELECT COUNT(*) AS count FROM sqlite_schema
    WHERE type='trigger' AND name IN (
      'estate_website_pages_migration_pause_insert','estate_website_pages_migration_pause_update',
      'estate_website_pages_migration_pause_delete','estate_website_page_versions_migration_pause_insert',
      'estate_website_page_versions_migration_pause_update','estate_website_page_versions_migration_pause_delete'
    )`).get()?.count);
  return {
    pages: Number(database.prepare('SELECT COUNT(*) AS count FROM estate_website_pages').get()?.count),
    versions: Number(database.prepare('SELECT COUNT(*) AS count FROM estate_website_page_versions').get()?.count),
    helper_tables: Number(database.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='table' AND name='estate_website_pages_site_scope_migration'").get()?.count),
    media_tables: 1, page_indexes: 1, version_indexes: 1, publish_guards: 1, media_guards: 1,
    pause_guards: pauseGuards, pause_candidates: pauseGuards,
    unexpected_inbound_foreign_keys: 0,
    page_definition: definition(database),
  };
}

describe('website page site-scope migration', () => {
  it('keeps the initial website-page operation site-scoped', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE organisations(id TEXT PRIMARY KEY);
      CREATE TABLE users(id TEXT PRIMARY KEY);
      INSERT INTO organisations VALUES('org-a');
      INSERT INTO users VALUES('alice');
      ${initialOperation}
      INSERT INTO estate_website_pages(
        id,organisation_id,site_id,page_type,slug,created_by,created_at,updated_by,updated_at
      ) VALUES
        ('page-a','org-a','site-a','standard','about','alice',1,'alice',1),
        ('page-b','org-a','site-b','standard','about','alice',1,'alice',1);`);
    expect(() => database.exec(`INSERT INTO estate_website_pages(
      id,organisation_id,site_id,page_type,slug,created_by,created_at,updated_by,updated_at
    ) VALUES('page-c','org-a','site-a','standard','about','alice',1,'alice',1)`)).toThrow(/UNIQUE constraint failed/u);
    database.close();
  });

  it('stages both tables in one approved helper and removes it in the same operation', () => {
    expect(operation.match(/CREATE TABLE estate_website_pages_site_scope_migration/gu)).toHaveLength(1);
    expect(operation).toContain('DROP TABLE estate_website_pages_site_scope_migration;');
    expect(operation).toMatch(/candidate_owners AS MATERIALIZED \([^)]*name<>'_cf_KV'/u);
    expect(operation).toContain('FROM candidate_owners owner, pragma_foreign_key_list(owner.name)');
    expect(operation.indexOf('DROP TABLE estate_website_page_versions;'))
      .toBeLessThan(operation.indexOf('DROP TABLE estate_website_pages;'));
    expect(operation.indexOf("WHERE row_kind='version';"))
      .toBeLessThan(operation.indexOf('CREATE TRIGGER estate_website_version_media_guard'));
    expect(operation.match(/^CREATE TRIGGER estate_website_(?:pages|page_versions)_migration_pause_(?:insert|update|delete)/gmu))
      .toHaveLength(6);
  });

  it('requires, preserves and explicitly removes all six database write guards', () => {
    const database = fixture();
    expect(() => database.exec(`BEGIN IMMEDIATE;\n${operation}\nCOMMIT;`)).toThrow(/CHECK constraint failed/u);
    database.exec('ROLLBACK;');
    expect(definition(database).replaceAll(/\s+/gu, ' ')).toContain('UNIQUE(organisation_id,slug)');

    database.exec(pause);
    database.exec(`DROP TRIGGER estate_website_pages_migration_pause_update;
      CREATE TRIGGER estate_website_pages_migration_pause_update BEFORE UPDATE ON estate_website_pages
      BEGIN SELECT RAISE(ABORT,'Altered pause'); END;`);
    expect(() => database.exec(`BEGIN IMMEDIATE;\n${operation}\nCOMMIT;`)).toThrow(/CHECK constraint failed/u);
    database.exec('ROLLBACK;');
    database.exec(resume);
    database.exec(pause);
    expect(() => database.exec("UPDATE estate_website_pages SET revision=3 WHERE id='page-a'")).toThrow(/migration in progress/u);
    expect(() => database.exec("DELETE FROM estate_website_page_versions WHERE id='version-b'")).toThrow(/migration in progress/u);
    database.exec(resume);
    expect(database.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='trigger' AND name LIKE 'estate_website_page%_migration_pause_%'").get())
      .toEqual({ count: 0 });
    database.close();
  });

  it('preserves complete page, publication, raw version and News media history', () => {
    const database = fixture();
    const pagesBefore = database.prepare('SELECT * FROM estate_website_pages ORDER BY id').all();
    const versionsBefore = database.prepare('SELECT * FROM estate_website_page_versions ORDER BY id').all();
    migrate(database);

    expect(database.prepare('SELECT * FROM estate_website_pages ORDER BY id').all()).toEqual(pagesBefore);
    expect(database.prepare('SELECT * FROM estate_website_page_versions ORDER BY id').all()).toEqual(versionsBefore);
    expect(database.prepare("SELECT state FROM estate_website_media WHERE id='media-a'").get()).toEqual({ state: 'delete_pending' });
    expect(database.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name='estate_website_pages_site_scope_migration'").get())
      .toEqual({ count: 0 });
    expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(() => assertDatabaseSchema(canonicalSchema, database.prepare(schemaMetadataQuery).all())).not.toThrow();

    expect(database.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='trigger' AND name LIKE 'estate_website_page%_migration_pause_%'").get())
      .toEqual({ count: 6 });
    expect(() => database.exec("INSERT INTO estate_website_page_versions(id,organisation_id,page_id,version,content_json,created_by,created_at) VALUES('blocked','org-a','page-a',3,'{}','alice',9)"))
      .toThrow(/migration in progress/u);
    database.exec(resume);

    database.exec(`INSERT INTO estate_website_pages(
      id,organisation_id,site_id,page_type,slug,created_by,created_at,updated_by,updated_at
    ) VALUES('page-b','org-a','site-b','standard','news/story','alice',10,'alice',10)`);
    expect(() => database.exec(`INSERT INTO estate_website_pages(
      id,organisation_id,site_id,page_type,slug,created_by,created_at,updated_by,updated_at
    ) VALUES('page-c','org-a','site-a','standard','news/story','alice',11,'alice',11)`)).toThrow(/UNIQUE constraint failed/u);
    database.close();
  });

  it('fails closed and rolls back malformed publication pointers', () => {
    const database = fixture({ invalidPublishedPointer: true });
    expect(() => migrate(database)).toThrow(/CHECK constraint failed/u);
    expect(definition(database).replaceAll(/\s+/gu, ' ')).toContain('UNIQUE(organisation_id,slug)');
    expect(database.prepare('SELECT COUNT(*) AS count FROM estate_website_page_versions').get()).toEqual({ count: 2 });
    expect(database.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name='estate_website_pages_site_scope_migration'").get())
      .toEqual({ count: 0 });
    database.close();
  });

  it('rejects an unexpected shared-database inbound foreign key before dropping data', () => {
    const database = fixture();
    database.exec(`ALTER TABLE estate_website_media ADD COLUMN test_page_id TEXT
      REFERENCES estate_website_pages(id) ON DELETE CASCADE;
      UPDATE estate_website_media SET test_page_id='page-a' WHERE id='media-a';`);
    expect(() => migrate(database)).toThrow(/CHECK constraint failed/u);
    expect(database.prepare("SELECT id,test_page_id FROM estate_website_media WHERE id='media-a'").get())
      .toEqual({ id: 'media-a', test_page_id: 'page-a' });
    expect(definition(database).replaceAll(/\s+/gu, ' ')).toContain('UNIQUE(organisation_id,slug)');
    database.close();
  });

  it('rolls back rather than dropping an unexpected attached schema object', () => {
    const database = fixture();
    database.exec('CREATE INDEX estate_website_pages_unexpected_test ON estate_website_pages(updated_at)');
    expect(() => migrate(database)).toThrow(/CHECK constraint failed/u);
    expect(database.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name='estate_website_pages_unexpected_test'").get())
      .toEqual({ count: 1 });
    expect(definition(database).replaceAll(/\s+/gu, ' ')).toContain('UNIQUE(organisation_id,slug)');
    database.close();
  });

  it('recognises exact schema states and verifies counts and consistency responses', () => {
    const legacy = fixture();
    expect(assertWebsitePageSiteScopeSchemaState(legacy.prepare(schemaMetadataQuery).all())).toBe('needed');
    legacy.exec('CREATE INDEX estate_website_pages_unexpected_test ON estate_website_pages(updated_at)');
    expect(() => assertWebsitePageSiteScopeSchemaState(legacy.prepare(schemaMetadataQuery).all())).toThrow('unexpected index');
    legacy.exec('DROP INDEX estate_website_pages_unexpected_test');
    expect(inspectWebsitePageSiteScope(inspection(legacy))).toMatchObject({ state: 'needed', pages: 1, versions: 2, pauseGuards: 0 });
    expect(() => assertWebsitePageSiteScopeReady(inspection(legacy))).toThrow('expected 6 exact guards, found 0');
    migrate(legacy);
    const current = inspection(legacy);
    expect(assertWebsitePageSiteScopeSchemaState(legacy.prepare(schemaMetadataQuery).all())).toBe('current');
    expect(inspectWebsitePageSiteScope(current)).toMatchObject({ state: 'current', pages: 1, versions: 2 });
    expect(assertWebsitePageSiteScopeVerified([
      { success: true, results: [current] },
      { success: true, results: [] },
      { success: true, results: [{ quick_check: 'ok' }] },
    ], { pages: 1, versions: 2 })).toMatchObject({ state: 'current' });
    expect(() => inspectWebsitePageSiteScope({ ...current, pause_guards: 5 }))
      .toThrow('incomplete or altered');
    expect(() => assertWebsitePageSiteScopeVerified([
      { success: true, results: [{ ...current, versions: 1 }] },
      { success: true, results: [] },
      { success: true, results: [{ quick_check: 'ok' }] },
    ], { pages: 1, versions: 2 })).toThrow('versions count changed');
    legacy.close();
  });
});
