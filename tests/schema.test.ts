import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { assertDatabaseSchema, schemaMetadataQuery } from '../scripts/database-schema.mjs';
import { database } from './helpers.js';

const schema = readFileSync('db/schema.sql', 'utf8');
const finishGoogleLogin = readFileSync('db/operations/finish-google-only-login.sql', 'utf8');
const expectedTables = [
  'audit_events',
  'connections',
  'crm_brochure_files',
  'crm_brochure_reservations',
  'crm_brochure_source_assets',
  'crm_brochure_styles',
  'estate_assets',
  'estate_brand_versions',
  'estate_campaign_approvals',
  'estate_campaign_files',
  'estate_campaigns',
  'estate_draft_material',
  'estate_history',
  'estate_jobs',
  'estate_operation_receipts',
  'estate_property_messages',
  'estate_settings',
  'estate_storage_deletions',
  'estate_transcripts',
  'estate_voice_chunks',
  'estate_voice_drafts',
  'estate_voice_notes',
  'estate_voice_quota',
  'google_login_transfers',
  'invitations',
  'login_identities',
  'memberships',
  'model_usage',
  'oauth_states',
  'office_drafts',
  'organisation_logos',
  'organisations',
  'sessions',
  'user_preferences',
  'users',
  'workspace_sessions',
  'workspace_tickets',
  'workspaces',
];
const expectedIndexes = [
  'audit_organisation',
  'crm_brochure_files_job',
  'crm_brochure_reservations_due',
  'crm_brochure_reservations_job',
  'crm_brochure_source_job',
  'estate_assets_brand',
  'estate_assets_generated_job',
  'estate_assets_property',
  'estate_assets_provenance',
  'estate_brand_analysis_job_owner',
  'estate_draft_material_expiry',
  'estate_draft_material_owner',
  'estate_history_property',
  'estate_job_one_retry',
  'estate_jobs_status',
  'estate_jobs_target_updated',
  'estate_one_active_brand',
  'estate_operation_receipts_expiry',
  'estate_voice_drafts_owner',
  'estate_voice_notes_property',
  'estate_voice_quota_day',
  'login_identity_user',
  'office_drafts_expiry',
  'one_active_workspace',
  'sessions_expiry',
];

function freshDatabase() {
  const db = database();
  db.raw.exec(schema);
  return db.raw;
}

function columns(raw: ReturnType<typeof freshDatabase>, table: string) {
  return raw.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
}

