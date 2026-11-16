import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  assertBrochureConsistency,
  assertBrochureSchemaUpgradeState,
  assertBrochureSchemaUpgradeVerified,
  assertBrochureUpgradeQuiesced,
  brochureRowCounts,
} from '../scripts/upgrade-dsh-brochure-table-names.mjs';
import { assertDatabaseSchema, schemaMetadataQuery } from '../scripts/database-schema.mjs';

const canonicalSchema = readFileSync('db/schema.sql', 'utf8');
const operation = readFileSync('db/operations/upgrade-dsh-brochure-table-names.sql', 'utf8');
const legacySchema = canonicalSchema
  .replaceAll('dsh_brochure_', 'crm_brochure_')
  .replace(/^CREATE INDEX IF NOT EXISTS estate_jobs_extraction_revision[^\n]*\n/mu, '');

function metadata(database: DatabaseSync) {
  return database.prepare(schemaMetadataQuery).all();
}

function fixture() {
  const database = new DatabaseSync(':memory:');
  database.exec(legacySchema);
  database.exec(`
    INSERT INTO organisations(id,name,created_at) VALUES('org-a','Agency',1);
    INSERT INTO users(id,email,name,created_at) VALUES('alice','alice@example.test','Alice',1);
    INSERT INTO crm_brochure_reservations(
      agency_id,idempotency_key,request_digest,job_id,status,snapshot_json,brand_json,actor_user_id,created_at,updated_at
    ) VALUES('org-a','request-1','digest','job-1','queued','{}','{}','alice',1,1);
    INSERT INTO crm_brochure_source_assets(
      id,agency_id,job_id,filename,kind,content_type,storage_key,bytes,digest,created_at
    ) VALUES('source-1','org-a','job-1','source.pdf','particulars','application/pdf','source-key',10,'digest',1);
    INSERT INTO crm_brochure_files(
      id,agency_id,job_id,kind,filename,content_type,storage_key,bytes,digest,created_at
    ) VALUES('file-1','org-a','job-1','brochure','brochure.pdf','application/pdf','file-key',20,'digest',1);
    INSERT INTO crm_brochure_styles(agency_id,revision,style_json) VALUES('org-a',1,'{}');
  `);
  return database;
}

describe('DSH brochure table-name schema upgrade', () => {
  it('recognises exact legacy and current states and rejects partial or mixed states', () => {
    const database = fixture();
    expect(assertBrochureSchemaUpgradeState(metadata(database))).toBe('needed');
    database.exec('ALTER TABLE crm_brochure_styles RENAME TO dsh_brochure_styles');
    expect(() => assertBrochureSchemaUpgradeState(metadata(database))).toThrow('incomplete or mixed');

    const current = new DatabaseSync(':memory:');
    current.exec(canonicalSchema);
    expect(assertBrochureSchemaUpgradeState(metadata(current))).toBe('current');
    current.close();
    database.close();
  });

  it('renames in place, preserves every row and produces the exact canonical schema', () => {
    const database = fixture();
    const before = brochureRowCounts({ reservations: 1, source_assets: 1, files: 1, styles: 1 });
    database.exec(`BEGIN IMMEDIATE;\n${operation}\nCOMMIT;`);

    expect(assertBrochureSchemaUpgradeState(metadata(database))).toBe('current');
    expect(() => assertDatabaseSchema(canonicalSchema, metadata(database))).not.toThrow();
    const row = database.prepare(`SELECT
      (SELECT COUNT(*) FROM dsh_brochure_reservations) AS reservations,
      (SELECT COUNT(*) FROM dsh_brochure_source_assets) AS source_assets,
      (SELECT COUNT(*) FROM dsh_brochure_files) AS files,
      (SELECT COUNT(*) FROM dsh_brochure_styles) AS styles`).get();
    expect(assertBrochureSchemaUpgradeVerified([{ success: true, results: [row] }], before)).toEqual(before);
    expect(database.prepare("SELECT [table] FROM pragma_foreign_key_list('dsh_brochure_files')").get()).toEqual({ table: 'dsh_brochure_reservations' });
    database.close();
  });

  it('fails verification on lost rows, foreign-key errors or a failed quick check', () => {
    const before = { reservations: 1, source_assets: 1, files: 1, styles: 1 };
    expect(() => assertBrochureSchemaUpgradeVerified([
      { success: true, results: [{ ...before, files: 0 }] },
    ], before)).toThrow('files count changed');
    expect(() => assertBrochureConsistency([
      { success: true, results: [{ table: 'dsh_brochure_files' }] },
      { success: true, results: [{ quick_check: 'ok' }] },
    ])).toThrow('Foreign-key verification failed');
    expect(() => assertBrochureConsistency([
      { success: true, results: [] },
      { success: true, results: [{ quick_check: 'corrupt' }] },
    ])).toThrow('quick integrity verification failed');
  });

  it('requires queued, running and retrying brochure work to drain before the cutover', () => {
    const counts = { reservations: 2, active_reservations: 0, source_assets: 1, files: 1, styles: 1 };
    expect(assertBrochureUpgradeQuiesced(counts)).toEqual({
      reservations: 2, source_assets: 1, files: 1, styles: 1,
    });
    expect(() => assertBrochureUpgradeQuiesced({ ...counts, active_reservations: 1 }))
      .toThrow('Brochure jobs are not drained');
  });
});
