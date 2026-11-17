import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { missingValuationLearningColumns, valuationLearningColumns } from '../scripts/upgrade-valuation-learning.mjs';
import { assertDatabaseSchema, schemaMetadataQuery } from '../scripts/database-schema.mjs';
import { database } from './helpers.js';

describe('valuation learning additive upgrade', () => {
  it('supports old, partial and current installations and rejects incompatible definitions', () => {
    const original = [{ table_exists: 1, name: 'organisation_id', type: 'TEXT', notnull: 0, dflt_value: null }];
    expect(missingValuationLearningColumns(original)).toEqual(valuationLearningColumns.map(column => column.name));
    const first = { table_exists: 1, name: 'valuation_learning_json', type: 'TEXT', notnull: 1, dflt_value: "'{}'" };
    expect(missingValuationLearningColumns([...original, first])).toEqual(['valuation_learning_revision']);
    expect(() => missingValuationLearningColumns([])).toThrow('table is missing');
    expect(() => missingValuationLearningColumns([{ ...first, notnull: 0 }])).toThrow('canonical definition');
  });

  it('preserves existing settings and produces the canonical schema without a new table', () => {
    const schema = readFileSync('db/schema.sql', 'utf8');
    const legacy = valuationLearningColumns.reduce((sql, column) => sql.replace(`  ${column.name} ${column.type} NOT NULL DEFAULT ${column.defaultValue},\n`, ''), schema);
    const db = database();
    db.raw.exec(legacy);
    db.raw.prepare('INSERT INTO organisations(id,name,daily_model_requests,created_at) VALUES(?,?,?,?)').run('org-existing', 'Existing agency', 2, 1);
    db.raw.prepare('INSERT INTO users VALUES(?,?,?,?)').run('user-existing', 'existing@example.com', 'Existing user', 1);
    db.raw.prepare("INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by,email_addresses_json) VALUES(?,1,1,?,?)")
      .run('org-existing', 'user-existing', '[{"id":"office","label":"Office","address":"office@example.com"}]');
    const before = db.raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    for (const column of valuationLearningColumns) db.raw.exec(`ALTER TABLE estate_settings ADD COLUMN ${column.name} ${column.type} NOT NULL DEFAULT ${column.defaultValue}`);
    expect(db.raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).toEqual(before);
    expect(missingValuationLearningColumns(db.raw.prepare("SELECT 1 AS table_exists,* FROM pragma_table_info('estate_settings')").all() as Record<string, unknown>[])).toEqual([]);
    expect(db.raw.prepare('SELECT valuation_learning_json,valuation_learning_revision,enabled,email_addresses_json FROM estate_settings').get()).toEqual({
      valuation_learning_json: '{}', valuation_learning_revision: 1, enabled: 1,
      email_addresses_json: '[{"id":"office","label":"Office","address":"office@example.com"}]',
    });
    expect(() => assertDatabaseSchema(schema, db.raw.prepare(schemaMetadataQuery).all())).not.toThrow();
  });
});
