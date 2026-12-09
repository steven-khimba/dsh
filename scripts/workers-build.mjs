import { spawnSync } from 'node:child_process';
import { isDirectExecution } from './guard-filesystem.mjs';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { deploy } from './deploy.mjs';
import { buildPackages } from './build-packages.mjs';
import { withFrontendBuildLock } from './build-lock.mjs';
import { verifyCurrentReleaseChecks } from './release-checks.mjs';
import { ensureLocalRuntimeBase, registryCredentials, registryHasImage, runtimeBaseFingerprint, runtimeBaseTag } from './runtime-base.mjs';

const qualificationImage = 'dsh-office:qualification';

/** @param {string | undefined} sha */
export function releaseImageTag(sha) {
  if (!sha || !/^[a-f0-9]{40}$/u.test(sha)) throw new Error('Workers Builds requires an exact commit SHA for the release image tag.');
  return `dsh-office:${sha}`;
}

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

/** The host-network override exists only for Wrangler's container commands. */
function wranglerNetworkEnvironment(args) {
  return args.some(arg => arg.includes('wrangler')) ? { WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST: '1' } : {};
}

/** @param {string} executable @param {string[]} args @param {NodeJS.ProcessEnv} [extraEnvironment] */
function run(executable, args, extraEnvironment = {}) {
  const result = spawnSync(executable, args, {
    stdio: 'inherit',
    env: { ...process.env, ...extraEnvironment, ...wranglerNetworkEnvironment(args) },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${executable} failed (${String(result.signal ?? result.status)}).`);
}

/** @param {string} executable @param {string[]} args */
function capture(executable, args) {
  const result = spawnSync(executable, args, {
    encoding: 'utf8',
    env: { ...process.env, ...wranglerNetworkEnvironment(args) },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${executable} failed (${String(result.signal ?? result.status)}).`);
  return result.stdout;
}

/** @param {string} source @param {string} username */
function dockerLogin(source, username) {
  const result = spawnSync('docker', ['login', '--password-stdin', '--username', username, 'registry.cloudflare.com'], {
    input: source,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Docker registry login failed (${String(result.signal ?? result.status)}).`);
}

/** @param {string} inspectOutput @param {string} repository */
export function qualifiedImageReference(inspectOutput, repository) {
  let digests;
  try { digests = JSON.parse(inspectOutput); } catch { throw new Error('Docker returned an unreadable digest for the qualified image.'); }
  const prefix = `${repository}@sha256:`;
  const matches = Array.isArray(digests) ? digests.filter(value => typeof value === 'string' && value.startsWith(prefix) && /^.+@sha256:[a-f0-9]{64}$/u.test(value)) : [];
  if (matches.length !== 1) throw new Error('Could not prove the digest of the qualified image in the Cloudflare registry.');
  return matches[0];
}

/** @param {string} accountId @param {string} fingerprint */
export function runtimeBaseReferences(accountId, fingerprint) {
  if (!/^[a-f0-9]{32}$/u.test(accountId)) throw new Error('Generated release configuration has no valid Cloudflare account.');
  const localTag = runtimeBaseTag(fingerprint);
  const repository = `registry.cloudflare.com/${accountId}/dsh-office-runtime-base`;
  return { localTag, repository, registryTag: `${repository}:${fingerprint}` };
}

/**
 * @param {boolean} exists
 * @param {{ pull: () => Promise<void>, buildAndPush: () => Promise<void>, inspect: () => Promise<string> }} operations
 */
export async function provisionRuntimeBase(exists, operations) {
  if (exists) await operations.pull();
  else await operations.buildAndPush();
  return operations.inspect();
}

/** @param {string} configPath */
export function runtimeBaseListArguments(configPath) {
  return ['node_modules/wrangler/bin/wrangler.js', 'containers', 'images', 'list', '--json', '--config', configPath];
}

/**
 * Resolve the dependency image to an immutable registry digest. Registry or
 * pull failures stop the release; only a confirmed absent tag triggers a build.
 *
 * @param {string} configPath
 */
export async function resolveRuntimeBase(configPath) {
  const releaseConfig = JSON.parse(await readFile(configPath, 'utf8'));
  const fingerprint = await runtimeBaseFingerprint();
  const references = runtimeBaseReferences(releaseConfig.account_id, fingerprint);
  const wrangler = ['node_modules/wrangler/bin/wrangler.js', 'containers'];
  // Wrangler's server-side image filter can return an empty list for an exact
  // repository name. Fetch the small registry inventory and match it locally.
  const images = capture('node_modules/node/bin/node', runtimeBaseListArguments(configPath));
  const inspected = await provisionRuntimeBase(registryHasImage(images, 'dsh-office-runtime-base', fingerprint), {
    pull: async () => {
      const credentials = registryCredentials(capture('node_modules/node/bin/node', [...wrangler, 'registries', 'credentials', 'registry.cloudflare.com', '--pull', '--json', '--config', configPath]));
      dockerLogin(credentials.password, credentials.username);
      run('docker', ['pull', '--platform', 'linux/amd64', references.registryTag]);
    },
    buildAndPush: async () => {
      ensureLocalRuntimeBase(references.localTag, { networkHost: true });
      run('node_modules/node/bin/node', [...wrangler, 'push', references.localTag, '--config', configPath]);
    },
    inspect: async () => capture('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', references.registryTag]),
  });
  return qualifiedImageReference(inspected, references.repository);
}

/** @param {string} configPath @param {string} imageReference */
export async function pinQualifiedContainerImage(configPath, imageReference) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  if (!Array.isArray(config.containers) || config.containers.length === 0) throw new Error('Generated release configuration has no containers to pin.');
  for (const container of config.containers) {
    if (!container || container.image !== './runtime/Dockerfile' || container.image_build_context !== '.' || container.image_vars?.DSH_ENABLE_BROWSER_PRODUCT_POLICY !== '1') {
      throw new Error('Generated release container configuration does not match the qualified image policy.');
    }
  }
  config.containers = config.containers.map(container => {
    const pinned = { ...container, image: imageReference };
    delete pinned.image_build_context;
    delete pinned.image_vars;
    return pinned;
  });
  await writeFile(configPath, JSON.stringify(config, null, 2) + '\n');
}

/**
 * @param {boolean} qualificationOnly
 * @param {{ verifyChecks: () => Promise<void>, buildArtifacts: () => Promise<void>, qualifyArtifacts: (configPath?: string) => Promise<void>, withBuildLock: typeof withFrontendBuildLock, deployRelease: (prepareRelease: (configPath: string) => Promise<void>) => Promise<void> }} operations
 */
export async function executeWorkersRelease(qualificationOnly, operations) {
  if (!qualificationOnly) await operations.verifyChecks();
  let prepared = false;
  const prepareRelease = async configPath => {
    if (prepared) throw new Error('Release artefacts may only be prepared once.');
    await operations.buildArtifacts();
    await operations.qualifyArtifacts(configPath);
    prepared = true;
  };
  if (qualificationOnly) {
    await operations.withBuildLock(async () => { await prepareRelease(); });
    return;
  }
  await operations.deployRelease(prepareRelease);
  if (!prepared) throw new Error('Deployment did not prepare and qualify the release artefacts.');
}

/** @param {boolean} [qualificationOnly] */
export async function workersBuild(qualificationOnly = false) {
  const settings = productionSettings(process.env.DSH_DEPLOYMENT_SETTINGS_JSON);
  const imageTag = qualificationOnly ? qualificationImage : releaseImageTag(process.env.WORKERS_CI_COMMIT_SHA);
  const settingsPath = 'deployment.production.json';
  let created = false;
  try {
    // Refuse to overwrite an existing local configuration. No Worker secrets are
    // supplied to the build: preflight verifies the existing remote secret names.
    await writeFile(settingsPath, JSON.stringify(settings) + '\n', { flag: 'wx', mode: 0o600 });
    created = true;
    await executeWorkersRelease(qualificationOnly, {
      verifyChecks: verifyCurrentReleaseChecks,
      buildArtifacts: buildPackages,
      withBuildLock: withFrontendBuildLock,
      qualifyArtifacts: async configPath => {
        const baseImage = configPath
          ? await resolveRuntimeBase(configPath)
          : runtimeBaseTag(await runtimeBaseFingerprint());
        if (!configPath) ensureLocalRuntimeBase(baseImage, { networkHost: true });
        // Workers Builds runs Docker inside a container without bridge networking,
        // so host networking is scoped to that environment; local builds keep the
        // default bridge network.
        const dockerNetworkArgs = process.env.WORKERS_CI ? ['--network', 'host'] : [];
        run('docker', ['build', ...dockerNetworkArgs, '--platform', 'linux/amd64', '--provenance=false', '--build-arg', `DSH_RUNTIME_BASE_IMAGE=${baseImage}`, '--build-arg', 'DSH_ENABLE_BROWSER_PRODUCT_POLICY=1', '-f', 'runtime/Dockerfile', '-t', imageTag, '.']);
        run('docker', ['run', ...dockerNetworkArgs, '--rm', '--platform', 'linux/amd64', imageTag, 'python3', 'runtime/verify-office.py']);
        if (!configPath) return;
        // Push the verified local image, then pin the generated deploy config to
        // its immutable digest so Wrangler cannot rebuild a different image.
        const releaseConfig = JSON.parse(await readFile(configPath, 'utf8'));
        if (typeof releaseConfig.account_id !== 'string' || !/^[a-f0-9]{32}$/u.test(releaseConfig.account_id)) throw new Error('Generated release configuration has no valid Cloudflare account.');
        const registryImageTag = `registry.cloudflare.com/${releaseConfig.account_id}/${imageTag}`;
        const registryRepository = registryImageTag.replace(/:[^/]+$/u, '');
        run('node_modules/node/bin/node', ['node_modules/wrangler/bin/wrangler.js', 'containers', 'push', imageTag, '--config', configPath]);
        const inspected = spawnSync('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', registryImageTag], { encoding: 'utf8' });
        if (inspected.error) throw inspected.error;
        if (inspected.status !== 0) throw new Error(`docker failed (${String(inspected.signal ?? inspected.status)}).`);
        await pinQualifiedContainerImage(configPath, qualifiedImageReference(inspected.stdout, registryRepository));
      },
      // The protected production branch requires the full GitHub Actions checks
      // on this commit before Cloudflare can receive a production push.
      deployRelease: async prepareRelease => {
        const previousNetworkMode = process.env.WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST;
        process.env.WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST = '1';
        try { await deploy('production', false, false, prepareRelease); }
        finally {
          if (previousNetworkMode === undefined) delete process.env.WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST;
          else process.env.WRANGLER_CI_OVERRIDE_NETWORK_MODE_HOST = previousNetworkMode;
        }
      },
    });
  } finally {
    const cleanup = [];
    if (created) cleanup.push(rm(settingsPath, { force: true }));
    await Promise.all(cleanup);
  }
}

if (isDirectExecution(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length > 1 || (args.length === 1 && args[0] !== '--qualification-only')) throw new Error('Only --qualification-only is supported.');
    await workersBuild(args.length === 1);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Workers build failed.');
    process.exitCode = 1;
  }
}
