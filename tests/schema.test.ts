import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { assertDatabaseIsEmpty, assertDatabaseSchema, schemaMetadataQuery } from '../scripts/database-schema.mjs';
import { database } from './helpers.js';

const schema = readFileSync('db/schema.sql', 'utf8');
const websitePagesOperation = readFileSync('db/operations/add-estate-website-pages.sql', 'utf8');
const websiteMediaOperation = readFileSync('db/operations/add-estate-website-media.sql', 'utf8');
const websitePagePause = readFileSync('db/operations/pause-estate-website-page-writes.sql', 'utf8');
const estateQueryIndexesOperation = readFileSync('db/operations/add-estate-query-indexes.sql', 'utf8');
const modelUsageOperation = readFileSync('db/operations/add-model-usage-user-daily.sql', 'utf8');
const expectedTables = [
  'audit_events',
  'connections',
  'dsh_brochure_files',
  'dsh_brochure_reservations',
  'dsh_brochure_source_assets',
  'dsh_brochure_styles',
  'eircode_address_cache',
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
  'estate_website_media',
  'estate_website_page_versions',
  'estate_website_pages',
  'invitations',
  'login_identities',
  'memberships',
  'model_usage',
  'model_usage_user_daily',
  'oauth_states',
  'office_drafts',
  'organisation_logos',
  'organisations',
  'sessions',
  'user_preferences',
  'users',
  'workspace_sessions',
  'workspaces',
];
const expectedIndexes = [
  'audit_organisation',
  'dsh_brochure_files_job',
  'dsh_brochure_reservations_due',
  'dsh_brochure_reservations_job',
  'dsh_brochure_source_job',
  'estate_assets_brand',
  'estate_assets_generated_job',
  'estate_assets_property',
  'estate_assets_provenance',
  'estate_brand_analysis_job_owner',
  'estate_campaign_approvals_campaign',
  'estate_campaign_files_campaign_lookup',
  'estate_draft_material_expiry',
  'estate_draft_material_owner',
  'estate_history_property',
  'estate_job_one_retry',
  'estate_jobs_extraction_revision',
  'estate_jobs_status',
  'estate_jobs_target_updated',
  'estate_one_active_brand',
  'estate_operation_receipts_expiry',
  'estate_property_messages_property_history',
  'estate_voice_drafts_owner',
  'estate_voice_notes_property',
  'estate_voice_quota_day',
  'estate_website_media_organisation_state',
  'estate_website_media_recovery',
  'estate_website_page_versions_page',
  'estate_website_pages_site',
  'invitations_expiry',
  'invitations_organisation',
  'login_identity_user',
  'model_usage_user_daily_org_day',
  'office_drafts_expiry',
  'one_active_workspace',
  'sessions_expiry',
  'sessions_ios_access',
  'sessions_ios_device',
  'sessions_ios_previous_refresh',
  'sessions_ios_refresh',
  'workspace_sessions_expiry',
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
  it('permits initialisation only when no application database objects exist', () => {
    const reserved = database();
    expect(() => assertDatabaseIsEmpty(reserved.raw.prepare(schemaMetadataQuery).all())).not.toThrow();

    reserved.raw.exec('CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB)');
    expect(() => assertDatabaseIsEmpty(reserved.raw.prepare(schemaMetadataQuery).all())).not.toThrow();

    const futurePlatformObject = database();
    futurePlatformObject.raw.exec('CREATE TABLE _cf_application_data (id TEXT PRIMARY KEY)');
    expect(() => assertDatabaseIsEmpty(futurePlatformObject.raw.prepare(schemaMetadataQuery).all()))
      .toThrow('Existing objects: table _cf_application_data');

    const disguisedApplicationObject = database();
    disguisedApplicationObject.raw.exec('CREATE TABLE application_data (id TEXT); CREATE INDEX _cf_application_index ON application_data(id)');
    expect(() => assertDatabaseIsEmpty(disguisedApplicationObject.raw.prepare(schemaMetadataQuery).all()))
      .toThrow('index _cf_application_index');
  });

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
      'estate_website_page_publish_guard',
      'estate_website_version_media_guard',
      'office_drafts_brand_deleted',
      'office_drafts_brand_role_removed',
      'office_drafts_membership_revoked',
      'office_drafts_workspace_deleted',
    ]);
    expect(raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='estate_properties'").all()).toEqual([]);
    expect(columns(raw, 'estate_settings')).toContain('email_addresses_json');
    const retiredReferences = expectedTables.flatMap(table => raw.prepare(`PRAGMA foreign_key_list(${table})`).all()
      .filter(row => row.table === 'estate_properties')
      .map(row => ({ table, column: row.from })));
    expect(retiredReferences).toEqual([]);
  });

  it('contains the complete current columns and no retired identity columns', () => {
    const raw = freshDatabase();
    expect(columns(raw, 'organisations')).toEqual(['id', 'name', 'daily_model_requests', 'created_at', 'deleted_at']);
    expect(columns(raw, 'memberships')).toEqual(['organisation_id', 'user_id', 'role', 'status', 'access_generation']);
    expect(columns(raw, 'sessions')).toEqual(['token_hash', 'user_id', 'organisation_id', 'expires_at', 'created_at',
      'token_kind', 'device_id', 'access_hash', 'access_expires_at', 'refresh_hash', 'absolute_expires_at',
      'previous_refresh_hash', 'refresh_request_id', 'refresh_recovery_until', 'refresh_recovery_payload', 'last_used_at']);
    expect(columns(raw, 'user_preferences')).toEqual(['user_id', 'appearance', 'updated_at', 'native_ai_consent_version', 'native_ai_consented_at']);
    expect(columns(raw, 'invitations')).toContain('redemption_id');
    expect(columns(raw, 'workspace_sessions')).toEqual(['token_hash', 'workspace_id', 'session_hash', 'expires_at', 'launch_intent', 'kind']);
    expect(columns(raw, 'estate_jobs')).toContain('retry_of');
    expect(columns(raw, 'estate_brand_versions')).toContain('analysis_job_id');
    expect(columns(raw, 'estate_assets')).toEqual(expect.arrayContaining(['delete_requested_at', 'is_generated', 'generated_by_job_id']));
    expect(columns(raw, 'estate_campaigns')).toContain('asset_ids');
    expect(columns(raw, 'eircode_address_cache')).toEqual([
      'eircode', 'address', 'county', 'latitude', 'longitude', 'source', 'source_url', 'source_version',
      'source_record_reference', 'source_published_at', 'details_json', 'created_at', 'verified_at', 'revision',
      'history_json',
    ]);
    expect(columns(raw, 'estate_website_media')).toEqual([
      'id', 'organisation_id', 'kind', 'storage_key', 'digest', 'content_type', 'bytes', 'width', 'height', 'state',
      'upload_operation_id', 'upload_fingerprint', 'reservation_expires_at', 'created_by', 'created_at', 'verified_at',
      'last_error_code', 'lease_token', 'lease_expires_at', 'delete_requested_at', 'deleted_at',
    ]);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE name IN ('webhook_receipts','workos_id','workos_session_id')").all()).toEqual([]);
  });

  it('keeps sign-in identities distinct from Google and Microsoft office connectors', () => {
    const raw = freshDatabase();
    raw.exec("INSERT INTO users VALUES('person','person@example.com','Person',1)");
    raw.exec(`INSERT INTO login_identities(provider,issuer,subject,user_id,created_at)
      VALUES('google','https://accounts.google.com','subject','person',1)`);
    raw.exec(`INSERT INTO login_identities(provider,issuer,subject,user_id,created_at,provider_credential_encrypted)
      VALUES('apple','https://appleid.apple.com','apple-subject','person',1,'sealed-credential')`);
    expect(() => raw.exec(`INSERT INTO login_identities(provider,issuer,subject,user_id,created_at)
      VALUES('microsoft','https://login.microsoftonline.com','subject','person',1)`)).toThrow();
    raw.exec(`INSERT INTO connections VALUES
      ('google-connection','org','person','google','subject','person@example.com','scope','connected',1,1,1),
      ('microsoft-connection','org','person','microsoft','subject','person@example.com','scope','connected',1,1,1)`);
    expect(() => raw.exec("INSERT INTO connections VALUES('auth0-connection','org','person','auth0','subject','person@example.com','scope','connected',1,1,1)")).toThrow();
  });

});

