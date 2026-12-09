import { resolve } from 'node:path';
import { describeUpgradeTarget, removeConfigOnExit, resolveUpgradeEnvironment, upgradeWranglerText } from './d1-upgrade.mjs';
import { configuration } from './config.mjs';
import { verifyDatabaseSchema } from './database-schema.mjs';
import { isDirectExecution } from './guard-filesystem.mjs';

const operationPath = resolve('db/operations/add-estate-query-indexes.sql');
const indexSql = `SELECT name, sql FROM sqlite_schema
  WHERE type='index' AND name IN (
    'estate_campaign_files_campaign_lookup',
    'estate_property_messages_property_history'
  ) ORDER BY name`;

function parseRows(output) {
  let results;
  try { results = JSON.parse(String(output)); }
  catch { throw new Error('Estate query index inspection returned unreadable JSON.'); }
  const rows = results?.[0]?.results;
  if (!results?.[0]?.success || !Array.isArray(rows)) {
    throw new Error('Estate query index inspection returned an unexpected D1 response.');
  }
  return rows;
}

const wrangler = upgradeWranglerText;

export async function estateQueryIndexUpgrade(argv = process.argv.slice(2)) {
  const environment = resolveUpgradeEnvironment(argv);
  const apply = argv.includes('--apply');
  const { settings, path } = await configuration(environment);
  describeUpgradeTarget(environment, settings);
  removeConfigOnExit(path);
  const common = ['--remote', '--config', path];
  const inspect = () => parseRows(wrangler([
    'd1', 'execute', settings.databaseName, ...common, '--json', '--command', indexSql,
  ]));
  const current = inspect();
  const indexNames = new Set(current.map(row => row?.name));
  const complete = indexNames.size === 2;
  if (complete) {
    await verifyDatabaseSchema(path);
    process.stdout.write('Estate query indexes are already current. No changes were made.\n');
    return;
  }
  if (!apply) {
    process.stdout.write(`Estate query index upgrade is ready for ${environment}. No changes were made. Re-run with --apply.\n`);
    return;
  }

  const travel = JSON.parse(String(wrangler([
    'd1', 'time-travel', 'info', settings.databaseName, '--config', path, '--json',
  ])));
  const bookmark = travel?.bookmark;
  if (typeof bookmark !== 'string' || !bookmark) {
    throw new Error('Could not obtain a D1 Time Travel bookmark; no migration was attempted.');
  }
  process.stdout.write(`Recovery bookmark: ${bookmark}\n`);
  try {
    wrangler([
      'd1', 'execute', settings.databaseName, ...common, '--yes', '--file', operationPath,
    ]);
    if (new Set(inspect().map(row => row?.name)).size !== 2) {
      throw new Error('The estate query indexes were not observed after the upgrade.');
    }
    await verifyDatabaseSchema(path);
  } catch (error) {
    throw new Error(`Estate query index upgrade did not verify. Recovery bookmark: ${bookmark}. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  process.stdout.write(`Estate query index upgrade verified. Recovery bookmark: ${bookmark}.\n`);
}

if (isDirectExecution(import.meta.url)) {
  try { await estateQueryIndexUpgrade(); }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
