import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  assertCampaignSchemaUpgradeVerified,
  assertReadyForCampaignSchemaUpgrade,
  decodeWranglerOutput,
} from '../scripts/upgrade-estate-campaign-version-scope.mjs';
import { assertDatabaseSchema, schemaMetadataQuery } from '../scripts/database-schema.mjs';

const operation = readFileSync('db/operations/upgrade-estate-campaign-version-scope.sql', 'utf8');
const pause = readFileSync('db/operations/pause-estate-campaign-writes.sql', 'utf8');
const resume = readFileSync('db/operations/resume-estate-campaign-writes.sql', 'utf8');
const canonicalSchema = readFileSync('db/schema.sql', 'utf8');

function fixture(options: { enabled?: boolean; activeJob?: boolean } = {}) {
  const database = new DatabaseSync(':memory:');
  database.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE organisations (id TEXT PRIMARY KEY);
    CREATE TABLE users (id TEXT PRIMARY KEY);
    CREATE TABLE estate_brand_versions (id TEXT PRIMARY KEY, organisation_id TEXT NOT NULL REFERENCES organisations(id));
    CREATE TABLE estate_settings (organisation_id TEXT PRIMARY KEY REFERENCES organisations(id), enabled INTEGER NOT NULL);
    CREATE TABLE estate_jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE estate_assets (id TEXT PRIMARY KEY, organisation_id TEXT NOT NULL, bytes INTEGER NOT NULL, deleted_at INTEGER);
    CREATE TABLE estate_storage_deletions (storage_key TEXT PRIMARY KEY, organisation_id TEXT NOT NULL, bytes INTEGER NOT NULL);
    CREATE TABLE estate_campaigns (
      id TEXT PRIMARY KEY,
      organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
      property_id TEXT NOT NULL,
      brand_version_id TEXT NOT NULL REFERENCES estate_brand_versions(id),
      version INTEGER NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      property_revision INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('generating','draft','ready','approved','failed')),
      content_json TEXT NOT NULL DEFAULT '{}', issues_json TEXT NOT NULL DEFAULT '[]',
      photo_order_json TEXT NOT NULL DEFAULT '[]', crops_json TEXT NOT NULL DEFAULT '{}',
      asset_ids TEXT NOT NULL DEFAULT '[]', created_by TEXT NOT NULL REFERENCES users(id),
      created_at INTEGER NOT NULL, updated_by TEXT NOT NULL REFERENCES users(id),
      updated_at INTEGER NOT NULL, approved_by TEXT REFERENCES users(id), approved_at INTEGER,
      UNIQUE (property_id, version)
    );
    CREATE TABLE estate_campaign_files (
      id TEXT PRIMARY KEY, organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
      campaign_id TEXT NOT NULL REFERENCES estate_campaigns(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL,
      storage_key TEXT NOT NULL UNIQUE, bytes INTEGER NOT NULL, digest TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE estate_campaign_approvals (
      id TEXT PRIMARY KEY, organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
      campaign_id TEXT NOT NULL REFERENCES estate_campaigns(id) ON DELETE CASCADE,
      campaign_revision INTEGER NOT NULL, property_revision INTEGER NOT NULL,
      brand_version_id TEXT NOT NULL REFERENCES estate_brand_versions(id),
      approved_by TEXT NOT NULL REFERENCES users(id), approved_at INTEGER NOT NULL
    );
    CREATE TRIGGER estate_asset_storage_quota BEFORE INSERT ON estate_assets
    WHEN (SELECT COALESCE(SUM(bytes),0) FROM estate_campaign_files WHERE organisation_id=NEW.organisation_id) + NEW.bytes > 1073741824
    BEGIN SELECT RAISE(ABORT,'Agency property storage limit reached'); END;
    CREATE TRIGGER estate_campaign_storage_quota BEFORE INSERT ON estate_campaign_files
    WHEN NEW.bytes > 1073741824 BEGIN SELECT RAISE(ABORT,'Agency property storage limit reached'); END;
    INSERT INTO organisations VALUES ('org-1'),('org-2');
    INSERT INTO users VALUES ('user-1');
    INSERT INTO estate_brand_versions VALUES ('brand-1','org-1'),('brand-2','org-2');
    INSERT INTO estate_settings VALUES ('org-1',${options.enabled ? 1 : 0});
    INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at)
      VALUES ('campaign-1','org-1','property-shared','brand-1',1,3,'approved','user-1',10,'user-1',11);
    INSERT INTO estate_campaign_files VALUES ('file-1','org-1','campaign-1','brochure','one.pdf','application/pdf','key-1',100,'digest-1',12);
    INSERT INTO estate_campaign_approvals VALUES ('approval-1','org-1','campaign-1',1,3,'brand-1','user-1',13);
  `);
  if (options.activeJob) database.exec("INSERT INTO estate_jobs VALUES ('job-1','running');");
  return database;
}

function migrate(database: DatabaseSync) {
  try { database.exec(`BEGIN IMMEDIATE;\n${pause}\n${operation}\nCOMMIT;`); }
  catch (error) { database.exec('ROLLBACK;'); throw error; }
}

describe('production campaign version-scope operation', () => {
  it('accepts Wrangler file-import progress without treating it as query JSON', () => {
    const progress = 'Importing SQL file...\nExecuted 1 command successfully.';
    expect(decodeWranglerOutput(progress, false)).toBe(progress);
    expect(() => decodeWranglerOutput(progress)).toThrow(/unreadable JSON/u);
    expect(decodeWranglerOutput('[{"success":true}]')).toEqual([{ success: true }]);
  });

  it('uses D1-supported consistency pragmas', () => {
    expect(operation).toContain('PRAGMA foreign_key_check;');
    expect(operation).toContain('PRAGMA quick_check;');
    expect(operation).not.toContain('PRAGMA integrity_check;');
  });

  it('preserves campaign relationships and installs organisation-scoped versions', () => {
    const database = fixture();
    migrate(database);
    expect(database.prepare('SELECT COUNT(*) AS count FROM estate_campaigns').get()).toEqual({ count: 1 });
    expect(database.prepare('SELECT COUNT(*) AS count FROM estate_campaign_files').get()).toEqual({ count: 1 });
    expect(database.prepare('SELECT COUNT(*) AS count FROM estate_campaign_approvals').get()).toEqual({ count: 1 });
    expect(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name LIKE '%_rebuild'").get()).toEqual({ count: 0 });
    expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(database.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='trigger' AND name='estate_campaign_storage_quota'").get()).toEqual({ count: 1 });
    expect(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='trigger' AND name LIKE 'estate_campaign%_migration_pause_%'").get()).toEqual({ count: 9 });

    expect(() => database.exec(`
      INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at)
      VALUES ('blocked','org-2','property-shared','brand-2',1,1,'draft','user-1',20,'user-1',20);
    `)).toThrow(/migration in progress/u);
    database.exec(resume);
    database.exec(`
      INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at)
      VALUES ('campaign-2','org-2','property-shared','brand-2',1,1,'draft','user-1',20,'user-1',20);
    `);
    expect(() => database.exec(`
      INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at)
      VALUES ('campaign-3','org-1','property-shared','brand-1',1,3,'draft','user-1',21,'user-1',21);
    `)).toThrow(/UNIQUE constraint failed/u);

    database.exec("DELETE FROM estate_campaigns WHERE id='campaign-1';");
    expect(database.prepare("SELECT COUNT(*) AS count FROM estate_campaign_files WHERE campaign_id='campaign-1'").get()).toEqual({ count: 0 });
    expect(database.prepare("SELECT COUNT(*) AS count FROM estate_campaign_approvals WHERE campaign_id='campaign-1'").get()).toEqual({ count: 0 });
    database.close();
  });

  it.each([
    ['an enabled Estate agency', { enabled: true }],
    ['an active Estate job', { activeJob: true }],
  ])('rolls back before changing canonical tables when there is %s', (_label, options) => {
    const database = fixture(options);
    expect(() => migrate(database)).toThrow(/NOT NULL constraint failed/u);
    expect(database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='estate_campaigns'").get()?.sql)
      .toContain('UNIQUE (property_id, version)');
    expect(database.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table' AND name LIKE '%_rebuild'").get()).toEqual({ count: 0 });
    expect(database.prepare('SELECT COUNT(*) AS count FROM estate_campaign_files').get()).toEqual({ count: 1 });
    expect(database.prepare('SELECT COUNT(*) AS count FROM estate_campaign_approvals').get()).toEqual({ count: 1 });
    database.close();
  });

  it('checks remote readiness and verification results fail closed', () => {
    const before = assertReadyForCampaignSchemaUpgrade({
      campaigns: 8, files: 44, approvals: 3, enabled_agencies: 0, active_jobs: 0, helper_tables: 0, pause_triggers: 9,
      campaign_definition: 'CREATE TABLE estate_campaigns (property_id TEXT, version INTEGER, UNIQUE (property_id, version))',
    });
    expect(before).toEqual({ campaigns: 8, files: 44, approvals: 3 });
    expect(() => assertReadyForCampaignSchemaUpgrade({
      campaigns: 8, files: 44, approvals: 3, enabled_agencies: 1, active_jobs: 0, helper_tables: 0, pause_triggers: 9,
      campaign_definition: 'CREATE TABLE estate_campaigns (UNIQUE (property_id, version))',
    })).toThrow(/not paused/u);

    const verified = [
      { success: true, results: [{ campaigns: 8, files: 44, approvals: 3, helper_tables: 0, quota_triggers: 2, pause_triggers: 9,
        campaign_definition: 'CREATE TABLE estate_campaigns (UNIQUE (organisation_id, property_id, version))' }] },
      { success: true, results: [] },
      { success: true, results: [{ quick_check: 'ok' }] },
    ];
    expect(() => assertCampaignSchemaUpgradeVerified(verified, before)).not.toThrow();
    expect(() => assertCampaignSchemaUpgradeVerified(
      [{ ...verified[0], results: [{ ...verified[0]!.results![0], files: 43 }] }, verified[1], verified[2]], before,
    )).toThrow(/files count changed/u);
  });

  it('allows temporary pause triggers while still verifying the canonical schema', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(canonicalSchema);
    database.exec(pause);
    expect(() => assertDatabaseSchema(canonicalSchema, database.prepare(schemaMetadataQuery).all())).not.toThrow();
    database.close();
  });
});