describe('greenfield database configuration', () => {
  it('adds the estate campaign and property history query indexes idempotently', () => {
    const raw = freshDatabase();
    raw.exec('DROP INDEX estate_campaign_files_campaign_lookup; DROP INDEX estate_property_messages_property_history;');
    raw.exec(estateQueryIndexesOperation);
    raw.exec(estateQueryIndexesOperation);

    const indexes = raw.prepare(`
      SELECT name FROM sqlite_schema
      WHERE type='index' AND name IN (
        'estate_campaign_files_campaign_lookup',
        'estate_property_messages_property_history'
      )
      ORDER BY name
    `).all().map(row => row.name);
    expect(indexes).toEqual([
      'estate_campaign_files_campaign_lookup',
      'estate_property_messages_property_history',
    ]);
  });

  it('blocks deployment when required columns or guards are missing', () => {
    const raw = freshDatabase();
    raw.exec('DROP TRIGGER estate_job_asset_guard; DROP TRIGGER estate_voice_note_source_deleted; ALTER TABLE estate_assets DROP COLUMN delete_requested_at;');
    expect(() => assertDatabaseSchema(schema, raw.prepare(schemaMetadataQuery).all()))
      .toThrow(/missing trigger estate_job_asset_guard.*missing column estate_assets\.delete_requested_at/);
  });

  it('accepts the complete schema with Cloudflare-managed database metadata', () => {
    const raw = freshDatabase();
    const actual = raw.prepare(schemaMetadataQuery).all().concat({
      kind: 'table', table_name: '_cf_internal', name: '_cf_internal',
      declared_type: null, required: null, primary_key: null, default_value: null,
      definition: 'CREATE TABLE _cf_internal (key TEXT PRIMARY KEY)',
    });
    expect(() => assertDatabaseSchema(schema, actual)).not.toThrow();
  });

  it.each([
    {
      kind: 'column', table_name: 'organisations', name: 'legacy_flag',
      declared_type: 'INTEGER', required: 0, primary_key: 0, default_value: null, definition: null,
    },
    {
      kind: 'index', table_name: 'organisations', name: 'legacy_organisation_index',
      declared_type: null, required: null, primary_key: null, default_value: null,
      definition: 'CREATE INDEX legacy_organisation_index ON organisations(name)',
    },
    {
      kind: 'trigger', table_name: 'organisations', name: 'legacy_organisation_trigger',
      declared_type: null, required: null, primary_key: null, default_value: null,
      definition: 'CREATE TRIGGER legacy_organisation_trigger AFTER INSERT ON organisations BEGIN SELECT 1; END',
    },
    {
      kind: 'trigger', table_name: 'organisations', name: '_cf_disguised_application_trigger',
      declared_type: null, required: null, primary_key: null, default_value: null,
      definition: 'CREATE TRIGGER _cf_disguised_application_trigger AFTER INSERT ON organisations BEGIN SELECT 1; END',
    },
  ])('rejects unexpected $kind metadata before deployment', unexpected => {
    const raw = freshDatabase();
    const actual = raw.prepare(schemaMetadataQuery).all().concat(unexpected);
    expect(() => assertDatabaseSchema(schema, actual)).toThrow(`unexpected ${unexpected.kind}`);
  });

  it('preserves the separate owner of CRM directory and migration metadata in the shared D1 database', () => {
    const raw = freshDatabase();
    const rows = [
      { kind: 'table', table_name: 'crm_agencies', name: 'crm_agencies', definition: 'CREATE TABLE crm_agencies (agency_id TEXT PRIMARY KEY)' },
      { kind: 'column', table_name: 'crm_agencies', name: 'agency_id', definition: null, declared_type: 'TEXT', primary_key: 1, required: 0 },
      { kind: 'table', table_name: 'd1_migrations', name: 'd1_migrations', definition: 'CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY)' },
      { kind: 'index', table_name: 'crm_agencies', name: 'crm_directory_index', definition: 'CREATE INDEX crm_directory_index ON crm_agencies(agency_id)' },
      { kind: 'trigger', table_name: 'crm_agencies', name: 'crm_directory_guard', definition: 'CREATE TRIGGER crm_directory_guard BEFORE INSERT ON crm_agencies BEGIN SELECT 1; END' },
      { kind: 'view', table_name: 'crm_directory_view', name: 'crm_directory_view', definition: 'CREATE VIEW crm_directory_view AS SELECT agency_id FROM crm_agencies' },
    ].map(row => ({ declared_type: null, required: null, primary_key: null, default_value: null, ...row }));
    expect(() => assertDatabaseSchema(schema, raw.prepare(schemaMetadataQuery).all().concat(rows))).not.toThrow();
  });

  it.each(['estate_properties', 'workspace_tickets'])('rejects an otherwise compatible database while retired table %s remains', retiredTable => {
    const raw = freshDatabase();
    const actual = raw.prepare(schemaMetadataQuery).all().concat({
      kind: 'table', table_name: retiredTable, name: retiredTable,
      declared_type: null, required: null, primary_key: null, default_value: null,
      definition: `CREATE TABLE ${retiredTable} (id TEXT PRIMARY KEY)`,
    });
    expect(() => assertDatabaseSchema(schema, actual))
      .toThrow(`retired ${retiredTable} table remains; delete the incompatible database state before deployment`);
  });

  it('rejects a stale definition of a required database guard', () => {
    const raw = freshDatabase();
    raw.exec('DROP TRIGGER estate_job_asset_guard; CREATE TRIGGER estate_job_asset_guard BEFORE INSERT ON estate_jobs BEGIN SELECT 1; END;');
    expect(() => assertDatabaseSchema(schema, raw.prepare(schemaMetadataQuery).all()))
      .toThrow('different definition for trigger estate_job_asset_guard');
  });

  it('accepts only the exact temporary website page migration guards', () => {
    const raw = freshDatabase();
    raw.exec(websitePagePause);
    expect(() => assertDatabaseSchema(schema, raw.prepare(schemaMetadataQuery).all())).not.toThrow();
    raw.exec(`DROP TRIGGER estate_website_pages_migration_pause_update;
      CREATE TRIGGER estate_website_pages_migration_pause_update BEFORE UPDATE ON estate_website_pages
      BEGIN SELECT RAISE(ABORT,'Altered pause'); END;`);
    expect(() => assertDatabaseSchema(schema, raw.prepare(schemaMetadataQuery).all()))
      .toThrow('unexpected trigger estate_website_pages_migration_pause_update');
  });

  it('rejects a missing table constraint even when the columns still match', () => {
    const raw = database().raw;
    raw.exec(schema.replace(',\n  UNIQUE(organisation_id,user_id,provider)', ''));
    expect(() => assertDatabaseSchema(schema, raw.prepare(schemaMetadataQuery).all()))
      .toThrow('different definition for table connections');
  });

  it('rejects the obsolete global campaign version constraint before deployment', () => {
    const raw = database().raw;
    raw.exec(schema.replace(
      'UNIQUE (organisation_id, property_id, version)',
      'UNIQUE (property_id, version)',
    ));
    expect(() => assertDatabaseSchema(schema, raw.prepare(schemaMetadataQuery).all()))
      .toThrow('different definition for table estate_campaigns');
  });

  it('accepts semantically equivalent current table definitions with different column order and quoting', () => {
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

  it('names columns in D1 inserts so compatible column reordering cannot remap values', () => {
    const positionalInsert = new RegExp(
      `INSERT(?:\\s+OR\\s+[A-Z]+)?\\s+INTO\\s+(?:${expectedTables.join('|')})\\s+VALUES`,
      'iu',
    );
    const offenders = readdirSync('apps/gateway/src')
      .filter(file => file.endsWith('.ts'))
      .filter(file => positionalInsert.test(readFileSync(`apps/gateway/src/${file}`, 'utf8')));
    expect(offenders).toEqual([]);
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
    expect(scripts['db:init']).toBe('node scripts/bootstrap.mjs --init-database');
    expect(scripts).not.toHaveProperty('db:remote');
    expect(scripts['db:verify']).toBe('node scripts/verify-database.mjs');
    expect(readFileSync('scripts/deploy.mjs', 'utf8')).not.toMatch(/d1['"],['"]migrations|d1\s+migrations/);
  });
});

describe('website pages operation', () => {
  it('adds only the two approved tables and enforces page organisation ownership', () => {
    const raw = database().raw;
    raw.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE organisations(id TEXT PRIMARY KEY);
      CREATE TABLE users(id TEXT PRIMARY KEY);
      INSERT INTO organisations VALUES('org-a'),('org-b');
      INSERT INTO users VALUES('alice'),('bob');`);
    raw.exec(websitePagesOperation);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'estate_website_%' ORDER BY name").all())
      .toEqual([{ name: 'estate_website_page_versions' }, { name: 'estate_website_pages' }]);
    raw.exec(`INSERT INTO estate_website_pages(
      id,organisation_id,site_id,page_type,slug,created_by,created_at,updated_by,updated_at
    ) VALUES('page-a','org-a','site-a','about','about','alice',1,'alice',1)`);
    expect(() => raw.exec(`INSERT INTO estate_website_page_versions(
      id,organisation_id,page_id,version,content_json,created_by,created_at
    ) VALUES('version-b','org-b','page-a',1,'{}','bob',1)`)).toThrow();
  });
});

describe('website media operation', () => {
  it('adds only the approved media table and enforces ready organisation-scoped references', () => {
    const raw = database().raw;
    raw.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE organisations(id TEXT PRIMARY KEY);
      CREATE TABLE users(id TEXT PRIMARY KEY);
      CREATE TABLE estate_website_page_versions(
        id TEXT PRIMARY KEY, organisation_id TEXT NOT NULL, content_json TEXT NOT NULL
      );
      INSERT INTO organisations VALUES('org-a'),('org-b');
      INSERT INTO users VALUES('alice'),('bob');`);
    raw.exec(websiteMediaOperation);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='estate_website_media'").all())
      .toEqual([{ name: 'estate_website_media' }]);
    raw.exec(`INSERT INTO estate_website_media(
      id,organisation_id,kind,storage_key,digest,content_type,bytes,width,height,state,
      upload_operation_id,upload_fingerprint,reservation_expires_at,created_by,created_at,verified_at
    ) VALUES('00000000-0000-4000-8000-000000000001','org-a','news_hero','website-news/v1/key',
      '${'a'.repeat(64)}','image/png',100,1,1,'ready','operation','fingerprint',2,'alice',1,1)`);
    expect(() => raw.exec(`INSERT INTO estate_website_page_versions VALUES(
      'version-b','org-b','{"heroImage":{"mediaId":"00000000-0000-4000-8000-000000000001","alt":"Home"}}'
    )`)).toThrow('Website media is unavailable');
    raw.exec(`INSERT INTO estate_website_page_versions VALUES(
      'version-a','org-a','{"heroImage":{"mediaId":"00000000-0000-4000-8000-000000000001","alt":"Home"}}'
    )`);
  });
});

describe('model usage operation', () => {
  it('adds the approved per-user usage table idempotently and matches the canonical schema', () => {
    const raw = freshDatabase();
    raw.exec('PRAGMA foreign_keys=ON; DROP TABLE model_usage_user_daily;');
    raw.exec(modelUsageOperation);
    raw.exec(modelUsageOperation);
    expect(() => assertDatabaseSchema(schema, raw.prepare(schemaMetadataQuery).all())).not.toThrow();
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='model_usage_user_daily_org_day'").all())
      .toEqual([{ name: 'model_usage_user_daily_org_day' }]);
    raw.exec("INSERT INTO organisations(id,name,daily_model_requests,created_at) VALUES('org-a','Org A',100,1)");
    raw.exec("INSERT INTO model_usage_user_daily VALUES('org-a','alice','2026-12-08',1,10,20,3,4,5)");
    expect(raw.prepare("SELECT requests,input_tokens,reasoning_tokens FROM model_usage_user_daily").get())
      .toEqual({ requests: 1, input_tokens: 10, reasoning_tokens: 5 });
    expect(() => raw.exec("INSERT INTO model_usage_user_daily VALUES('org-a','alice','2026-12-08',-1,0,0,0,0,0)")).toThrow();
  });
});

describe('workspace tickets merge operation', () => {
  const mergeOperation = readFileSync('db/operations/merge-workspace-tickets-into-sessions.sql', 'utf8');

  it('retires workspace_tickets into kind-discriminated workspace_sessions rows', () => {
    const raw = database().raw;
    raw.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE organisations(id TEXT PRIMARY KEY);
      CREATE TABLE users(id TEXT PRIMARY KEY);
      CREATE TABLE sessions(token_hash TEXT PRIMARY KEY);
      CREATE TABLE workspaces(id TEXT PRIMARY KEY, organisation_id TEXT, user_id TEXT, created_at INTEGER, deleted_at INTEGER);
      CREATE TABLE workspace_tickets (
        token_hash TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        launch_intent TEXT
      );
      CREATE INDEX workspace_tickets_expiry ON workspace_tickets(expires_at);
      CREATE TABLE workspace_sessions (
        token_hash TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        launch_intent TEXT
      );
      CREATE INDEX workspace_sessions_expiry ON workspace_sessions(expires_at);
      INSERT INTO organisations VALUES('org-a');
      INSERT INTO users VALUES('alice');
      INSERT INTO sessions VALUES('account-session');
      INSERT INTO workspaces VALUES('ws-a','org-a','alice',1,NULL);
      INSERT INTO workspace_sessions VALUES('session-grant','ws-a','account-session',9000,'{"intent":"account"}');
      INSERT INTO workspace_tickets VALUES('ticket-grant','ws-a','account-session',100,'{"intent":"new"}');`);
    raw.exec(`BEGIN IMMEDIATE;\n${mergeOperation}\nCOMMIT;`);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_tickets'").all()).toEqual([]);
    expect(raw.prepare('SELECT token_hash,kind,launch_intent FROM workspace_sessions ORDER BY token_hash').all()).toEqual([
      { token_hash: 'session-grant', kind: 'session', launch_intent: '{"intent":"account"}' },
      { token_hash: 'ticket-grant', kind: 'ticket', launch_intent: '{"intent":"new"}' },
    ]);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='workspace_sessions_expiry'").all()).toHaveLength(1);
    expect(() => raw.exec("INSERT INTO workspace_sessions(token_hash,kind,workspace_id,session_hash,expires_at) VALUES('bad','other','ws-a','account-session',1)")).toThrow();
  });

  it('rolls back without dropping a ticket when its token collides with an existing session', () => {
    const raw = database().raw;
    raw.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE sessions(token_hash TEXT PRIMARY KEY);
      CREATE TABLE workspaces(id TEXT PRIMARY KEY);
      CREATE TABLE workspace_tickets (
        token_hash TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        launch_intent TEXT
      );
      CREATE TABLE workspace_sessions (
        token_hash TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        launch_intent TEXT
      );
      INSERT INTO sessions VALUES('account-session');
      INSERT INTO workspaces VALUES('ws-a');
      INSERT INTO workspace_sessions VALUES('collision','ws-a','account-session',9000,NULL);
      INSERT INTO workspace_tickets VALUES('collision','ws-a','account-session',100,'ticket-intent');`);

    expect(() => raw.exec(`BEGIN IMMEDIATE;\n${mergeOperation}\nCOMMIT;`)).toThrow(/UNIQUE constraint failed/u);
    raw.exec('ROLLBACK;');

    expect(columns(raw, 'workspace_sessions')).toEqual(['token_hash', 'workspace_id', 'session_hash', 'expires_at', 'launch_intent']);
    expect(raw.prepare('SELECT token_hash,launch_intent FROM workspace_tickets').all())
      .toEqual([{ token_hash: 'collision', launch_intent: 'ticket-intent' }]);
  });
});
