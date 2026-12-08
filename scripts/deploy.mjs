import { command } from './config.mjs';
import { randomUUID } from 'node:crypto';
import { verifyDatabaseSchema } from './database-schema.mjs';
import { preflight } from './preflight.mjs';
import { mkdir,writeFile,rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { buildPackages } from './build-packages.mjs';
import { ensureLocalRuntimeBase } from './runtime-base.mjs';
import { auditDist, auditFrontend } from './check-dist.mjs';
import { withFrontendBuildLock } from './build-lock.mjs';
import { containerRolloutArguments, parseDeploymentArguments } from './deploy-options.mjs';
import { pathToFileURL } from 'node:url';
import upstreamVersion from '../upstream.lock.json' with { type: 'json' };
/** @param {unknown} error */
const errorMessage = error => error instanceof Error ? error.message : String(error);
/** @param {unknown} error */
const errorCauseCode = error => error instanceof Error && error.cause && typeof error.cause === 'object' && 'code' in error.cause ? error.cause.code : undefined;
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
 */
export async function deploy(environment, workerOnly, runChecks = true, prepareRelease, verifiedCurrentHarness) {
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
try{
  const{settings,path,secret}=await preflight(environment, configPath, deploymentId);
  await verifyDatabaseSchema(path);
  if (runChecks) {
    const checks = spawnSync('npm', ['run', 'check'], { stdio: 'inherit' });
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
  await Promise.all([rm(configPath, {force:true}), ...(secretUpload ? [rm(secretUpload, {force:true})] : [])]);
}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const { environment, workerOnly, verifiedCurrentHarness } = parseDeploymentArguments(process.argv.slice(2));
    await deploy(environment, workerOnly, true, undefined, verifiedCurrentHarness);
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}
