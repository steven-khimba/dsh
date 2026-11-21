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
/** @param {unknown} error */
const errorMessage = error => error instanceof Error ? error.message : String(error);
/** @param {unknown} error */
const errorCauseCode = error => error instanceof Error && error.cause && typeof error.cause === 'object' && 'code' in error.cause ? error.cause.code : undefined;
/** @param {unknown} value @returns {Record<string, unknown>} */
const deploymentHealth = value => value && typeof value === 'object' ? /** @type {Record<string, unknown>} */ (value) : {};
/** @param {unknown} value @param {boolean} setupOnly @param {string} releaseId */
export function assertDeploymentHealth(value, setupOnly, releaseId) {
  const health=deploymentHealth(value);
  if(health.service!=='dsh-office'||health.setupRequired!==setupOnly||health.releaseId!==releaseId){
    throw new Error('Deployed host did not return the expected service, setup state and release identity');
  }
}
/**
 * @param {'staging' | 'production'} environment
 * @param {boolean} workerOnly
 * @param {boolean} runChecks
 * @param {(configPath: string) => Promise<void>} [prepareRelease]
 */
export async function deploy(environment, workerOnly, runChecks = true, prepareRelease) {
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
    command(deployArgs);
  });
  let healthError;
  for(let attempt=0;attempt<6;attempt++){
    try{
      const response=await fetch(`${settings.appOrigin}/health`,{signal:AbortSignal.timeout(15000)});if(!response.ok)throw new Error(`Deployed health endpoint returned ${response.status}`);
      assertDeploymentHealth(await response.json(),settings.setupOnly,deploymentId);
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
    const { environment, workerOnly } = parseDeploymentArguments(process.argv.slice(2));
    await deploy(environment, workerOnly);
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}
