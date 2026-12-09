import { rmSync } from 'node:fs';
import { command } from './config.mjs';

const environments = new Set(['staging', 'production']);

/**
 * Resolve the target environment for a one-shot D1 upgrade. There is
 * deliberately **no default**: a bare invocation used to mean production,
 * so an operator running a dry-run inspection could inspect (and with
 * `--apply`, mutate) the wrong database. Callers must pass `staging` or
 * `production` explicitly.
 *
 * @param {string[]} argv
 * @returns {'staging' | 'production'}
 */
export function resolveUpgradeEnvironment(argv) {
  const environment = argv.find(argument => !argument.startsWith('--'));
  if (!environment || !environments.has(environment)) {
    throw new Error('A D1 upgrade requires an explicit target environment: pass staging or production.');
  }
  return /** @type {'staging' | 'production'} */ (environment);
}

/**
 * Print the resolved upgrade target so the operator can see the account and
 * database before anything is applied.
 *
 * @param {'staging' | 'production'} environment
 * @param {{ cloudflareAccountId: string, databaseName: string, databaseId: string }} settings
 */
export function describeUpgradeTarget(environment, settings) {
  const summary = `Upgrade target: environment=${environment} account=${settings.cloudflareAccountId} database=${settings.databaseName} (${settings.databaseId})`;
  process.stdout.write(`${summary}\n`);
  return summary;
}

/**
 * Remove a generated wrangler config on process exit. Upgrade scripts keep
 * destination-specific SQL inspection between configuration and completion;
 * an exit hook reclaims the generated file (secret names only, mode 0600)
 * without restructuring every script around try/finally.
 *
 * @param {string} path
 */
export function removeConfigOnExit(path) {
  process.on('exit', () => {
    try { rmSync(path, { force: true }); } catch { /* best effort */ }
  });
}

/**
 * Run Wrangler with captured stdout, matching the behaviour the upgrade
 * scripts previously implemented locally.
 *
 * @param {string[]} args
 * @param {object} [options]
 * @returns {string | Buffer}
 */
export function upgradeWranglerText(args, options = {}) {
  const result = /** @type {{ stdout: string | Buffer }} */ (command(
    ['node_modules/wrangler/bin/wrangler.js', ...args], { encoding: 'utf8', stdio: 'pipe', ...options },
  ));
  return result.stdout;
}

/**
 * @param {unknown} output
 * @param {string} label
 * @returns {Record<string, unknown>}
 */
export function parseOneRow(output, label) {
  let results;
  try { results = JSON.parse(String(output)); }
  catch { throw new Error(`${label} returned unreadable JSON.`); }
  const row = results?.[0]?.results?.[0];
  if (!results?.[0]?.success || !row || typeof row !== 'object') throw new Error(`${label} returned an unexpected D1 response.`);
  return row;
}
