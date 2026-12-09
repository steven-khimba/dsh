import { spawnSync } from 'node:child_process';
import { describeUpgradeTarget, removeConfigOnExit, resolveUpgradeEnvironment } from './d1-upgrade.mjs';
import { resolve } from 'node:path';
import { configuration } from './config.mjs';
import { isDirectExecution } from './guard-filesystem.mjs';

const operationPath = resolve('db/operations/upgrade-estate-campaign-version-scope.sql');
const preflightSql = `SELECT
  (SELECT COUNT(*) FROM estate_campaigns) AS campaigns,
  (SELECT COUNT(*) FROM estate_campaign_files) AS files,
  (SELECT COUNT(*) FROM estate_campaign_approvals) AS approvals,
  (SELECT COUNT(*) FROM estate_settings WHERE enabled=1) AS enabled_agencies,
  (SELECT COUNT(*) FROM estate_jobs WHERE status IN ('queued','retry','running')) AS active_jobs,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN
    ('estate_campaigns_rebuild','estate_campaign_files_rebuild','estate_campaign_approvals_rebuild')) AS helper_tables,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name LIKE 'estate_campaign%_migration_pause_%') AS pause_triggers,
  (SELECT sql FROM sqlite_master WHERE type='table' AND name='estate_campaigns') AS campaign_definition`;
const verificationSql = `SELECT
  (SELECT COUNT(*) FROM estate_campaigns) AS campaigns,
  (SELECT COUNT(*) FROM estate_campaign_files) AS files,
  (SELECT COUNT(*) FROM estate_campaign_approvals) AS approvals,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN
    ('estate_campaigns_rebuild','estate_campaign_files_rebuild','estate_campaign_approvals_rebuild')) AS helper_tables,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name LIKE 'estate_%_storage_quota') AS quota_triggers,
  (SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name LIKE 'estate_campaign%_migration_pause_%') AS pause_triggers,
  (SELECT sql FROM sqlite_master WHERE type='table' AND name='estate_campaigns') AS campaign_definition;
PRAGMA foreign_key_check;
PRAGMA quick_check`;

export function decodeWranglerOutput(output, parseJson = true) {
  if (!parseJson) return output;
  try { return JSON.parse(output); }
  catch { throw new Error('Wrangler returned an unreadable JSON response.'); }
}

function wrangler(args, { parseJson = true } = {}) {
  const node = resolve('node_modules/node/bin/node');
  const result = spawnSync(node, ['node_modules/wrangler/bin/wrangler.js', ...args], {
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', CI: 'true', PATH: `${resolve('node_modules/node/bin')}:${process.env.PATH}` },
    maxBuffer: 10 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || 'Wrangler command failed').trim());
  return decodeWranglerOutput(result.stdout, parseJson);
}

function oneRow(results, label) {
  const row = results?.[0]?.results?.[0];
  if (!results?.[0]?.success || !row || typeof row !== 'object') throw new Error(`${label} returned an unexpected D1 response.`);
  return row;
}

function integer(row, name) {
  const value = row[name];
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`D1 returned an invalid ${name} value.`);
  return value;
}

function normaliseDefinition(value) {
  return typeof value === 'string' ? value.toLowerCase().replaceAll(/\s+/gu, ' ').replaceAll(/\s*([(),])\s*/gu, '$1') : '';
}

export function assertReadyForCampaignSchemaUpgrade(row) {
  const enabled = integer(row, 'enabled_agencies');
  const active = integer(row, 'active_jobs');
  const helpers = integer(row, 'helper_tables');
  const pauseTriggers = integer(row, 'pause_triggers');
  const definition = normaliseDefinition(row.campaign_definition);
  if (enabled) throw new Error(`Campaign writes are not paused: ${enabled} Estate agency record(s) remain enabled.`);
  if (active) throw new Error(`Campaign writes are not drained: ${active} Estate job(s) remain queued, retrying or running.`);
  if (helpers) throw new Error(`Refusing to continue because ${helpers} campaign rebuild helper table(s) already exist.`);
  if (pauseTriggers !== 9) throw new Error(`The database campaign write pause is incomplete: expected 9 guards, found ${pauseTriggers}.`);
  if (!definition.includes('unique(property_id,version)') || definition.includes('unique(organisation_id,property_id,version)')) {
    throw new Error('The campaign table is not at the expected pre-upgrade constraint.');
  }
  return {
    campaigns: integer(row, 'campaigns'),
    files: integer(row, 'files'),
    approvals: integer(row, 'approvals'),
  };
}

