import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { database } from './helpers.js';

const canonicalSchema = readFileSync('db/schema.sql', 'utf8');
const migration = readFileSync('db/operations/add-eircode-address-cache.sql', 'utf8');

const validInsert = `INSERT INTO eircode_address_cache(
  eircode,address,county,latitude,longitude,source,source_url,source_version,
  source_record_reference,source_published_at,details_json,created_at,verified_at,revision,history_json
) VALUES(
  'D02X285','Government Buildings, Upper Merrion Street, Dublin 2','Dublin',53.3397,-6.2528,
  'public-register','https://example.test/record','2026-11','record-1','2026-11-01T00:00:00.000Z',
  '{"coordinateSource":"public-register"}',1,2,1,'[]'
)`;

describe('Eircode address cache schema', () => {
  it('uses an add-only idempotent migration with the canonical table definition', () => {
    const migrated = database();
    migrated.raw.exec(migration);
    migrated.raw.exec(migration);
    const canonical = database();
    canonical.raw.exec(canonicalSchema);

    const definition = (raw: typeof migrated.raw) => {
      const row = raw.prepare(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name='eircode_address_cache'",
      ).get();
      if (!row || typeof row.sql !== 'string') throw new Error('Eircode address cache table is unavailable');
      return row.sql.replace('CREATE TABLE IF NOT EXISTS', 'CREATE TABLE');
    };

    expect(definition(migrated.raw)).toBe(definition(canonical.raw));
  });

  it('accepts public evidence with paired WGS84 coordinates and inline audit history', () => {
    const raw = database().raw;
    raw.exec(migration);
    expect(() => raw.exec(validInsert)).not.toThrow();
  });

  it.each([
    ["lower-case Eircode", validInsert.replace('D02X285', 'd02x285')],
    ['unpaired coordinates', validInsert.replace('53.3397,-6.2528', '53.3397,NULL')],
    ['out-of-range coordinates', validInsert.replace('53.3397,-6.2528', '91,-6.2528')],
    ['coordinates without their source', validInsert.replace(`'{"coordinateSource":"public-register"}'`, "'{}'")],
    ['non-object details', validInsert.replace(`'{"coordinateSource":"public-register"}'`, "'[]'")],
    ['more than 24 history entries', validInsert.replace("'[]'", `'[${Array(25).fill('{}').join(',')}]'`)],
  ])('rejects %s', (_label, statement) => {
    const raw = database().raw;
    raw.exec(migration);
    expect(() => raw.exec(statement)).toThrow();
  });
});