describe('greenfield database schema', () => {
  it('creates the complete current schema without migration or data-rewrite statements', () => {
    expect(schema.replace(/^CREATE TRIGGER\b[\s\S]*?^END;/gim, '')).not.toMatch(/^\s*(?:ALTER|DROP|INSERT|UPDATE|DELETE)\b/im);
    const raw = freshDatabase();
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name)).toEqual(expectedTables);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name)).toEqual(expectedIndexes);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name").all().map(row => row.name)).toEqual([
      'estate_asset_storage_quota',
      'estate_campaign_storage_quota',
      'estate_draft_material_cleanup',
      'estate_job_access_guard',
      'estate_job_asset_guard',
      'estate_voice_draft_chunk_cleanup',
      'estate_voice_note_source_deleted',
      'office_drafts_brand_deleted',
      'office_drafts_brand_role_removed',
      'office_drafts_membership_revoked',
      'office_drafts_workspace_deleted',
    ]);
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='estate_properties'").all()).toEqual([]);
    const retiredReferences = expectedTables.flatMap(table => raw.prepare(`PRAGMA foreign_key_list(${table})`).all()
      .filter(row => row.table === 'estate_properties')
      .map(row => ({ table, column: row.from })));
    expect(retiredReferences).toEqual([]);
  });

  it('contains every column introduced by the former migration history and no retired identity columns', () => {
    const raw = freshDatabase();
    expect(columns(raw, 'organisations')).toEqual(['id', 'name', 'daily_model_requests', 'created_at', 'deleted_at']);
    expect(columns(raw, 'memberships')).toEqual(['organisation_id', 'user_id', 'role', 'status']);
    expect(columns(raw, 'sessions')).toEqual(['token_hash', 'user_id', 'organisation_id', 'expires_at', 'created_at']);
    expect(columns(raw, 'invitations')).toContain('redemption_id');
    expect(columns(raw, 'workspace_tickets')).toContain('launch_intent');
    expect(columns(raw, 'workspace_sessions')).toContain('launch_intent');
    expect(columns(raw, 'estate_jobs')).toContain('retry_of');
    expect(columns(raw, 'estate_brand_versions')).toContain('analysis_job_id');
    expect(columns(raw, 'estate_assets')).toEqual(expect.arrayContaining(['delete_requested_at', 'is_generated', 'generated_by_job_id']));
    expect(columns(raw, 'estate_campaigns')).toContain('asset_ids');
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE name IN ('webhook_receipts','workos_id','workos_session_id')").all()).toEqual([]);
  });

  it('preserves historical property records when applying the retired category migration', () => {
    const raw = database().raw;
    raw.exec(`
      CREATE TABLE estate_properties(
        id TEXT PRIMARY KEY,
        organisation_id TEXT NOT NULL,
        marketing_type TEXT NOT NULL,
        address TEXT NOT NULL,
        facts_status TEXT NOT NULL,
        revision INTEGER NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO estate_properties(id,organisation_id,marketing_type,address,facts_status,revision,created_by,created_at,updated_by,updated_at)
      VALUES('existing','agency','letting','1 Main Street','confirmed',4,'agent',1,'agent',2);
    `);
    raw.exec(readFileSync('db/operations/add-estate-property-categories.sql', 'utf8'));
    expect(raw.prepare("SELECT category,is_auction,marketing_type,facts_status,revision FROM estate_properties WHERE id='existing'").get()).toEqual({
      category: null, is_auction: 0, marketing_type: 'letting', facts_status: 'confirmed', revision: 4,
    });
    expect(() => raw.exec("UPDATE estate_properties SET is_auction=1 WHERE id='existing'")).toThrow(/CHECK constraint failed/);
  });

  it('keeps sign-in identities distinct from Google and Microsoft office connectors', () => {
    const raw = freshDatabase();
    raw.exec("INSERT INTO users VALUES('person','person@example.com','Person',1)");
    raw.exec("INSERT INTO login_identities VALUES('google','https://accounts.google.com','subject','person',1)");
    expect(() => raw.exec("INSERT INTO login_identities VALUES('microsoft','https://login.microsoftonline.com','subject','person',1)")).toThrow();
    raw.exec(`INSERT INTO connections VALUES
      ('google-connection','org','person','google','subject','person@example.com','scope','connected',1,1,1),
      ('microsoft-connection','org','person','microsoft','subject','person@example.com','scope','connected',1,1,1)`);
    expect(() => raw.exec("INSERT INTO connections VALUES('auth0-connection','org','person','auth0','subject','person@example.com','scope','connected',1,1,1)")).toThrow();
  });

  it('removes legacy credentials while preserving existing Google identities and approved transfers', () => {
    const legacy = schema.replace("CHECK(provider = 'google')", "CHECK(provider IN ('auth0','google'))");
    const { raw, storage } = database();
    raw.exec(legacy);
    raw.exec("INSERT INTO users VALUES('person','person@example.com','Person',1),('owner','owner@gmail.com','Owner',1)");
    raw.exec("INSERT INTO login_identities VALUES('auth0','https://tenant.auth0.com/','auth0|person','person',1)");
    raw.exec("INSERT INTO login_identities VALUES('google','https://accounts.google.com','google-person','person',2)");
    raw.exec("INSERT INTO google_login_transfers VALUES('owner','owner@gmail.com',100)");
    raw.exec("INSERT INTO oauth_states VALUES('legacy','login:auth0',NULL,'sealed',100),('current','login:google',NULL,'sealed',100)");

    storage.transactionSync(() => raw.exec(finishGoogleLogin));

    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(() => raw.exec("INSERT INTO login_identities VALUES('auth0','issuer','subject','person',3)")).toThrow();
    expect(raw.prepare('SELECT provider,subject FROM login_identities').all()).toEqual([{ provider: 'google', subject: 'google-person' }]);
    expect(raw.prepare('SELECT state_hash FROM oauth_states').all()).toEqual([{ state_hash: 'current' }]);
    expect(raw.prepare('SELECT user_id FROM google_login_transfers').all()).toEqual([{ user_id: 'owner' }]);
  });
});

