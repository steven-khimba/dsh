import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  auditCanonicalSchema,
  auditRepositoryTablePermissions,
  auditTablePermissions,
  extractTableDeclarations,
  type TablePermissionRegister,
} from '../scripts/table-permissions.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let register: TablePermissionRegister;

describe('explicit table permissions', () => {
  beforeAll(async () => {
    register = JSON.parse(await readFile(resolve(root, 'docs/table-permissions.json'), 'utf8')) as TablePermissionRegister;
  });

  it('matches the pre-rule repository baseline', async () => {
    await expect(auditRepositoryTablePermissions(root, register)).resolves.toEqual([]);
  });

  it('rejects permanent, temporary, helper and Python-created tables without approval', () => {
    const declarations = [
      ...extractTableDeclarations('CREATE TABLE customer_notes (id TEXT);', 'db/add-notes.sql'),
      ...extractTableDeclarations('CREATE TEMP TABLE migration_helper AS SELECT 1;', 'db/migrate.sql'),
      ...extractTableDeclarations('sql.execute("CREATE TEMPORARY TABLE staging_rows (id TEXT)")', 'runtime/import.py'),
      ...extractTableDeclarations("schema.createTable('orm_events', definition)", 'apps/orm.ts'),
    ];
    expect(auditTablePermissions(declarations, register)).toEqual([
      'New permanent table customer_notes in db/add-notes.sql has no explicit user approval.',
      'New temporary table migration_helper in db/migrate.sql has no explicit user approval.',
      'New temporary table staging_rows in runtime/import.py has no explicit user approval.',
      'New permanent table orm_events in apps/orm.ts has no explicit user approval.',
    ]);
  });

  it('does not allow a new name to be disguised as part of the pre-rule baseline', () => {
    const changed = structuredClone(register);
    changed.baselineTables.push('quietly_added');
    expect(auditTablePermissions([], changed)).toContain(
      'The verified table guard register changed. New tables belong in explicit approvals, and retired tables must remain denied.',
    );
  });

  it('does not allow a retired-table denial to be removed from the register', () => {
    const changed = structuredClone(register);
    changed.retiredTables = changed.retiredTables.filter(name => name !== 'estate_properties');
    expect(auditTablePermissions([], changed)).toContain(
      'The verified table guard register changed. New tables belong in explicit approvals, and retired tables must remain denied.',
    );
  });

  it('does not allow a retired table to return through an approval or baseline edit', () => {
    const declaration = extractTableDeclarations('CREATE TABLE estate_properties (id TEXT);', 'db/schema.sql');
    const changed = structuredClone(register);
    changed.baselineTables.push('estate_properties');
    changed.approvals.push({
      name: 'estate_properties',
      purpose: 'Attempt to restore the retired property master.',
      approvedAt: '2026-11-12',
      userApproval: 'This synthetic test entry must never permit the retired table.',
    });
    expect(auditTablePermissions(declaration, changed)).toContain(
      'Retired table estate_properties in db/schema.sql must not be recreated.',
    );
  });

  it('cannot be bypassed by adding an ownership classification', () => {
    const classifiedElsewhere = { tables: { secret_property_copy: { role: 'service' } } };
    expect(classifiedElsewhere.tables.secret_property_copy.role).toBe('service');
    const declaration = extractTableDeclarations('CREATE TABLE secret_property_copy (id TEXT);', 'db/schema.sql');
    expect(auditTablePermissions(declaration, register)).toContain(
      'New permanent table secret_property_copy in db/schema.sql has no explicit user approval.',
    );
  });

  it('accepts a literal table only when its exact name has a complete recorded user approval', () => {
    const approved: TablePermissionRegister = structuredClone(register);
    approved.approvals.push({
      name: 'approved_audit_receipts',
      purpose: 'Retain immutable audit receipts for seven years.',
      approvedAt: '2026-11-11',
      userApproval: 'I explicitly approve the approved_audit_receipts table for audit receipts.',
    });
    const declaration = extractTableDeclarations('CREATE TABLE approved_audit_receipts (id TEXT);', 'db/approved.sql');
    expect(auditTablePermissions(declaration, approved)).toEqual([]);
  });

  it('limits the approved email address-book tables to the plugin schema', async () => {
    const source = 'node_modules/dsh-email/lib/contacts.js';
    const schema = await readFile(resolve(root, source), 'utf8');
    const declarations = extractTableDeclarations(schema, source);
    expect(declarations).toEqual([
      { name: 'contact', source, temporary: false },
      { name: 'meta', source, temporary: false },
      { name: 'sync_state', source, temporary: false },
    ]);
    expect(auditTablePermissions(declarations, register)).toEqual([]);
    const d1Declarations = declarations.map(declaration => ({ ...declaration, source: 'db/schema.sql' }));
    expect(auditTablePermissions(d1Declarations, register)).toEqual(
      ['contact', 'meta', 'sync_state'].map(name =>
        `New permanent table ${name} in db/schema.sql has no explicit user approval.`),
    );
  });

  it('rejects computed table targets unless the exact declaration already existed in the baseline', () => {
    const target = '${' + 'tableName}';
    const declaration = extractTableDeclarations(`db.exec(\`CREATE TABLE ${target} (id TEXT)\`);`, 'apps/new-store.ts');
    expect(auditTablePermissions(declaration, register)).toEqual([
      `New dynamic table declaration apps/new-store.ts|permanent|${target} is not permitted (found 1, baseline 0); use an explicitly approved literal table name.`,
    ]);
  });

  it('verifies the canonical schema by executing it, not only by scanning it', async () => {
    await expect(auditCanonicalSchema('CREATE TABLE audit_events (id TEXT);', register)).resolves.toEqual([]);
  });

  it('catches a table hidden from the regex scanner by a SQL comment', async () => {
    const errors = await auditCanonicalSchema('CREATE/**/TABLE sneaky_table (id TEXT);', register);
    expect(errors).toContain('Canonical schema creates table sneaky_table that the permission scanner does not see; fix the declaration formatting or the scanner.');
    expect(errors).toContain('New permanent table sneaky_table in db/schema.sql has no explicit user approval.');
  });

  it('rejects a phantom declaration inside a string literal', async () => {
    const sql = "CREATE TABLE audit_events (id TEXT); INSERT INTO audit_events VALUES ('CREATE TABLE phantom_table (id TEXT)');";
    const errors = await auditCanonicalSchema(sql, register);
    expect(errors).toContain('Permission scanner reports table phantom_table in db/schema.sql but executing the schema does not create it; remove the phantom declaration (comment or string literal).');
  });

  it('reports a canonical schema that does not execute', async () => {
    const errors = await auditCanonicalSchema('CREATE TABLE broken (', register);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^Canonical schema db\/schema\.sql does not execute: /u);
  });
});
