import { command } from './config.mjs';
import { isDirectExecution } from './guard-filesystem.mjs';
import { randomUUID } from 'node:crypto';
import { verifyDatabaseSchema } from './database-schema.mjs';
import { preflight } from './preflight.mjs';
import { mkdir,writeFile,rm,readdir,stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname,resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { buildPackages } from './build-packages.mjs';
import { ensureLocalRuntimeBase } from './runtime-base.mjs';
import { auditDist, auditFrontend } from './check-dist.mjs';
import { withFrontendBuildLock } from './build-lock.mjs';
import { containerRolloutArguments, parseDeploymentArguments } from './deploy-options.mjs';
import upstreamVersion from '../upstream.lock.json' with { type: 'json' };
/** @param {unknown} error */
const errorMessage = error => error instanceof Error ? error.message : String(error);
/** @param {unknown} error */
const errorCauseCode = error => error instanceof Error && error.cause && typeof error.cause === 'object' && 'code' in error.cause ? error.cause.code : undefined;
/** Remove secret-bearing files stranded by an interrupted earlier deploy. */
async function sweepStaleDeployFiles() {
  const staleBefore = Date.now() - 60 * 60 * 1000;
  /** @type {Array<[string, (name: string) => boolean]>} */
  const sweeps = [
    ['.', name => /^\.wrangler\.deploy-[^/]+\.json$/u.test(name)],
    ['.data', name => /\.secrets\.json$/u.test(name)],
  ];
  for (const [directory, matches] of sweeps) {
    let names;
    try { names = await readdir(directory); } catch { continue; }
    for (const name of names) {
      if (!matches(name)) continue;
      const path = `${directory}/${name}`;
      try {
        const info = await stat(path);
        if (info.mtimeMs < staleBefore) await rm(path, { force: true });
      } catch { /* best effort: the owning deploy's finally block also cleans up */ }
    }
  }
}

/** Run `npm run check` with the npm belonging to the invoking Node, not ambient PATH. */
function runRepositoryChecks() {
  const npmCli = resolve(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js');
  return existsSync(npmCli)
    ? spawnSync(process.execPath, [npmCli, 'run', 'check'], { stdio: 'inherit' })
    : spawnSync('npm', ['run', 'check'], { stdio: 'inherit' });
}

/** @param {unknown} value */
function verifiedHarnessHealth(value) {
  const health = value && typeof value === 'object' ? /** @type {Record<string, unknown>} */ (value) : {};
  if (health.status !== 'ok' || health.service !== 'dsh-office') {
    throw new Error('Health endpoint did not return the expected healthy DSH Office service');
  }
  if (health.harness !== upstreamVersion.npmVersion) {
    throw new Error(`Health endpoint does not report the pinned Harness version ${upstreamVersion.npmVersion}`);
  }
  return health;
}

/** @param {string} appOrigin */
async function fetchHealth(appOrigin) {
  const response = await fetch(`${appOrigin}/health`, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Health endpoint returned HTTP ${response.status}`);
  return /** @type {Promise<unknown>} */ (response.json());
}

/** @param {unknown} value @param {boolean} setupOnly @param {string} releaseId */
export function assertDeploymentHealth(value, setupOnly, releaseId) {
  const health = verifiedHarnessHealth(value);
  if (health.setupRequired !== setupOnly || health.releaseId !== releaseId) {
    throw new Error('Deployed host did not return the expected setup state and release identity');
  }
}
/**
 * @param {'staging' | 'production'} environment
 * @param {boolean} workerOnly
 * @param {boolean} runChecks
 * @param {(configPath: string) => Promise<void>} [prepareRelease]
 * @param {string} [verifiedCurrentHarness]
 * @param {boolean} [confirmProduction]
 */
export async function deploy(environment, workerOnly, runChecks = true, prepareRelease, verifiedCurrentHarness, confirmProduction) {
if (verifiedCurrentHarness !== undefined) {
  if (!workerOnly) throw new Error('The verified current Harness pin is only for Worker-only deployments.');
  if (verifiedCurrentHarness !== upstreamVersion.npmVersion) {
    throw new Error(`The supplied live container version does not match the pinned Harness version ${upstreamVersion.npmVersion}`);
  }
}
const deploymentId = `deploy-${environment}-${process.pid}-${randomUUID()}`;
const configPath = `.wrangler.${deploymentId}.json`;
/** @type {string | undefined} */
let secretUpload;
await sweepStaleDeployFiles();
const cleanupDeployFiles = () => Promise.all([rm(configPath, {force:true}), ...(secretUpload ? [rm(secretUpload, {force:true})] : [])]);
/**
 * `finally` does not run when the process is terminated by SIGINT/SIGTERM, so
 * remove the secret-bearing files on signal before exiting. SIGKILL cannot be
 * handled; the startup sweep above reclaims those files on the next deploy.
 * @param {string} signal
 */
const onSignal = signal => {
  const exitCode = signal === 'SIGINT' ? 130 : 143;
  cleanupDeployFiles()
    .then(() => process.exit(exitCode))
    .catch(() => process.exit(exitCode));
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);
try{
  const{settings,path,secret}=await preflight(environment, configPath, deploymentId);
  console.log(`Deploy target: environment=${environment} account=${settings.cloudflareAccountId} database=${settings.databaseName} (${settings.databaseId}) origin=${settings.appOrigin} setupOnly=${settings.setupOnly} workerOnly=${workerOnly} release=${deploymentId}`);
  // The CLI passes an explicit boolean; programmatic callers (tests, Workers
  // Builds) manage their own confirmation and pass undefined.
  if (environment === 'production' && confirmProduction === false) {
    if (!process.stdin.isTTY) {
      throw new Error('Production deployment requires confirmation: run interactively or pass --confirm-production.');
    }
    const readline = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await readline.question(`Type the database name (${settings.databaseName}) to confirm production deployment: `);
      if (answer.trim() !== settings.databaseName) throw new Error('Production deployment cancelled.');
    } finally {
      readline.close();
    }
  }
  await verifyDatabaseSchema(path);
  if (runChecks) {
    const checks = runRepositoryChecks();
    if (checks.error) throw checks.error;
    if (checks.status !== 0) throw new Error('Repository checks failed. Resolve the reported failures before deployment.');
  }
  const deployArgs=['node_modules/wrangler/bin/wrangler.js','deploy',...containerRolloutArguments(workerOnly),'--config',path];
  if(Object.keys(secret.values).length){
    await mkdir('.data',{recursive:true});secretUpload=`.data/${deploymentId}.secrets.json`;
    await writeFile(secretUpload,JSON.stringify(secret.values),{mode:0o600,flag:'wx'});deployArgs.push('--secrets-file',secretUpload);
  }
  await withFrontendBuildLock(async()=>{
    const prepare = prepareRelease ?? (async () => {
      await buildPackages();
      if (!workerOnly) ensureLocalRuntimeBase();
    });
    await prepare(path);
    const distErrors=[...await auditDist(process.cwd()),...await auditFrontend(process.cwd())];
    if(distErrors.length)throw new Error(`Release asset audit failed:\n${distErrors.map(error=>`- ${error}`).join('\n')}`);
    if (workerOnly && verifiedCurrentHarness === undefined) {
      try {
        verifiedHarnessHealth(await fetchHealth(settings.appOrigin));
      } catch (error) {
        throw new Error(`Cannot verify the current Harness pin for a Worker-only deployment (${errorMessage(error)}). Use a checkout matching the deployed pin or qualify a full container release.`, { cause: error });
      }
    }
    if (verifiedCurrentHarness !== undefined) console.log(`Using the operator-verified live container Harness version ${verifiedCurrentHarness}.`);
    command(deployArgs);
  });
  let healthError;
  for(let attempt=0;attempt<6;attempt++){
    try{
      assertDeploymentHealth(await fetchHealth(settings.appOrigin),settings.setupOnly,deploymentId);
      healthError=undefined;break;
    }catch(e){healthError=e;if(attempt<5)await new Promise(resolve=>{setTimeout(resolve,5000);});}
  }
  if(healthError)throw new Error(`Deployment uploaded, but health verification is pending (${String(errorCauseCode(healthError)??errorMessage(healthError))}). Check DNS/TLS and the deployed version before repeating the upload.`);
  console.log(settings.setupOnly?`Published at ${settings.appOrigin} in setup-only mode. Sign-in and workspace access are disabled until provider and wildcard-domain setup is completed.`:`Worker health verified at ${settings.appOrigin}. Complete the signed-in acceptance checks in docs/OPERATIONS.md before inviting customers.`);
}finally{
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  await cleanupDeployFiles();
}
}

if (isDirectExecution(import.meta.url)) {
  try {
    const { environment, workerOnly, verifiedCurrentHarness, confirmProduction } = parseDeploymentArguments(process.argv.slice(2));
    await deploy(environment, workerOnly, true, undefined, verifiedCurrentHarness, confirmProduction);
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}
