import { configuration,remoteSecretNames,secrets } from './config.mjs';
import { isDirectExecution } from './guard-filesystem.mjs';
/** @param {unknown} error */
const errorMessage = error => error instanceof Error ? error.message : String(error);
/** @param {unknown} error */
const errorCode = error => error instanceof Error && 'code' in error ? error.code : undefined;
/** @param {string} [environment] @param {string} [outputPath] @param {string} [releaseId] */
export async function preflight(environment='staging', outputPath, releaseId) {
  /** @type {string[]} */
  const errors=[];let result;let secret;
  try{result=await configuration(environment, outputPath, releaseId);}catch(e){errors.push(errorCode(e)==='ENOENT'?`Create deployment.${environment}.json using deployment.example.json.`:errorMessage(e));}
  if(result)try{
    const remoteNames=result?.settings.preserveRemoteSecrets?remoteSecretNames(result.path):new Set();
    secret=await secrets(environment,result.settings,result.settings.preserveRemoteSecrets,remoteNames);
  }catch(e){errors.push(errorCode(e)==='ENOENT'?`Create .secrets.${environment}.json and configure the required provider/encryption secrets.`:errorMessage(e));}
  if(errors.length)throw new Error(errors.join('\n'));
  if (!result || !secret) throw new Error('Preflight did not produce a complete deployment configuration.');
  return{...result,secret};
}
if(isDirectExecution(import.meta.url)){try{const{settings}=await preflight(process.argv[2]);console.log(settings.setupOnly?'Setup-only publication is configured: sign-in, office connections and workspace access remain disabled.':'Configuration and secret formats are ready. Live OAuth consent, DNS, wildcard TLS and Cloudflare bindings still need deployment verification.');}catch(e){console.error(errorMessage(e));process.exitCode=1;}}
