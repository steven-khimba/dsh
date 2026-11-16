import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { configuration, command } from './config.mjs';
import { assertDatabaseSchema, schemaMetadataQuery, verifyDatabaseSchema } from './database-schema.mjs';
import { isDirectExecution } from './guard-filesystem.mjs';

const operationPath = resolve('db/operations/upgrade-dsh-brochure-table-names.sql');
const canonicalSchema = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
const legacySchema = canonicalSchema
  .replaceAll('dsh_brochure_', 'crm_brochure_')
  .replace(/^CREATE INDEX IF NOT EXISTS estate_jobs_extraction_revision[^\n]*\n/mu, '');

const oldTables = [
  'crm_brochure_files', 'crm_brochure_reservations', 'crm_brochure_source_assets', 'crm_brochure_styles',
];
const oldIndexes = [
  'crm_brochure_files_job', 'crm_brochure_reservations_due',
  'crm_brochure_reservations_job', 'crm_brochure_source_job',
];
const newTables = oldTables.map(name => name.replace('crm_', 'dsh_'));
const newIndexes = oldIndexes.map(name => name.replace('crm_', 'dsh_'));
const extractionIndex = 'estate_jobs_extraction_revision';
const relevantNames = new Set([...oldTables, ...oldIndexes, ...newTables, ...newIndexes, extractionIndex]);

const oldCountSql = `SELECT
  (SELECT COUNT(*) FROM crm_brochure_reservations) AS reservations,
  (SELECT COUNT(*) FROM crm_brochure_reservations WHERE status IN ('queued','running','retry')) AS active_reservations,
  (SELECT COUNT(*) FROM crm_brochure_source_assets) AS source_assets,
  (SELECT COUNT(*) FROM crm_brochure_files) AS files,
  (SELECT COUNT(*) FROM crm_brochure_styles) AS styles`;
const newCountSql = `SELECT
  (SELECT COUNT(*) FROM dsh_brochure_reservations) AS reservations,
  (SELECT COUNT(*) FROM dsh_brochure_source_assets) AS source_assets,
  (SELECT COUNT(*) FROM dsh_brochure_files) AS files,
  (SELECT COUNT(*) FROM dsh_brochure_styles) AS styles`;
const consistencySql = 'PRAGMA foreign_key_check; PRAGMA quick_check';

function parseResults(output, label) {
  let parsed;
  try { parsed = JSON.parse(String(output)); }
  catch { throw new Error(`${label} returned unreadable JSON.`); }
  if (!Array.isArray(parsed) || parsed.some(result => !result || result.success !== true || !Array.isArray(result.results))) {
    throw new Error(`${label} returned an unexpected D1 response.`);
  }
  return parsed;
}

