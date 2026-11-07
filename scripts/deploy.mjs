import { command } from './config.mjs';
import { preflight } from './preflight.mjs';
import { mkdir,writeFile,rm } from 'node:fs/promises';
const environment=process.argv[2]??'staging';
let secretUpload;
try{
  const{settings,path,secret}=await preflight(environment);
  command(['node_modules/typescript/bin/tsc','--noEmit']);
  command(['node_modules/vitest/vitest.mjs','run']);
  command(['scripts/build.mjs']);
  command(['node_modules/wrangler/bin/wrangler.js','d1','migrations','apply',settings.databaseName,'--remote','--config',path]);
  await mkdir('.data',{recursive:true});secretUpload=`.data/deploy-${environment}-${process.pid}.secrets.json`;
  await writeFile(secretUpload,JSON.stringify(secret.values),{mode:0o600,flag:'wx'});
  command(['node_modules/wrangler/bin/wrangler.js','deploy','--config',path,'--secrets-file',secretUpload]);
  let healthError;
  for(let attempt=0;attempt<6;attempt++){
    try{
      const response=await fetch(`${settings.appOrigin}/health`,{signal:AbortSignal.timeout(15000)});if(!response.ok)throw new Error(`Deployed health endpoint returned ${response.status}`);
      const health=await response.json();if(health.service!=='dsh-office'||health.setupRequired!==settings.setupOnly)throw new Error('Deployed host did not return the expected service and setup state');
      healthError=undefined;break;
    }catch(e){healthError=e;if(attempt<5)await new Promise(resolve=>setTimeout(resolve,5000));}
  }
  if(healthError)throw new Error(`Deployment uploaded, but health verification is pending (${healthError.cause?.code??healthError.message}). Check DNS/TLS and the deployed version before repeating the upload.`);
  console.log(settings.setupOnly?`Published at ${settings.appOrigin} in setup-only mode. Sign-in and workspace access are disabled until provider and wildcard-domain setup is completed.`:`Worker health verified at ${settings.appOrigin}. Complete the signed-in acceptance checks in docs/OPERATIONS.md before inviting customers.`);
}catch(e){console.error(e.message);process.exitCode=1;}finally{if(secretUpload)await rm(secretUpload,{force:true});}
