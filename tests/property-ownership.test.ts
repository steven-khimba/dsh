import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  auditOwnershipInventory,
  auditPropertyOwnership,
  buildPropertyInventory,
  extractDynamicWriters,
  extractLegacyWriters,
  extractTables,
  type OwnershipPolicy,
  type PropertyInventory,
} from '../scripts/property-ownership.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let inventory: PropertyInventory;
let policy: OwnershipPolicy;

function policyWithTable(name: string, role: 'service' | 'child' | 'snapshot', source: string): OwnershipPolicy {
  const copy = structuredClone(policy);
  copy.tables[name] = { role, sources: [source] };
  return copy;
}

describe('property persistence ownership guard', () => {
  beforeAll(async () => {
    inventory = await buildPropertyInventory(root);
    policy = JSON.parse(await readFile(resolve(root, 'docs/property-ownership.json'), 'utf8')) as OwnershipPolicy;
  });

  it('matches the reviewed repository inventory and CRM wiring tripwires', async () => {
    await expect(auditPropertyOwnership(root, policy)).resolves.toEqual([]);
  });

  it('rejects any runtime dependency on the retired master, including reads', () => {
    expect(auditOwnershipInventory({ ...inventory, retiredReferences: ['apps/gateway/src/regression.ts'] }, policy))
      .toContain('Retired property master estate_properties referenced by runtime source apps/gateway/src/regression.ts.');
  });

  it('rejects recreating the retired master even if it is classified as ordinary storage', () => {
    const source = 'db/reintroduce.sql';
    const tables = extractTables('CREATE TABLE estate_properties (id TEXT);', source);
    expect(auditOwnershipInventory({ ...inventory, tables: [...inventory.tables, ...tables] },
      policyWithTable('estate_properties', 'service', source)))
      .toContain('Retired property master estate_properties must not be recreated.');
  });

  it('rejects every new unclassified production table, even without a property-like name', () => {
    const tables = extractTables('CREATE TABLE feature_flags (id TEXT PRIMARY KEY);', 'db/new-feature.sql');
    const errors = auditOwnershipInventory({ ...inventory, tables: [...inventory.tables, ...tables] }, policy);
    expect(errors).toContain('Unclassified production table feature_flags (db/new-feature.sql).');
  });

  it('rejects a renamed property master even when it is misleadingly classified as a service', () => {
    const source = 'db/new-listings.sql';
    const tables = extractTables(`
      CREATE TABLE listing_records (
        id TEXT PRIMARY KEY,
        organisation_id TEXT NOT NULL,
        address TEXT NOT NULL,
        price INTEGER,
        status TEXT,
        revision INTEGER
      );
    `, source);
    const errors = auditOwnershipInventory(
      { ...inventory, tables: [...inventory.tables, ...tables] },
      policyWithTable('listing_records', 'service', source),
    );
    expect(errors).toContain('Master-like property table listing_records cannot be classified as service.');
  });

  it('accepts explicitly reviewed child and snapshot storage without treating either as a master', () => {
    const childSource = 'db/property-notes.sql';
    const snapshotSource = 'db/property-snapshots.sql';
    const child = extractTables('CREATE TABLE property_notes (id TEXT, property_id TEXT, body TEXT);', childSource);
    const snapshot = extractTables(
      'CREATE TABLE property_snapshots AS SELECT property_id, property_revision, payload FROM estate_history;',
      snapshotSource,
    );
    const reviewed = policyWithTable('property_notes', 'child', childSource);
    reviewed.tables.property_snapshots = { role: 'snapshot', sources: [snapshotSource] };
    expect(auditOwnershipInventory(
      { ...inventory, tables: [...inventory.tables, ...child, ...snapshot] },
      reviewed,
    )).toEqual([]);
  });

  it('freezes declaration sources for already reviewed table names', () => {
    const duplicate = extractTables(
      'CREATE TABLE estate_assets (id TEXT, property_id TEXT);',
      'db/operations/second-estate-assets.sql',
    );
    const errors = auditOwnershipInventory({ ...inventory, tables: [...inventory.tables, ...duplicate] }, policy);
    expect(errors).toContain('Unreviewed declaration source for estate_assets: db/operations/second-estate-assets.sql.');
  });

  it('rejects an additional identical legacy writer occurrence in the same reviewed file', () => {
    const duplicate = inventory.writers[0];
    expect(duplicate).toBeDefined();
    const errors = auditOwnershipInventory(
      { ...inventory, writers: [...inventory.writers, duplicate!] },
      policy,
    );
    expect(errors.some(error => error.includes('Unexpected estate_properties writer occurrence'))).toBe(true);
    expect(errors.some(error => error.includes('(found 2, reviewed 1)'))).toBe(true);
  });

  it('recognises quoted and conflict-mode legacy writes', () => {
    const writers = extractLegacyWriters(`
      INSERT OR REPLACE INTO "estate_properties" (id) VALUES ('one');
      REPLACE INTO [estate_properties] (id) VALUES ('two');
      UPDATE OR FAIL \`estate_properties\` SET status = 'draft';
      DELETE FROM "estate_properties" WHERE id = 'three';
    `, 'db/operations/legacy-writes.sql');
    expect(writers.map(writer => writer.operation)).toEqual([
      'INSERT OR REPLACE INTO',
      'REPLACE INTO',
      'UPDATE OR FAIL',
      'DELETE FROM',
    ]);
  });

  it('rejects JavaScript and Python template table writers whose target cannot be inventoried', () => {
    const dynamicWriters = [
      ...extractDynamicWriters('db.prepare(`UPDATE $' + '{tableName} SET status = ?`);', 'apps/gateway/src/dynamic.ts'),
      ...extractDynamicWriters('query = f"DELETE FROM {table_name} WHERE id = ?"', 'runtime/dynamic.py'),
    ];
    const errors = auditOwnershipInventory({ ...inventory, dynamicWriters }, policy);
    expect(errors).toEqual([
      'Dynamic SQL table writer is not permitted: apps/gateway/src/dynamic.ts|UPDATE.',
      'Dynamic SQL table writer is not permitted: runtime/dynamic.py|DELETE FROM.',
    ]);
  });
});
