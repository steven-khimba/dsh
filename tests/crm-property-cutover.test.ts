import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractTableDeclarations } from '../scripts/table-permissions.mjs';
import {
  extractCreateObject, generateCrmPropertyCutover, propertySourceDigest, RETAINED_TABLES, SOURCE_TABLES,
} from '../scripts/crm-property-cutover.mjs';

const targetSchema = readFileSync(resolve('db/schema.sql'), 'utf8');
const propertyId = '01944444-0040-7444-8444-004444444401';
const organisationId = 'org-synthetic';
const userId = 'user-synthetic';
const brandId = 'brand-synthetic';
const timestamp = 1_800_000_000;

const propertyRow = {
  id: propertyId, organisation_id: organisationId, marketing_type: 'sale', address: '1 Synthetic Test Street',
  price: 450000, price_qualifier: 'asking', bedrooms: 3, bathrooms: 2, status: 'facts_confirmed',
  facts_json: '{"type":"house"}', fact_suggestions_json: '[]', facts_status: 'confirmed', revision: 3,
  created_by: userId, created_at: timestamp, updated_by: userId, updated_at: timestamp,
  fact_suggestions_job_id: null, category: 'residential', is_auction: 0,
};

const receipt = () => ({ properties: [{
  organisationId, legacyId: propertyId, crmId: propertyId, sourceDigest: propertySourceDigest(propertyRow),
}] });

const predecessorProperty = `CREATE TABLE estate_properties (
  id TEXT PRIMARY KEY,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  marketing_type TEXT NOT NULL CHECK(marketing_type IN ('sale','letting')),
  address TEXT NOT NULL,
  price INTEGER,
  price_qualifier TEXT,
  bedrooms INTEGER,
  bathrooms INTEGER,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','facts_confirmed','campaign_ready','approved','archived')),
  facts_json TEXT NOT NULL DEFAULT '{}',
  fact_suggestions_json TEXT NOT NULL DEFAULT '[]',
  facts_status TEXT NOT NULL DEFAULT 'unconfirmed' CHECK(facts_status IN ('unconfirmed','confirmed','conflicted')),
  revision INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL REFERENCES users(id),
  updated_at INTEGER NOT NULL,
  fact_suggestions_job_id TEXT,
  category TEXT CHECK(category IN ('residential','new_homes','commercial','farm','stud_farm','development_land')),
  is_auction INTEGER NOT NULL DEFAULT 0 CHECK(is_auction IN (0,1) AND (is_auction=0 OR marketing_type='sale'))
);`;

function predecessorTable(name: string) {
  let sql = extractCreateObject(targetSchema, 'TABLE', name);
  sql = sql.replace(/property_id TEXT NOT NULL,/u, 'property_id TEXT NOT NULL REFERENCES estate_properties(id) ON DELETE CASCADE,')
    .replace(/property_id TEXT,/u, 'property_id TEXT REFERENCES estate_properties(id) ON DELETE CASCADE,');
  if (name === 'estate_campaigns') {
    sql = sql.replace("  asset_ids TEXT NOT NULL DEFAULT '[]',\n", '')
      .replace('  approved_at INTEGER,\n', "  approved_at INTEGER, asset_ids TEXT NOT NULL DEFAULT '[]',\n");
  }
  return sql;
}

const oldVoiceTrigger = `CREATE TRIGGER estate_voice_note_source_deleted AFTER UPDATE OF delete_requested_at ON estate_assets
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
END;`;

const propertyDraftTrigger = `CREATE TRIGGER office_drafts_property_deleted
AFTER DELETE ON estate_properties
BEGIN
  DELETE FROM office_drafts WHERE organisation_id=OLD.organisation_id AND resource_id=OLD.id
    AND kind IN ('property-details', 'property-facts', 'property-assistant', 'marketing', 'transcript');
END;`;

function literal(value: unknown): string {
  if (value === null) return 'NULL';
  if (typeof value === 'number') return String(value);
  return `'${String(value).replaceAll("'", "''")}'`;
}

