import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { assertAgencyEmailAddressUpgradeState } from '../scripts/upgrade-agency-email-addresses.mjs';
import { assertDatabaseSchema, schemaMetadataQuery } from '../scripts/database-schema.mjs';
import { database } from './helpers.js';

describe('agency email address schema upgrade', () => {
  it('distinguishes the pre-upgrade schema from the canonical column', () => {
    expect(assertAgencyEmailAddressUpgradeState({
      table_exists: 1, column_name: null, declared_type: null, required: null, default_value: null,
    })).toBe('needed');
    expect(assertAgencyEmailAddressUpgradeState({
      table_exists: 1, column_name: 'email_addresses_json', declared_type: 'TEXT', required: 1, default_value: "'[]'",
    })).toBe('current');
  });

  it('rejects a missing table or a mismatched existing column', () => {
    expect(() => assertAgencyEmailAddressUpgradeState({ table_exists: 0 })).toThrow('estate_settings table is missing');
    expect(() => assertAgencyEmailAddressUpgradeState({
      table_exists: 1, column_name: 'email_addresses_json', declared_type: 'TEXT', required: 0, default_value: null,
    })).toThrow('does not match the canonical definition');
  });

  it('produces the exact canonical schema when applied to an existing database', () => {
    const schema = readFileSync('db/schema.sql', 'utf8');
    const legacy = schema.replace("  email_addresses_json TEXT NOT NULL DEFAULT '[]',\n", '');
    const db = database();
    db.raw.exec(legacy);
    db.raw.exec("ALTER TABLE estate_settings ADD COLUMN email_addresses_json TEXT NOT NULL DEFAULT '[]'");
    expect(() => assertDatabaseSchema(schema, db.raw.prepare(schemaMetadataQuery).all())).not.toThrow();
  });
});