describe('greenfield database configuration', () => {
  it('blocks deployment when required columns or guards are missing', () => {
    const raw = freshDatabase();
    raw.exec('DROP TRIGGER estate_job_asset_guard; DROP TRIGGER estate_voice_note_source_deleted; ALTER TABLE estate_assets DROP COLUMN delete_requested_at;');
    expect(() => assertDatabaseSchema(schema, raw.prepare(schemaMetadataQuery).all()))
      .toThrow(/missing trigger estate_job_asset_guard.*missing column estate_assets\.delete_requested_at/);
  });

  it('accepts the complete schema with additional database metadata', () => {
    const raw = freshDatabase();
    raw.exec('CREATE TABLE deployment_metadata (id TEXT PRIMARY KEY);');
    expect(() => assertDatabaseSchema(schema, raw.prepare(schemaMetadataQuery).all())).not.toThrow();
  });

  it('rejects an otherwise compatible database while the retired property master remains', () => {
    const raw = freshDatabase();
    const actual = raw.prepare(schemaMetadataQuery).all().concat({
      kind: 'table', table_name: 'estate_properties', name: 'estate_properties',
      declared_type: null, required: null, primary_key: null, default_value: null,
      definition: 'CREATE TABLE estate_properties (id TEXT PRIMARY KEY)',
    });
    expect(() => assertDatabaseSchema(schema, actual))
      .toThrow('retired estate_properties table remains; complete the verified CRM cutover first');
  });

  it('rejects a stale definition of a required database guard', () => {
    const raw = freshDatabase();
    raw.exec('DROP TRIGGER estate_job_asset_guard; CREATE TRIGGER estate_job_asset_guard BEFORE INSERT ON estate_jobs BEGIN SELECT 1; END;');
    expect(() => assertDatabaseSchema(schema, raw.prepare(schemaMetadataQuery).all()))
      .toThrow('different definition for trigger estate_job_asset_guard');
  });

  it('rejects a missing table constraint even when the columns still match', () => {
    const raw = database().raw;
    raw.exec(schema.replace(',\n  UNIQUE(organisation_id,user_id,provider)', ''));
    expect(() => assertDatabaseSchema(schema, raw.prepare(schemaMetadataQuery).all()))
      .toThrow('different definition for table connections');
  });

  it('accepts equivalent table definitions after additive migrations change stored column order and quoting', () => {
    const raw = freshDatabase();
    const actual = raw.prepare(schemaMetadataQuery).all().map(row => {
      if (row.kind !== 'table' || row.name !== 'connections' || typeof row.definition !== 'string') return row;
      return {
        ...row,
        definition: row.definition
          .replace('CREATE TABLE connections', 'CREATE TABLE "connections"')
          .replace('  generation INTEGER NOT NULL DEFAULT 1,\n', '')
          .replace('  updated_at INTEGER NOT NULL,\n', '  updated_at INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 1,\n'),
      };
    });
    expect(() => assertDatabaseSchema(schema, actual)).not.toThrow();
  });

  it('retains table options and token boundaries while comparing definitions', () => {
    const raw = freshDatabase();
    const actual = raw.prepare(schemaMetadataQuery).all().map(row => row.kind === 'table' && row.name === 'connections'
      ? { ...row, definition: `${row.definition} STRICT` }
      : row);
    expect(() => assertDatabaseSchema(schema, actual)).toThrow('different definition for table connections');
  });

  it('uses one schema file and declarative Durable Object exports without migration history', () => {
    const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
    expect(config).not.toHaveProperty('migrations');
    expect(config.d1_databases[0]).not.toHaveProperty('migrations_dir');
    expect(config.exports).toEqual({
      ...Object.fromEntries(['Workspace', 'GrantVault', 'EstateJob', 'EstateContainer'].map(name => [name, { type: 'durable-object', storage: 'sqlite' }])),
      CrmOfficeBridge: { type: 'worker' }, CrmEstateBridge: { type: 'worker' },
    });
    const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts;
    expect(scripts['db:local']).toContain('--file db/schema.sql');
    expect(scripts['db:remote']).toBe('node scripts/bootstrap.mjs --init-database');
    expect(readFileSync('scripts/deploy.mjs', 'utf8')).not.toMatch(/d1['"],['"]migrations|d1\s+migrations/);
    expect(finishGoogleLogin).not.toMatch(/^\s*(?:BEGIN|COMMIT)\b/im);
  });
});
