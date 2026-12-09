import { configuration } from './config.mjs';
import { describeUpgradeTarget, parseOneRow, removeConfigOnExit, resolveUpgradeEnvironment, upgradeWranglerText } from './d1-upgrade.mjs';
import { verifyDatabaseSchema } from './database-schema.mjs';
import { isDirectExecution } from './guard-filesystem.mjs';

const stateSql = `SELECT
  EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='estate_settings') AS table_exists,
  (SELECT name FROM pragma_table_info('estate_settings') WHERE name='email_addresses_json') AS column_name,
  (SELECT upper(type) FROM pragma_table_info('estate_settings') WHERE name='email_addresses_json') AS declared_type,
  (SELECT "notnull" FROM pragma_table_info('estate_settings') WHERE name='email_addresses_json') AS required,
  (SELECT dflt_value FROM pragma_table_info('estate_settings') WHERE name='email_addresses_json') AS default_value`;

export function assertAgencyEmailAddressUpgradeState(row) {
  if (!row || typeof row !== 'object' || row.table_exists !== 1) throw new Error('The estate_settings table is missing.');
  if (row.column_name === null) return 'needed';
  if (row.column_name !== 'email_addresses_json' || row.declared_type !== 'TEXT'
    || row.required !== 1 || row.default_value !== "'[]'") {
    throw new Error('The existing estate_settings.email_addresses_json column does not match the canonical definition.');
  }
  return 'current';
}

const wrangler = upgradeWranglerText;

export async function agencyEmailAddressSchemaUpgrade(argv = process.argv.slice(2)) {
  const environment = resolveUpgradeEnvironment(argv);
  const apply = argv.includes('--apply');
  const { settings, path } = await configuration(environment);
  describeUpgradeTarget(environment, settings);
  removeConfigOnExit(path);
  const common = ['--remote', '--config', path];
  const inspect = () => parseOneRow(wrangler(['d1', 'execute', settings.databaseName, ...common, '--json', '--command', stateSql]), 'Agency email address schema inspection');
  const state = assertAgencyEmailAddressUpgradeState(inspect());
  if (state === 'current') {
    await verifyDatabaseSchema(path);
    process.stdout.write('Agency email address schema is already current. No changes were made.\n');
    return;
  }
  if (!apply) {
    process.stdout.write(`Agency email address schema upgrade is ready for ${environment}. No changes were made. Re-run with --apply.\n`);
    return;
  }

  const travel = JSON.parse(String(wrangler(['d1', 'time-travel', 'info', settings.databaseName, '--config', path, '--json'])));
  const bookmark = travel?.bookmark;
  if (typeof bookmark !== 'string' || !bookmark) throw new Error('Could not obtain a D1 Time Travel bookmark; no migration was attempted.');
  process.stdout.write(`Recovery bookmark: ${bookmark}\n`);
  try {
    wrangler(['d1', 'execute', settings.databaseName, ...common, '--yes', '--command', "ALTER TABLE estate_settings ADD COLUMN email_addresses_json TEXT NOT NULL DEFAULT '[]'"]);
    if (assertAgencyEmailAddressUpgradeState(inspect()) !== 'current') throw new Error('The new column was not observed after the upgrade.');
    await verifyDatabaseSchema(path);
  } catch (error) {
    throw new Error(`Agency email address schema upgrade did not verify. Recovery bookmark: ${bookmark}. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  process.stdout.write(`Agency email address schema upgrade verified. Recovery bookmark: ${bookmark}.\n`);
}

if (isDirectExecution(import.meta.url)) {
  try { await agencyEmailAddressSchemaUpgrade(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