export function assertCampaignSchemaUpgradeVerified(results, before) {
  const row = oneRow(results, 'Post-upgrade verification');
  for (const name of ['campaigns', 'files', 'approvals']) {
    const after = integer(row, name);
    if (after !== before[name]) throw new Error(`Campaign ${name} count changed from ${before[name]} to ${after}.`);
  }
  if (integer(row, 'helper_tables') !== 0) throw new Error('A campaign rebuild helper table remains after the upgrade.');
  if (integer(row, 'quota_triggers') !== 2) throw new Error('The Estate storage quota triggers were not restored exactly once each.');
  if (integer(row, 'pause_triggers') !== 9) throw new Error('The database campaign write pause did not survive the table rebuild.');
  const definition = normaliseDefinition(row.campaign_definition);
  if (!definition.includes('unique(organisation_id,property_id,version)')) throw new Error('The organisation-scoped campaign version constraint is absent.');
  const foreignKeys = results?.[1];
  if (!foreignKeys?.success || !Array.isArray(foreignKeys.results) || foreignKeys.results.length) throw new Error('Foreign-key verification failed after the campaign upgrade.');
  const integrity = results?.[2]?.results?.[0]?.quick_check;
  if (!results?.[2]?.success || integrity !== 'ok') throw new Error(`D1 quick integrity verification failed: ${String(integrity)}`);
}

export async function campaignSchemaUpgrade(argv = process.argv.slice(2)) {
  const environment = resolveUpgradeEnvironment(argv);
  if (environment !== 'production') throw new Error('This approved operation is restricted to production.');
  const apply = argv.includes('--apply');
  const gateConfirmed = argv.includes('--maintenance-gate-confirmed');
  if (apply && !gateConfirmed) throw new Error('Pass --maintenance-gate-confirmed only after the deployed Estate write gate is live and in-flight requests have drained.');

  const { settings, path } = await configuration(environment);
  describeUpgradeTarget(environment, settings);
  removeConfigOnExit(path);
  const execute = sql => wrangler(['d1', 'execute', settings.databaseName, '--remote', '--command', sql, '--config', path, '--json']);
  const executeOperation = () => wrangler(
    ['d1', 'execute', settings.databaseName, '--remote', '--file', operationPath, '--config', path, '--yes'],
    { parseJson: false },
  );
  const beforeRow = oneRow(execute(preflightSql), 'Campaign upgrade preflight');
  const before = assertReadyForCampaignSchemaUpgrade(beforeRow);
  if (!apply) {
    process.stdout.write(`Campaign constraint upgrade is ready: ${before.campaigns} campaigns, ${before.files} files and ${before.approvals} approvals. No changes were made.\n`);
    return;
  }

  const timeTravel = wrangler(['d1', 'time-travel', 'info', settings.databaseName, '--config', path, '--json']);
  const bookmark = timeTravel?.bookmark;
  if (typeof bookmark !== 'string' || !bookmark) throw new Error('Could not obtain a D1 Time Travel bookmark; no migration was attempted.');
  process.stdout.write(`Recovery bookmark: ${bookmark}\n`);

  try {
    executeOperation();
    const verification = execute(verificationSql);
    assertCampaignSchemaUpgradeVerified(verification, before);
  } catch (error) {
    throw new Error(`Campaign constraint upgrade did not verify. Recovery bookmark: ${bookmark}. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  process.stdout.write(`Campaign constraint upgrade verified. Recovery bookmark: ${bookmark}.\n`);
}

if (isDirectExecution(import.meta.url)) {
  try { await campaignSchemaUpgrade(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
