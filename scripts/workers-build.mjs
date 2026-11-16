import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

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

/** @param {string} executable @param {string[]} args */
function runOutput(executable, args) {
  const result = spawnSync(executable, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST: '1' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${executable} failed (${String(result.signal ?? result.status)}).`);
  return result.stdout.trim();
}

/** @param {string[]} args @param {string} description */
function cleanupDocker(args, description) {
  const result = spawnSync('docker', args, { stdio: 'inherit' });
  if (result.error || result.status !== 0) console.warn(`Could not remove the temporary ${description}.`);
}

async function provisionBrowserLibraries() {
  const libraryDirectory = await mkdtemp(join(tmpdir(), 'dsh-workers-build-browser-libs-'));
  const image = `dsh-playwright-libs:ubuntu24.04-${randomUUID()}`;
  let container = '';
  let imageBuilt = false;
  let ready = false;
  try {
    // Use the scripts directory as the build context so deployment settings and
    // other repository content are never sent to this temporary image build.
    run('docker', [
      'build', '--network', 'host', '--platform', 'linux/amd64',
      '-f', 'scripts/workers-build-browser-libs.Dockerfile', '-t', image, 'scripts',
    ]);
    imageBuilt = true;
    container = runOutput('docker', ['create', '--platform', 'linux/amd64', image]);
    if (!container) throw new Error('Docker did not return a browser-library container ID.');
    run('docker', ['cp', `${container}:/opt/playwright-libs/.`, libraryDirectory]);
    await access(join(libraryDirectory, 'libatk-1.0.so.0'));
    ready = true;
    return libraryDirectory;
  } finally {
    if (container) cleanupDocker(['rm', '--force', container], 'browser-library container');
    if (imageBuilt) cleanupDocker(['image', 'rm', '--force', image], 'browser-library image');
    if (!ready) await rm(libraryDirectory, { recursive: true, force: true });
  }
}

/** @param {string} libraryDirectory */
function browserEnvironment(libraryDirectory) {
  const current = process.env.LD_LIBRARY_PATH;
  return { LD_LIBRARY_PATH: current ? `${libraryDirectory}:${current}` : libraryDirectory };
}

/** @param {boolean} [qualificationOnly] */
export async function workersBuild(qualificationOnly = false) {
  const settings = productionSettings(process.env.DSH_DEPLOYMENT_SETTINGS_JSON);
  const settingsPath = 'deployment.production.json';
  let created = false;
  let browserLibraryDirectory = '';
  try {
    // Refuse to overwrite an existing local configuration. No Worker secrets are
    // supplied to the build: preflight verifies the existing remote secret names.
    await writeFile(settingsPath, JSON.stringify(settings) + '\n', { flag: 'wx', mode: 0o600 });
    created = true;
    run('npm', ['run', 'build:packages']);
    // Workers Builds runs Docker inside a container without bridge networking.
    // Wrangler uses the same host network mode through the environment above.
    run('docker', ['build', '--network', 'host', '--platform', 'linux/amd64', '--build-arg', 'DSH_ENABLE_BROWSER_PRODUCT_POLICY=1', '-f', 'runtime/Dockerfile', '-t', 'dsh-office:qualification', '.']);
    run('docker', ['run', '--network', 'host', '--rm', '--platform', 'linux/amd64', 'dsh-office:qualification', 'python3', 'runtime/verify-office.py']);
    browserLibraryDirectory = await provisionBrowserLibraries();
    const environment = browserEnvironment(browserLibraryDirectory);
    if (qualificationOnly) run('npm', ['run', 'check'], environment);
    else run('node', ['scripts/deploy.mjs', 'production'], environment);
  } finally {
    const cleanup = [];
    if (browserLibraryDirectory) cleanup.push(rm(browserLibraryDirectory, { recursive: true, force: true }));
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