function insert(table: string, row: Record<string, unknown>) {
  const entries = Object.entries(row);
  return `INSERT INTO "${table}" (${entries.map(([key]) => `"${key}"`).join(',')}) VALUES (${entries.map(([, value]) => literal(value)).join(',')});`;
}

function syntheticSnapshot() {
  const tables = [predecessorProperty, ...RETAINED_TABLES.map(predecessorTable)];
  const rows = [
    insert('estate_properties', propertyRow),
    insert('estate_assets', { id: 'asset-voice', organisation_id: organisationId, property_id: propertyId, brand_version_id: null,
      kind: 'voice_note', filename: 'voice.webm', content_type: 'audio/webm', storage_key: 'estate/synthetic/voice.webm', bytes: 101,
      digest: 'a'.repeat(64), created_by: userId, created_at: timestamp, delete_requested_at: null, deleted_at: null, is_generated: 0, generated_by_job_id: null }),
    insert('estate_assets', { id: 'asset-transcript', organisation_id: organisationId, property_id: propertyId, brand_version_id: null,
      kind: 'transcript', filename: 'transcript.txt', content_type: 'text/plain', storage_key: 'estate/synthetic/transcript.txt', bytes: 42,
      digest: 'b'.repeat(64), created_by: userId, created_at: timestamp, delete_requested_at: null, deleted_at: null, is_generated: 1, generated_by_job_id: null }),
    insert('estate_campaigns', { id: 'campaign-1', organisation_id: organisationId, property_id: propertyId, brand_version_id: brandId,
      version: 1, revision: 1, property_revision: 3, status: 'ready', content_json: '{}', issues_json: '[]', photo_order_json: '[]',
      crops_json: '{}', created_by: userId, created_at: timestamp, updated_by: userId, updated_at: timestamp,
      approved_by: null, approved_at: null, asset_ids: '[]' }),
    insert('estate_draft_material', { id: 'draft-material-1', organisation_id: organisationId, user_id: userId, operation_id: 'operation-1',
      property_id: propertyId, kind: 'photo', filename: 'draft.jpg', content_type: 'image/jpeg', storage_key: 'estate/synthetic/draft.jpg',
      bytes: 80, digest: 'c'.repeat(64), created_at: timestamp, delete_requested_at: null }),
    insert('estate_history', { id: 'history-1', organisation_id: organisationId, property_id: propertyId, actor_user_id: userId,
      action: 'property.created', target_id: propertyId, metadata_json: '{}', created_at: timestamp }),
    insert('estate_property_messages', { id: 'message-1', organisation_id: organisationId, property_id: propertyId, user_id: userId,
      role: 'user', content: 'Synthetic question', job_id: null, created_at: timestamp }),
    insert('estate_voice_drafts', { id: 'voice-draft-1', organisation_id: organisationId, user_id: userId, property_id: propertyId,
      filename: 'voice.webm', content_type: 'audio/webm', updated_at: timestamp, deleted_at: null, expected_chunks: 1 }),
    insert('estate_voice_notes', { asset_id: 'asset-voice', organisation_id: organisationId, property_id: propertyId, user_id: userId,
      operation_key: 'voice-operation', fingerprint: 'voice-fingerprint', draft_id: 'voice-draft-1', provider_json: '{"duration":1}' }),
    insert('estate_transcripts', { id: 'transcript-1', organisation_id: organisationId, property_id: propertyId,
      source_asset_id: 'asset-voice', document_asset_id: 'asset-transcript', revision: 1, segments_json: '[]', created_by: userId, created_at: timestamp }),
    insert('estate_campaign_files', { id: 'campaign-file-1', organisation_id: organisationId, campaign_id: 'campaign-1', kind: 'brochure',
      filename: 'brochure.pdf', content_type: 'application/pdf', storage_key: 'estate/synthetic/brochure.pdf', bytes: 120,
      digest: 'd'.repeat(64), created_at: timestamp }),
    insert('estate_campaign_approvals', { id: 'approval-1', organisation_id: organisationId, campaign_id: 'campaign-1', campaign_revision: 1,
      property_revision: 3, brand_version_id: brandId, approved_by: userId, approved_at: timestamp }),
    insert('estate_voice_chunks', { draft_id: 'voice-draft-1', chunk_index: 0, bytes: 101, digest: 'e'.repeat(64),
      storage_key: 'estate/synthetic/voice-chunk-0' }),
  ];
  const indexes = [
    'CREATE INDEX estate_properties_org_updated ON estate_properties(organisation_id,updated_at DESC);',
    ...['estate_assets_property', 'estate_assets_brand', 'estate_assets_provenance', 'estate_assets_generated_job',
      'estate_history_property', 'estate_voice_drafts_owner', 'estate_voice_notes_property',
      'estate_draft_material_owner', 'estate_draft_material_expiry'].map(name => extractCreateObject(targetSchema, 'INDEX', name)),
  ];
  const triggers = [
    ...['estate_job_asset_guard', 'estate_asset_storage_quota', 'estate_campaign_storage_quota',
      'estate_voice_draft_chunk_cleanup', 'estate_draft_material_cleanup'].map(name => extractCreateObject(targetSchema, 'TRIGGER', name)),
    oldVoiceTrigger, propertyDraftTrigger,
  ];
  return [...tables, ...rows, ...indexes, ...triggers].join('\n');
}

