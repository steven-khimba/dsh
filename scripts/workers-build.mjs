import { spawnSync } from 'node:child_process';
import { writeFile, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { deploy } from './deploy.mjs';
import { verifyCurrentReleaseChecks } from './release-checks.mjs';

/** @param {string | undefined} source */
export function productionSettings(source) {
  if (!source) throw new Error('Set the DSH_DEPLOYMENT_SETTINGS_JSON Workers Builds secret.');
  let settings;
  try { settings = JSON.parse(source); } catch { throw new Error('DSH_DEPLOYMENT_SETTINGS_JSON must be valid JSON.'); }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) || settings.environment !== 'production' || settings.preserveRemoteSecrets !== true) {
    throw new Error('Workers Builds requires production settings with preserveRemoteSecrets set to true.');
  }
  return settings;
}

/** @param {string} executable @param {string[]} args @param {NodeJS.ProcessEnv} [extraEnvironment] */
function run(executable, args, extraEnvironment = {}) {
  const result = spawnSync(executable, args, {
    stdio: 'inherit',
    env: { ...process.env, ...extraEnvironment, WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST: '1' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${executable} failed (${String(result.signal ?? result.status)}).`);
}

/** @param {boolean} [qualificationOnly] */
export async function workersBuild(qualificationOnly = false) {
  const settings = productionSettings(process.env.DSH_DEPLOYMENT_SETTINGS_JSON);
  const settingsPath = 'deployment.production.json';
  let created = false;
  try {
    // Refuse to overwrite an existing local configuration. No Worker secrets are
    // supplied to the build: preflight verifies the existing remote secret names.
    await writeFile(settingsPath, JSON.stringify(settings) + '\n', { flag: 'wx', mode: 0o600 });
    created = true;
    if (!qualificationOnly) await verifyCurrentReleaseChecks();
    run('npm', ['run', 'build:packages']);
    // Workers Builds runs Docker inside a container without bridge networking.
    // Wrangler uses the same host network mode through the environment above.
    run('docker', ['build', '--network', 'host', '--platform', 'linux/amd64', '--build-arg', 'DSH_ENABLE_BROWSER_PRODUCT_POLICY=1', '-f', 'runtime/Dockerfile', '-t', 'dsh-office:qualification', '.']);
    run('docker', ['run', '--network', 'host', '--rm', '--platform', 'linux/amd64', 'dsh-office:qualification', 'python3', 'runtime/verify-office.py']);
    // The protected production branch requires the full GitHub Actions checks
    // on this commit before Cloudflare can receive a production push.
    if (!qualificationOnly) {
      const previousNetworkMode = process.env.WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST;
      process.env.WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST = '1';
      try { await deploy('production', false, false); }
      finally {
        if (previousNetworkMode === undefined) delete process.env.WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST;
        else process.env.WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST = previousNetworkMode;
      }
    }
  } finally {
    const cleanup = [];
    if (created) cleanup.push(rm(settingsPath, { force: true }));
    await Promise.all(cleanup);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const args = process.argv.slice(2);
    if (args.length > 1 || (args.length === 1 && args[0] !== '--qualification-only')) throw new Error('Only --qualification-only is supported.');
    await workersBuild(args.length === 1);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Workers build failed.');
    process.exitCode = 1;
  }
}
