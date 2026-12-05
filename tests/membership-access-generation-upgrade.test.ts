import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assertDatabaseSchema, schemaMetadataQuery } from '../scripts/database-schema.mjs';
import { assertMembershipAccessGenerationUpgradeState } from '../scripts/upgrade-membership-access-generation.mjs';
import { database } from './helpers.js';

describe('membership access-generation schema upgrade', () => {
  it('distinguishes the pre-upgrade schema from the canonical column', () => {
    expect(assertMembershipAccessGenerationUpgradeState({
      table_exists: 1, column_name: null, declared_type: null, required: null, default_value: null,
    })).toBe('needed');
    expect(assertMembershipAccessGenerationUpgradeState({
      table_exists: 1, column_name: 'access_generation', declared_type: 'INTEGER', required: 1, default_value: '1',
    })).toBe('current');
  });

  it('rejects a missing table or a mismatched existing column', () => {
    expect(() => assertMembershipAccessGenerationUpgradeState({ table_exists: 0 })).toThrow('memberships table is missing');
    expect(() => assertMembershipAccessGenerationUpgradeState({
      table_exists: 1, column_name: 'access_generation', declared_type: 'INTEGER', required: 0, default_value: null,
    })).toThrow('does not match the canonical definition');
  });

  it('preserves memberships and produces the canonical schema', () => {
    const schema = readFileSync('db/schema.sql', 'utf8');
    const legacy = schema.replace('  access_generation INTEGER NOT NULL DEFAULT 1 CHECK(access_generation > 0),\n', '');
    const db = database();
    db.raw.exec(`${legacy}
      INSERT INTO organisations(id,name,created_at) VALUES('org-upgrade','Upgrade',1);
      INSERT INTO users(id,email,name,created_at) VALUES('user-upgrade','u@example.test','User',1);
      INSERT INTO memberships(organisation_id,user_id,role,status) VALUES('org-upgrade','user-upgrade','member','inactive');
      ALTER TABLE memberships ADD COLUMN access_generation INTEGER NOT NULL DEFAULT 1 CHECK(access_generation > 0);`);
    expect(db.raw.prepare('SELECT role,status,access_generation FROM memberships WHERE organisation_id=?')
      .get('org-upgrade')).toEqual({ role: 'member', status: 'inactive', access_generation: 1 });
    expect(() => assertDatabaseSchema(schema, db.raw.prepare(schemaMetadataQuery).all())).not.toThrow();
  });
});
