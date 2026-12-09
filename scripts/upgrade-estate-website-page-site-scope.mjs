import { spawnSync } from 'node:child_process';
import { describeUpgradeTarget, removeConfigOnExit, resolveUpgradeEnvironment } from './d1-upgrade.mjs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { configuration } from './config.mjs';
import { assertDatabaseSchema, schemaMetadataQuery, verifyDatabaseSchema } from './database-schema.mjs';
import { isDirectExecution } from './guard-filesystem.mjs';

const operationPath = resolve('db/operations/upgrade-estate-website-page-site-scope.sql');
const canonicalSchema = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
const legacySchema = canonicalSchema.replace(
  '  UNIQUE(id,organisation_id),\n  UNIQUE(site_id,slug),',
  '  UNIQUE(id,organisation_id),\n  UNIQUE(organisation_id,slug),\n  UNIQUE(site_id,slug),',
);
const websitePauseTriggers = ['estate_website_pages', 'estate_website_page_versions'].flatMap(table =>
  ['insert', 'update', 'delete'].map(operation => {
    const name = `${table}_migration_pause_${operation}`;
    return {
      name,
      table,
      definition: `CREATE TRIGGER ${name} BEFORE ${operation.toUpperCase()} ON ${table}\nBEGIN SELECT RAISE(ABORT,'Estate website page migration in progress'); END`,
    };
  }));
/** @param {string} value */
const sqlLiteral = value => `'${value.replaceAll("'", "''")}'`;
const exactPausePredicate = websitePauseTriggers.map(trigger =>
  `(name=${sqlLiteral(trigger.name)} AND tbl_name=${sqlLiteral(trigger.table)} AND sql=${sqlLiteral(trigger.definition)})`).join(' OR ');
const pauseCandidatePredicate = websitePauseTriggers.map(trigger => `name=${sqlLiteral(trigger.name)}`).join(' OR ');
// D1 denies PRAGMAs against _cf_KV. Materialisation filters internal tables
// before the table-valued PRAGMA is evaluated.
const inspectionSql = `WITH candidate_owners AS MATERIALIZED (
  SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'_cf_KV'
)
SELECT
  (SELECT COUNT(*) FROM estate_website_pages) AS pages,
  (SELECT COUNT(*) FROM estate_website_page_versions) AS versions,
  (SELECT COUNT(*) FROM sqlite_schema WHERE type='table' AND name='estate_website_pages_site_scope_migration') AS helper_tables,
  (SELECT COUNT(*) FROM sqlite_schema WHERE type='table' AND name='estate_website_media') AS media_tables,
  (SELECT COUNT(*) FROM sqlite_schema WHERE type='index' AND name='estate_website_pages_site') AS page_indexes,
  (SELECT COUNT(*) FROM sqlite_schema WHERE type='index' AND name='estate_website_page_versions_page') AS version_indexes,
  (SELECT COUNT(*) FROM sqlite_schema WHERE type='trigger' AND name='estate_website_page_publish_guard') AS publish_guards,
  (SELECT COUNT(*) FROM sqlite_schema WHERE type='trigger' AND name='estate_website_version_media_guard') AS media_guards,
  (SELECT COUNT(*) FROM sqlite_schema WHERE type='trigger' AND (${exactPausePredicate})) AS pause_guards,
  (SELECT COUNT(*) FROM sqlite_schema WHERE type='trigger' AND (${pauseCandidatePredicate})) AS pause_candidates,
  (SELECT COUNT(*) FROM candidate_owners owner, pragma_foreign_key_list(owner.name) foreign_key
    WHERE (
      (foreign_key."table"='estate_website_pages' AND owner.name<>'estate_website_page_versions')
      OR foreign_key."table"='estate_website_page_versions'
    )) AS unexpected_inbound_foreign_keys,
  (SELECT sql FROM sqlite_schema WHERE type='table' AND name='estate_website_pages') AS page_definition`;
const verificationSql = `${inspectionSql}; PRAGMA foreign_key_check; PRAGMA quick_check`;

/** @param {unknown} value */
function record(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('D1 returned an invalid website page schema result.');
  return /** @type {Record<string, unknown>} */ (value);
}

