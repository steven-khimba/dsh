import { configuration, command } from './config.mjs';
import { verifyDatabaseSchema } from './database-schema.mjs';
import { isDirectExecution } from './guard-filesystem.mjs';

const stateSql = `SELECT
  EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='memberships') AS table_exists,
  (SELECT name FROM pragma_table_info('memberships') WHERE name='access_generation') AS column_name,
  (SELECT upper(type) FROM pragma_table_info('memberships') WHERE name='access_generation') AS declared_type,
  (SELECT "notnull" FROM pragma_table_info('memberships') WHERE name='access_generation') AS required,
  (SELECT dflt_value FROM pragma_table_info('memberships') WHERE name='access_generation') AS default_value`;

export function assertMembershipAccessGenerationUpgradeState(row) {
  if (!row || typeof row !== 'object' || row.table_exists !== 1) throw new Error('The memberships table is missing.');
  if (row.column_name === null) return 'needed';
  if (row.column_name !== 'access_generation' || row.declared_type !== 'INTEGER'
    || row.required !== 1 || row.default_value !== '1') {
    throw new Error('The existing memberships.access_generation column does not match the canonical definition.');
  }
  return 'current';
}

function parseOneRow(output, label) {
  let results;
  try { results = JSON.parse(String(output)); }
  catch { throw new Error(`${label} returned unreadable JSON.`); }
  const row = results?.[0]?.results?.[0];
  if (!results?.[0]?.success || !row || typeof row !== 'object') throw new Error(`${label} returned an unexpected D1 response.`);
  return row;
}

function wrangler(args, options = {}) {
  const result = /** @type {{ stdout: string | Buffer }} */ (command(
    ['node_modules/wrangler/bin/wrangler.js', ...args], { encoding: 'utf8', stdio: 'pipe', ...options },
  ));
  return result.stdout;
}

export async function membershipAccessGenerationSchemaUpgrade(argv = process.argv.slice(2)) {
  const environment = argv.find(argument => !argument.startsWith('--')) ?? 'production';
  const apply = argv.includes('--apply');
  const { settings, path } = await configuration(environment);
  const common = ['--remote', '--config', path];
  const inspect = () => parseOneRow(wrangler(['d1', 'execute', settings.databaseName, ...common, '--json', '--command', stateSql]), 'Membership access-generation schema inspection');
  const state = assertMembershipAccessGenerationUpgradeState(inspect());
  if (state === 'current') {
    await verifyDatabaseSchema(path);
    process.stdout.write('Membership access-generation schema is already current. No changes were made.\n');
    return;
  }
  if (!apply) {
    process.stdout.write(`Membership access-generation schema upgrade is ready for ${environment}. No changes were made. Re-run with --apply.\n`);
    return;
  }

  const travel = JSON.parse(String(wrangler(['d1', 'time-travel', 'info', settings.databaseName, '--config', path, '--json'])));
  const bookmark = travel?.bookmark;
  if (typeof bookmark !== 'string' || !bookmark) throw new Error('Could not obtain a D1 Time Travel bookmark; no migration was attempted.');
  process.stdout.write(`Recovery bookmark: ${bookmark}\n`);
  try {
    wrangler(['d1', 'execute', settings.databaseName, ...common, '--yes', '--command',
      'ALTER TABLE memberships ADD COLUMN access_generation INTEGER NOT NULL DEFAULT 1 CHECK(access_generation > 0)']);
    if (assertMembershipAccessGenerationUpgradeState(inspect()) !== 'current') throw new Error('The new column was not observed after the upgrade.');
    await verifyDatabaseSchema(path);
  } catch (error) {
    throw new Error(`Membership access-generation schema upgrade did not verify. Recovery bookmark: ${bookmark}. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  process.stdout.write(`Membership access-generation schema upgrade verified. Recovery bookmark: ${bookmark}.\n`);
}

if (isDirectExecution(import.meta.url)) {
  try { await membershipAccessGenerationSchemaUpgrade(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
