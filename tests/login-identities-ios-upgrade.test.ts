import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assertDatabaseSchema, schemaMetadataQuery } from '../scripts/database-schema.mjs';

const operation = readFileSync('db/operations/upgrade-login-identities-ios.sql', 'utf8');
const canonicalSchema = readFileSync('db/schema.sql', 'utf8');
const legacyIdentityDefinition = `CREATE TABLE login_identities (
  provider TEXT NOT NULL CHECK(provider = 'google'),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(provider,issuer,subject)
);
CREATE INDEX login_identity_user ON login_identities(user_id);`;
const legacySchema = canonicalSchema.replace(
  /CREATE TABLE login_identities \([\s\S]*?\n\);\nCREATE INDEX login_identity_user ON login_identities\(user_id\);/u,
  legacyIdentityDefinition,
);

function legacyDatabase() {
  const database = new DatabaseSync(':memory:');
  database.exec(`${legacySchema}
    INSERT INTO users(id,email,name,created_at) VALUES
      ('alice','alice@example.test','Alice',1),
      ('bob','bob@example.test','Bob',1);
    INSERT INTO login_identities(provider,issuer,subject,user_id,created_at) VALUES
      ('google','https://accounts.google.com','alice-google','alice',100),
      ('google','https://accounts.google.com','bob-google','bob',200);
  `);
  return database;
}

function applyOperation(database: DatabaseSync) {
  database.exec('BEGIN IMMEDIATE;');
  try {
    database.exec(operation);
    database.exec('COMMIT;');
  } catch (error) {
    database.exec('ROLLBACK;');
    throw error;
  }
}

describe('native iOS login identity upgrade', () => {
  it('preserves Google identities and removes the approved helper', () => {
    const database = legacyDatabase();
    applyOperation(database);

    expect(database.prepare(`SELECT provider,issuer,subject,user_id,created_at,provider_credential_encrypted
      FROM login_identities ORDER BY user_id`).all()).toEqual([
      { provider: 'google', issuer: 'https://accounts.google.com', subject: 'alice-google', user_id: 'alice', created_at: 100, provider_credential_encrypted: null },
      { provider: 'google', issuer: 'https://accounts.google.com', subject: 'bob-google', user_id: 'bob', created_at: 200, provider_credential_encrypted: null },
    ]);
    expect(database.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='login_identities_ios_rebuild'").get())
      .toBeUndefined();
    expect(database.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name='login_identity_user'").get())
      .toEqual({ name: 'login_identity_user' });
    expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(() => assertDatabaseSchema(canonicalSchema, database.prepare(schemaMetadataQuery).all())).not.toThrow();
  });

  it('accepts only Google or Apple and restricts stored revocation credentials to Apple', () => {
    const database = legacyDatabase();
    applyOperation(database);

    database.prepare(`INSERT INTO login_identities
      (provider,issuer,subject,user_id,created_at,provider_credential_encrypted)
      VALUES(?,?,?,?,?,?)`).run('apple', 'https://appleid.apple.com', 'apple-subject', 'alice', 300, 'sealed-credential');
    expect(() => database.prepare(`INSERT INTO login_identities
      (provider,issuer,subject,user_id,created_at,provider_credential_encrypted)
      VALUES(?,?,?,?,?,?)`).run('microsoft', 'https://login.microsoftonline.com', 'ms-subject', 'alice', 300, null)).toThrow();
    expect(() => database.prepare(`INSERT INTO login_identities
      (provider,issuer,subject,user_id,created_at,provider_credential_encrypted)
      VALUES(?,?,?,?,?,?)`).run('google', 'https://accounts.google.com', 'google-with-secret', 'alice', 300, 'sealed-credential')).toThrow();
  });

  it('refuses a repeated operation without losing an Apple revocation credential', () => {
    const database = legacyDatabase();
    applyOperation(database);
    database.prepare(`INSERT INTO login_identities
      (provider,issuer,subject,user_id,created_at,provider_credential_encrypted)
      VALUES(?,?,?,?,?,?)`).run('apple', 'https://appleid.apple.com', 'apple-subject', 'alice', 300, 'sealed-credential');

    expect(() => applyOperation(database)).toThrow();
    expect(database.prepare("SELECT provider_credential_encrypted FROM login_identities WHERE provider='apple'").get())
      .toEqual({ provider_credential_encrypted: 'sealed-credential' });
    expect(database.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='login_identities_ios_rebuild'").get())
      .toBeUndefined();
  });

  it('refuses an unexpected inbound relationship before replacing the canonical table', () => {
    const database = legacyDatabase();
    database.exec(`CREATE TABLE external_identity_reference (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      FOREIGN KEY(provider,issuer,subject) REFERENCES login_identities(provider,issuer,subject)
    );`);

    expect(() => applyOperation(database)).toThrow();
    expect(database.prepare('SELECT COUNT(*) AS count FROM login_identities').get()).toEqual({ count: 2 });
    expect(database.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='login_identities_ios_rebuild'").get())
      .toBeUndefined();
  });

  it('rolls back without replacing the canonical table when legacy rows violate the new provider contract', () => {
    const database = legacyDatabase();
    database.exec('PRAGMA foreign_keys = OFF; DROP INDEX login_identity_user; ALTER TABLE login_identities RENAME TO old_login_identities;');
    database.exec(`
      CREATE TABLE login_identities (
        provider TEXT NOT NULL, issuer TEXT NOT NULL, subject TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id), created_at INTEGER NOT NULL,
        PRIMARY KEY(provider,issuer,subject)
      );
      INSERT INTO login_identities SELECT * FROM old_login_identities;
      INSERT INTO login_identities VALUES ('microsoft','issuer','subject','alice',300);
      DROP TABLE old_login_identities;
      CREATE INDEX login_identity_user ON login_identities(user_id);
      PRAGMA foreign_keys = ON;
    `);

    expect(() => applyOperation(database)).toThrow();
    expect(database.prepare("SELECT COUNT(*) AS count FROM login_identities WHERE provider='microsoft'").get())
      .toEqual({ count: 1 });
    expect(database.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='login_identities_ios_rebuild'").get())
      .toBeUndefined();
  });
});