const externalSchema = `
CREATE TABLE organisations(id TEXT PRIMARY KEY,deleted_at INTEGER);
CREATE TABLE users(id TEXT PRIMARY KEY);
CREATE TABLE memberships(organisation_id TEXT,user_id TEXT,status TEXT,PRIMARY KEY(organisation_id,user_id));
CREATE TABLE estate_settings(organisation_id TEXT PRIMARY KEY,enabled INTEGER);
CREATE TABLE estate_brand_versions(id TEXT PRIMARY KEY,organisation_id TEXT);
CREATE TABLE estate_jobs(id TEXT PRIMARY KEY,organisation_id TEXT,actor_user_id TEXT,snapshot_json TEXT,status TEXT);
CREATE TABLE estate_storage_deletions(storage_key TEXT PRIMARY KEY,organisation_id TEXT,bytes INTEGER,created_at INTEGER);
CREATE TABLE office_drafts(organisation_id TEXT,user_id TEXT,id TEXT,kind TEXT,resource_id TEXT);
INSERT INTO organisations VALUES('${organisationId}',NULL);
INSERT INTO users VALUES('${userId}');
INSERT INTO memberships VALUES('${organisationId}','${userId}','active');
INSERT INTO estate_settings VALUES('${organisationId}',1);
INSERT INTO estate_brand_versions VALUES('${brandId}','${organisationId}');
`;

function sourceDatabase(snapshot = syntheticSnapshot()) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=OFF;');
  db.exec(externalSchema);
  db.exec(snapshot);
  db.exec('PRAGMA foreign_keys=ON;');
  return db;
}

function retainedRows(db: DatabaseSync) {
  return Object.fromEntries(RETAINED_TABLES.map(table => [table,
    db.prepare(`SELECT * FROM "${table}" ORDER BY 1,2`).all()]));
}

function applyImplicitly(db: DatabaseSync, sql: string) {
  db.exec('BEGIN;');
  try { db.exec(sql); db.exec('COMMIT;'); }
  catch (error) { db.exec('ROLLBACK;'); throw error; }
}