/** @param {Record<string, unknown>} row @param {string} name */
function integer(row, name) {
  const value = row[name];
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error(`D1 returned an invalid ${name} value.`);
  return Number(value);
}

/** @param {unknown} value */
function normaliseDefinition(value) {
  return typeof value === 'string'
    ? value.toLowerCase().replaceAll(/\s+/gu, ' ').replaceAll(/\s*([(),])\s*/gu, '$1')
    : '';
}

/** @param {Record<string, unknown>} row */
export function inspectWebsitePageSiteScope(row) {
  const definition = normaliseDefinition(row.page_definition);
  const siteScoped = definition.includes('unique(site_id,slug)');
  const organisationScoped = definition.includes('unique(organisation_id,slug)');
  if (!siteScoped || definition === '') {
    throw new Error('The website page table does not have a recognised slug constraint state.');
  }
  if (integer(row, 'helper_tables') !== 0) throw new Error('The website page migration helper already exists.');
  if (integer(row, 'media_tables') !== 1 || integer(row, 'page_indexes') !== 1
    || integer(row, 'version_indexes') !== 1 || integer(row, 'publish_guards') !== 1
    || integer(row, 'media_guards') !== 1) {
    throw new Error('The website page schema is incomplete; expected media, indexes and guards are not present exactly once.');
  }
  if (integer(row, 'unexpected_inbound_foreign_keys') !== 0) {
    throw new Error('Unexpected inbound foreign keys reference the website page tables.');
  }
  const pauseGuards = integer(row, 'pause_guards');
  const pauseCandidates = integer(row, 'pause_candidates');
  if (pauseCandidates !== pauseGuards || (pauseGuards !== 0 && pauseGuards !== websitePauseTriggers.length)) {
    throw new Error(`The database website write pause is incomplete or altered: expected 0 or ${websitePauseTriggers.length} exact guards, found ${pauseGuards}.`);
  }
  return {
    state: organisationScoped ? /** @type {const} */ ('needed') : /** @type {const} */ ('current'),
    pages: integer(row, 'pages'),
    versions: integer(row, 'versions'),
    pauseGuards,
  };
}

/** @param {Record<string, unknown>} row */
export function assertWebsitePageSiteScopeReady(row) {
  const inspected = inspectWebsitePageSiteScope(row);
  if (inspected.state === 'needed' && inspected.pauseGuards !== websitePauseTriggers.length) {
    throw new Error(`The database website write pause is incomplete: expected ${websitePauseTriggers.length} exact guards, found ${inspected.pauseGuards}.`);
  }
  return inspected;
}

/** @param {unknown} metadata */
export function assertWebsitePageSiteScopeSchemaState(metadata) {
  if (!Array.isArray(metadata)) throw new Error('Website page schema metadata is invalid.');
  const page = metadata.find(row => row && typeof row === 'object' && row.kind === 'table' && row.name === 'estate_website_pages');
  const definition = normaliseDefinition(page?.definition);
  const siteScoped = definition.includes('unique(site_id,slug)');
  const organisationScoped = definition.includes('unique(organisation_id,slug)');
  if (!siteScoped || definition === '') throw new Error('The website page table does not have a recognised slug constraint state.');
  const state = organisationScoped ? /** @type {const} */ ('needed') : /** @type {const} */ ('current');
  assertDatabaseSchema(state === 'needed' ? legacySchema : canonicalSchema, metadata);
  return state;
}

/** @param {unknown[]} results @param {{ pages: number, versions: number }} before */
export function assertWebsitePageSiteScopeVerified(results, before) {
  const first = record(results[0]);
  if (first.success !== true) throw new Error('Post-upgrade website page inspection failed.');
  const row = record(Array.isArray(first.results) ? first.results[0] : undefined);
  const after = inspectWebsitePageSiteScope(row);
  if (after.state !== 'current') throw new Error('The legacy organisation-scoped website page constraint remains.');
  if (after.pauseGuards !== websitePauseTriggers.length) {
    throw new Error(`The database website write pause did not survive the table rebuild: expected ${websitePauseTriggers.length} exact guards, found ${after.pauseGuards}.`);
  }
  for (const name of ['pages', 'versions']) {
    if (after[name] !== before[name]) throw new Error(`Website page ${name} count changed from ${before[name]} to ${after[name]}.`);
  }
  const foreignKeys = record(results[1]);
  if (foreignKeys.success !== true || !Array.isArray(foreignKeys.results) || foreignKeys.results.length) {
    throw new Error('Foreign-key verification failed after the website page upgrade.');
  }
  const integrityResult = record(results[2]);
  const integrityRows = integrityResult.results;
  const integrity = record(Array.isArray(integrityRows) ? integrityRows[0] : undefined).quick_check;
  if (integrityResult.success !== true || integrity !== 'ok') {
    throw new Error(`D1 quick integrity verification failed: ${String(integrity)}`);
  }
  return after;
}

