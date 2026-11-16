import { command } from './config.mjs';
import { verifyDatabaseSchema } from './database-schema.mjs';
import { preflight } from './preflight.mjs';
import { mkdir,writeFile,rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { buildPackages } from './build-packages.mjs';
import { auditDist, auditFrontend } from './check-dist.mjs';
import { withFrontendBuildLock } from './build-lock.mjs';
const environment=process.argv[2]??'staging';
/** @param {unknown} error */
const errorMessage = error => error instanceof Error ? error.message : String(error);
/** @param {unknown} error */
const errorCauseCode = error => error instanceof Error && error.cause && typeof error.cause === 'object' && 'code' in error.cause ? error.cause.code : undefined;
/** @param {unknown} value */
const deploymentHealth = value => value && typeof value === 'object' ? value : {};
/** @type {string | undefined} */
let secretUpload;
try{
  const{settings,path,secret}=await preflight(environment);
  await verifyDatabaseSchema(path);
  const checks = spawnSync('npm', ['run', 'check'], { stdio: 'inherit' });
  if (checks.error) throw checks.error;
  if (checks.status !== 0) throw new Error('Repository checks failed. Resolve the reported failures before deployment.');
  // This production candidate changes only Worker code and D1 schema. Keep the
  // currently deployed Workspace and Estate container images and instances
  // untouched; Cloudflare documents `none` as its Worker-only rollout mode.
  const deployArgs=['node_modules/wrangler/bin/wrangler.js','deploy','--containers-rollout','none','--config',path];
  if(Object.keys(secret.values).length){
    await mkdir('.data',{recursive:true});secretUpload=`.data/deploy-${environment}-${process.pid}.secrets.json`;
    await writeFile(secretUpload,JSON.stringify(secret.values),{mode:0o600,flag:'wx'});deployArgs.push('--secrets-file',secretUpload);
  }
  await withFrontendBuildLock(async()=>{
    await buildPackages();
    const distErrors=[...await auditDist(process.cwd()),...await auditFrontend(process.cwd())];
    if(distErrors.length)throw new Error(`Release asset audit failed:\n${distErrors.map(error=>`- ${error}`).join('\n')}`);
    command(deployArgs);
  });
  let healthError;
  for(let attempt=0;attempt<6;attempt++){
    try{
      const response=await fetch(`${settings.appOrigin}/health`,{signal:AbortSignal.timeout(15000)});if(!response.ok)throw new Error(`Deployed health endpoint returned ${response.status}`);
      const health=deploymentHealth(await response.json());if(!('service' in health)||health.service!=='dsh-office'||!('setupRequired' in health)||health.setupRequired!==settings.setupOnly)throw new Error('Deployed host did not return the expected service and setup state');
      healthError=undefined;break;
    }catch(e){healthError=e;if(attempt<5)await new Promise(resolve=>{setTimeout(resolve,5000);});}
  }
  if(healthError)throw new Error(`Deployment uploaded, but health verification is pending (${String(errorCauseCode(healthError)??errorMessage(healthError))}). Check DNS/TLS and the deployed version before repeating the upload.`);
  console.log(settings.setupOnly?`Published at ${settings.appOrigin} in setup-only mode. Sign-in and workspace access are disabled until provider and wildcard-domain setup is completed.`:`Worker health verified at ${settings.appOrigin}. Complete the signed-in acceptance checks in docs/OPERATIONS.md before inviting customers.`);
}catch(e){console.error(errorMessage(e));process.exitCode=1;}finally{if(secretUpload)await rm(secretUpload,{force:true});}