describe('CRM property cutover generator', () => {
  it('extracts quoted schema statements without treating their punctuation as syntax', () => {
    const schema = `
CREATE TABLE quoted_values (
  id TEXT CHECK(id IN (')', '(')),
  note TEXT DEFAULT 'it''s ); still quoted',
  [closing)column] TEXT
);
CREATE UNIQUE INDEX quoted_values_note ON quoted_values(note) WHERE note <> 'semi;colon';
CREATE TABLE following_table (id TEXT PRIMARY KEY);
`;
    expect(extractCreateObject(schema, 'TABLE', 'quoted_values')).toContain("note TEXT DEFAULT 'it''s ); still quoted'");
    expect(extractCreateObject(schema, 'TABLE', 'quoted_values')).not.toContain('following_table');
    expect(extractCreateObject(schema, 'INDEX', 'quoted_values_note'))
      .toBe("CREATE UNIQUE INDEX quoted_values_note ON quoted_values(note) WHERE note <> 'semi;colon';");
  });

  it('rebuilds only approved existing tables and preserves every retained row and R2 key exactly', () => {
    const snapshot = syntheticSnapshot();
    const db = sourceDatabase(snapshot);
    const before = retainedRows(db);
    const sql = generateCrmPropertyCutover({ snapshotSql: snapshot, targetSchemaSql: targetSchema, receipt: receipt() });
    expect(sql).not.toMatch(/^\s*(?:BEGIN|COMMIT)\s*;/gmu);
    const declared = new Set(extractTableDeclarations(sql, 'generated-cutover.sql').filter(item => 'name' in item).map(item => item.name));
    expect([...declared].every(name => SOURCE_TABLES.includes(name))).toBe(true);
    expect(RETAINED_TABLES.every(name => declared.has(name))).toBe(true);
    applyImplicitly(db, sql);
    expect(retainedRows(db)).toEqual(before);
    expect(db.prepare("SELECT storage_key FROM estate_assets ORDER BY storage_key").all()).toEqual([
      { storage_key: 'estate/synthetic/transcript.txt' }, { storage_key: 'estate/synthetic/voice.webm' },
    ]);
    expect(db.prepare("SELECT storage_key FROM estate_campaign_files").get()).toEqual({ storage_key: 'estate/synthetic/brochure.pdf' });
    expect(db.prepare("SELECT storage_key FROM estate_draft_material").get()).toEqual({ storage_key: 'estate/synthetic/draft.jpg' });
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='estate_properties'").get()).toBeUndefined();
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    db.close();
  });

  it('rejects a wrong CRM receipt and a changed reviewed source schema before producing SQL', () => {
    const snapshot = syntheticSnapshot();
    expect(() => generateCrmPropertyCutover({ snapshotSql: snapshot, targetSchemaSql: targetSchema,
      receipt: { properties: [{ ...receipt().properties[0]!, crmId: 'different-id' }] } })).toThrow(/exactly preserve legacy/u);
    expect(() => generateCrmPropertyCutover({ snapshotSql: snapshot.replace('expected_chunks INTEGER', 'unexpected_column TEXT, expected_chunks INTEGER'),
      targetSchemaSql: targetSchema, receipt: receipt() })).toThrow(/reviewed production predecessor/u);
  });

  it('rolls back on a changed live source and on a target constraint failure', () => {
    const snapshot = syntheticSnapshot();
    const sql = generateCrmPropertyCutover({ snapshotSql: snapshot, targetSchemaSql: targetSchema, receipt: receipt() });

    const changed = sourceDatabase(snapshot);
    changed.prepare("UPDATE estate_assets SET filename='changed-after-freeze.jpg' WHERE id='asset-voice'").run();
    expect(() => applyImplicitly(changed, sql)).toThrow();
    expect(changed.prepare("SELECT filename FROM estate_assets WHERE id='asset-voice'").get()).toEqual({ filename: 'changed-after-freeze.jpg' });
    expect(changed.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='estate_properties'").get()).toEqual({ 1: 1 });
    changed.close();

    const constrained = sourceDatabase(snapshot);
    constrained.exec('PRAGMA foreign_keys=OFF;');
    constrained.prepare('DELETE FROM estate_brand_versions WHERE id=?').run(brandId);
    constrained.exec('PRAGMA foreign_keys=ON;');
    expect(() => applyImplicitly(constrained, sql)).toThrow(/FOREIGN KEY/u);
    expect(constrained.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='estate_properties'").get()).toEqual({ 1: 1 });
    expect(constrained.prepare("SELECT storage_key FROM estate_assets WHERE id='asset-voice'").get()).toEqual({ storage_key: 'estate/synthetic/voice.webm' });
    constrained.close();
  });
});