/** @param {string[]} args @param {{ parseJson?: boolean }} [options] */
function wrangler(args, options = {}) {
  const node = resolve('node_modules/node/bin/node');
  const result = spawnSync(node, ['node_modules/wrangler/bin/wrangler.js', ...args], {
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', CI: 'true', PATH: `${resolve('node_modules/node/bin')}:${process.env.PATH}` },
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || 'Wrangler command failed').trim());
  if (options.parseJson === false) return result.stdout;
  try { return JSON.parse(result.stdout); }
  catch { throw new Error('Wrangler returned an unreadable JSON response.'); }
}

/** @param {unknown} results @param {string} label */
function firstRow(results, label) {
  if (!Array.isArray(results) || results[0]?.success !== true || !Array.isArray(results[0].results)) {
    throw new Error(`${label} returned an unexpected D1 response.`);
  }
  return record(results[0].results[0]);
}

export async function websitePageSiteScopeUpgrade(argv = process.argv.slice(2)) {
  const environment = resolveUpgradeEnvironment(argv);
  const apply = argv.includes('--apply');
  const { settings, path } = await configuration(environment);
  describeUpgradeTarget(environment, settings);
  removeConfigOnExit(path);
  const common = ['--remote', '--config', path];
  const execute = sql => wrangler(['d1', 'execute', settings.databaseName, ...common, '--json', '--command', sql]);
  const metadataResult = execute(schemaMetadataQuery);
  if (!Array.isArray(metadataResult) || metadataResult[0]?.success !== true || !Array.isArray(metadataResult[0].results)) {
    throw new Error('Website page schema metadata inspection returned an unexpected D1 response.');
  }
  const schemaState = assertWebsitePageSiteScopeSchemaState(metadataResult[0].results);
  const before = assertWebsitePageSiteScopeReady(firstRow(execute(inspectionSql), 'Website page schema inspection'));
  if (before.state !== schemaState) throw new Error('Website page schema inspections disagree.');
  if (before.state === 'current') {
    await verifyDatabaseSchema(path);
    process.stdout.write('Website page slug uniqueness is already site-scoped. No changes were made.\n');
    return;
  }
  if (!apply) {
    process.stdout.write(`Website page site-scope upgrade is ready for ${environment}: ${before.pages} pages and ${before.versions} versions. No changes were made. Re-run with --apply.\n`);
    return;
  }
  if (!argv.includes('--maintenance-gate-confirmed')) {
    throw new Error('Pass --maintenance-gate-confirmed only after website editorial writes are paused and active requests have drained.');
  }

  const travel = wrangler(['d1', 'time-travel', 'info', settings.databaseName, '--config', path, '--json']);
  const bookmark = record(travel).bookmark;
  if (typeof bookmark !== 'string' || !bookmark) throw new Error('Could not obtain a D1 Time Travel bookmark; no migration was attempted.');
  process.stdout.write(`Recovery bookmark: ${bookmark}\n`);
  try {
    wrangler(['d1', 'execute', settings.databaseName, ...common, '--yes', '--file', operationPath], { parseJson: false });
    assertWebsitePageSiteScopeVerified(/** @type {unknown[]} */ (execute(verificationSql)), before);
    await verifyDatabaseSchema(path);
  } catch (error) {
    throw new Error(`Website page site-scope upgrade did not verify. Recovery bookmark: ${bookmark}. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  process.stdout.write(`Website page site-scope upgrade verified. Recovery bookmark: ${bookmark}.\n`);
}

if (isDirectExecution(import.meta.url)) {
  try { await websitePageSiteScopeUpgrade(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
