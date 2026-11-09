import { configuration,remoteSecretNames,secrets } from './config.mjs';
export async function preflight(environment='staging') {
  const errors=[];let result;let secret;
  try{result=await configuration(environment);}catch(e){errors.push(e.code==='ENOENT'?`Create deployment.${environment}.json using deployment.example.json.`:e.message);}
  if(result)try{
    const remoteNames=result?.settings.preserveRemoteSecrets?remoteSecretNames(result.path):new Set();
    secret=await secrets(environment,result.settings,result.settings.preserveRemoteSecrets,remoteNames);
  }catch(e){errors.push(e.code==='ENOENT'?`Create .secrets.${environment}.json and configure the required provider/encryption secrets.`:e.message);}
  if(errors.length)throw new Error(errors.join('\n'));
  return{...result,secret};
}
if(import.meta.url===`file://${process.argv[1]}`){try{const{settings}=await preflight(process.argv[2]);console.log(settings.setupOnly?'Setup-only publication is configured: sign-in, office connections and workspace access remain disabled.':'Configuration and secret formats are ready. Live OAuth consent, DNS, wildcard TLS and Cloudflare bindings still need deployment verification.');}catch(e){console.error(e.message);process.exitCode=1;}}
