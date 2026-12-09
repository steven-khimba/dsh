import { configuration } from './config.mjs';
import { describeUpgradeTarget, removeConfigOnExit, resolveUpgradeEnvironment, upgradeWranglerText } from './d1-upgrade.mjs';
import { verifyDatabaseSchema } from './database-schema.mjs';
import { isDirectExecution } from './guard-filesystem.mjs';

export const valuationLearningColumns = [
  { name: 'valuation_learning_json', type: 'TEXT', defaultValue: "'{}'" },
  { name: 'valuation_learning_revision', type: 'INTEGER', defaultValue: '1' },
];

/** Validate both columns before attempting any mutation, including a partial upgrade. */
export function missingValuationLearningColumns(rows) {
  if (!Array.isArray(rows) || !rows.length || rows[0].table_exists !== 1) {
    throw new Error('The estate_settings table is missing.');
  }
  return valuationLearningColumns.filter(column => {
    const row = rows.find(item => item.name === column.name);
    if (!row) return true;
    if (String(row.type).toUpperCase() !== column.type || row.notnull !== 1 || row.dflt_value !== column.defaultValue) {
      throw new Error(`The existing estate_settings.${column.name} column does not match the canonical definition.`);
    }
    return false;
  }).map(column => column.name);
}

function wrangler(args) {
  return JSON.parse(String(upgradeWranglerText(args)));
}

export async function valuationLearningSchemaUpgrade(argv = process.argv.slice(2)) {
  const environment = resolveUpgradeEnvironment(argv);
  const { settings, path } = await configuration(environment);
  describeUpgradeTarget(environment, settings);
  removeConfigOnExit(path);
  const common = ['--remote', '--config', path];
  const inspect = () => {
    const result = wrangler(['d1', 'execute', settings.databaseName, ...common, '--json', '--command',
      "SELECT 1 AS table_exists,p.name,p.type,p.\"notnull\",p.dflt_value FROM sqlite_master m LEFT JOIN pragma_table_info('estate_settings') p ON 1=1 WHERE m.type='table' AND m.name='estate_settings'"]);
    if (!result?.[0]?.success || !Array.isArray(result[0].results)) throw new Error('Valuation learning schema inspection failed.');
    return missingValuationLearningColumns(result[0].results);
  };
  const missing = inspect();
  if (!missing.length) {
    await verifyDatabaseSchema(path);
    process.stdout.write('Valuation learning schema is current. No changes were made.\n');
    return;
  }
  if (!argv.includes('--apply')) {
    process.stdout.write(`Valuation learning upgrade is ready for ${environment}: ${missing.join(', ')}. Re-run with --apply.\n`);
    return;
  }
  const recovery = wrangler(['d1', 'time-travel', 'info', settings.databaseName, '--config', path, '--json']);
  if (typeof recovery?.bookmark !== 'string' || !recovery.bookmark) throw new Error('No recovery bookmark; no schema change attempted.');
  process.stdout.write(`Recovery bookmark: ${recovery.bookmark}\n`);
  try {
    for (const name of missing) {
      const column = valuationLearningColumns.find(item => item.name === name);
      if (!column) throw new Error('Unrecognised upgrade column.');
      // Identifiers and definitions come exclusively from the fixed list above.
      const result = wrangler(['d1', 'execute', settings.databaseName, ...common, '--yes', '--json', '--command',
        `ALTER TABLE estate_settings ADD COLUMN ${column.name} ${column.type} NOT NULL DEFAULT ${column.defaultValue}`]);
      if (!result?.[0]?.success) throw new Error('Column upgrade failed.');
    }
    if (inspect().length) throw new Error('Upgraded columns were not observed.');
    await verifyDatabaseSchema(path);
  } catch (error) {
    throw new Error(`Valuation learning upgrade did not verify. Recovery bookmark: ${recovery.bookmark}. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  process.stdout.write('Valuation learning schema upgrade verified.\n');
}

if (isDirectExecution(import.meta.url)) {
  try { await valuationLearningSchemaUpgrade(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