function parseObject(output, label) {
  let parsed;
  try { parsed = JSON.parse(String(output)); }
  catch { throw new Error(`${label} returned unreadable JSON.`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} returned an unexpected D1 response.`);
  }
  return parsed;
}

function oneRow(results, label) {
  const row = results[0]?.results?.[0];
  if (!row || typeof row !== 'object') throw new Error(`${label} returned an unexpected D1 response.`);
  return row;
}

function count(row, name) {
  const value = row[name];
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`D1 returned an invalid ${name} count.`);
  return value;
}

function expectedNames(state) {
  return state === 'needed'
    ? new Set([...oldTables, ...oldIndexes])
    : new Set([...newTables, ...newIndexes, extractionIndex]);
}

export function assertBrochureSchemaUpgradeState(metadata) {
  if (!Array.isArray(metadata)) throw new Error('Brochure schema inspection returned invalid metadata.');
  const actual = new Set(metadata
    .filter(row => row && typeof row === 'object' && relevantNames.has(row.name)
      && (row.kind === 'table' || row.kind === 'index'))
    .map(row => row.name));
  const oldComplete = [...expectedNames('needed')].every(name => actual.has(name));
  const newComplete = [...expectedNames('current')].every(name => actual.has(name));
  const state = oldComplete && actual.size === expectedNames('needed').size ? 'needed'
    : newComplete && actual.size === expectedNames('current').size ? 'current' : null;
  if (!state) {
    const observed = [...actual].sort().join(', ') || 'none';
    throw new Error(`The brochure schema is incomplete or mixed; observed relevant objects: ${observed}.`);
  }
  assertDatabaseSchema(state === 'needed' ? legacySchema : canonicalSchema, metadata);
  return state;
}

export function brochureRowCounts(row) {
  return {
    reservations: count(row, 'reservations'),
    source_assets: count(row, 'source_assets'),
    files: count(row, 'files'),
    styles: count(row, 'styles'),
  };
}

export function assertBrochureUpgradeQuiesced(row) {
  const active = count(row, 'active_reservations');
  if (active) {
    throw new Error(`Brochure jobs are not drained: ${active} reservation(s) remain queued, running or retrying.`);
  }
  return brochureRowCounts(row);
}

export function assertBrochureSchemaUpgradeVerified(results, before) {
  const after = brochureRowCounts(oneRow(results, 'Brochure row-count verification'));
  for (const name of Object.keys(before)) {
    if (after[name] !== before[name]) {
      throw new Error(`Brochure ${name} count changed from ${before[name]} to ${after[name]}.`);
    }
  }
  return after;
}

export function assertBrochureConsistency(results) {
  const foreignKeys = results[0];
  if (!foreignKeys?.success || !Array.isArray(foreignKeys.results) || foreignKeys.results.length) {
    throw new Error('Foreign-key verification failed after the brochure schema upgrade.');
  }
  const integrity = results[1]?.results?.[0]?.quick_check;
  if (!results[1]?.success || integrity !== 'ok') {
    throw new Error(`D1 quick integrity verification failed: ${String(integrity)}`);
  }
}

function wrangler(args, options = {}) {
  const result = /** @type {{ stdout: string | Buffer }} */ (command(
    ['node_modules/wrangler/bin/wrangler.js', ...args], { encoding: 'utf8', stdio: 'pipe', ...options },
  ));
  return result.stdout;
}

export async function brochureSchemaUpgrade(argv = process.argv.slice(2)) {
  const environment = argv.find(argument => !argument.startsWith('--')) ?? 'production';
  const apply = argv.includes('--apply');
  const gateConfirmed = argv.includes('--maintenance-gate-confirmed');
  if (apply && !gateConfirmed) {
    throw new Error('Pass --maintenance-gate-confirmed only after brochure requests and jobs are paused and active work has drained.');
  }
  const { settings, path } = await configuration(environment);
  const common = ['--remote', '--config', path];
  const execute = (sql, label) => parseResults(
    wrangler(['d1', 'execute', settings.databaseName, ...common, '--json', '--command', sql]), label,
  );
  const inspect = () => execute(schemaMetadataQuery, 'Brochure schema inspection')[0].results;
  const state = assertBrochureSchemaUpgradeState(inspect());
  if (state === 'current') {
    await verifyDatabaseSchema(path);
    process.stdout.write('Brochure table names and indexes are already current. No changes were made.\n');
    return;
  }

  const before = assertBrochureUpgradeQuiesced(oneRow(
    execute(oldCountSql, 'Brochure row-count inspection'), 'Brochure row-count inspection',
  ));
  if (!apply) {
    process.stdout.write(`Brochure table-name upgrade is ready for ${environment}: ${before.reservations} reservations, ${before.source_assets} source assets, ${before.files} files and ${before.styles} styles. No changes were made. After the maintenance gate is active, re-run with --apply --maintenance-gate-confirmed.\n`);
    return;
  }

  const travel = parseObject(wrangler([
    'd1', 'time-travel', 'info', settings.databaseName, '--config', path, '--json',
  ]), 'D1 Time Travel inspection');
  const bookmark = travel.bookmark;
  if (typeof bookmark !== 'string' || !bookmark) {
    throw new Error('Could not obtain a D1 Time Travel bookmark; no migration was attempted.');
  }
  process.stdout.write(`Recovery bookmark: ${bookmark}\n`);
  try {
    wrangler([
      'd1', 'execute', settings.databaseName, ...common, '--yes', '--file', operationPath,
    ]);
    assertBrochureSchemaUpgradeState(inspect());
    assertBrochureSchemaUpgradeVerified(execute(newCountSql, 'Brochure row-count verification'), before);
    assertBrochureConsistency(execute(consistencySql, 'Brochure consistency verification'));
    await verifyDatabaseSchema(path);
  } catch (error) {
    throw new Error(`Brochure table-name upgrade did not verify. Recovery bookmark: ${bookmark}. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  process.stdout.write(`Brochure table-name upgrade verified. Recovery bookmark: ${bookmark}.\n`);
}

if (isDirectExecution(import.meta.url)) {
  try { await brochureSchemaUpgrade(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
