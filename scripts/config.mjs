import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';
export const secretNames = ['TOKEN_ENCRYPTION_KEYS','AUTH0_CLIENT_SECRET','GOOGLE_CLIENT_SECRET','MICROSOFT_CLIENT_SECRET','DEEPSEEK_API_KEY'];
const hostname = z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/);
const settingsSchema = z.object({ environment:z.enum(['staging','production']),cloudflareAccountId:z.string().regex(/^[a-f0-9]{32}$/),zoneName:hostname,appOrigin:z.url(),workspaceDomain:hostname,databaseId:z.uuid(),databaseName:z.string().regex(/^[a-z][a-z0-9-]+$/),bucketName:z.string().regex(/^[a-z][a-z0-9-]+$/),bucketJurisdiction:z.enum(['default','eu','fedramp']).default('default'),auth0Domain:z.union([hostname,z.literal('')]).default(''),auth0ClientId:z.string().default(''),googleClientId:z.string(),microsoftClientId:z.string(),microsoftTenant:z.string().default('organizations'),deepseekModel:z.string().default('deepseek-flash'),maxInstances:z.number().int().min(1).max(100).default(10),setupOnly:z.boolean().default(false) }).strict();
export async function configuration(environment = 'staging') {
  if (!['staging','production'].includes(environment)) throw new Error('Choose staging or production');
  const settings = settingsSchema.parse(JSON.parse(await readFile(`deployment.${environment}.json`, 'utf8')));
  if (settings.environment !== environment) throw new Error('Deployment environment does not match');
  if (!settings.setupOnly && [settings.auth0Domain,settings.auth0ClientId,settings.googleClientId,settings.microsoftClientId].some(value=>!value.trim())) throw new Error('Configure Auth0 and both office connector clients before activation');
  const origin = new URL(settings.appOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== settings.appOrigin || origin.username || origin.password || origin.port || origin.hostname === settings.workspaceDomain || origin.hostname.endsWith(`.${settings.workspaceDomain}`)) throw new Error('Use separate HTTPS account and workspace hosts');
  if (![origin.hostname,settings.workspaceDomain].every(h=>h.endsWith(`.${settings.zoneName}`))) throw new Error('Both hosts must be inside the configured Cloudflare zone');
  if (settings.zoneName === 'example.com' || origin.hostname.includes('example.com')) throw new Error('Replace the example domain before deployment');
  const config = JSON.parse(await readFile('wrangler.jsonc','utf8'));
  config.name = `dsh-office-${environment}`; config.account_id = settings.cloudflareAccountId;
  config.vars = { ...config.vars, ENVIRONMENT:environment,APP_ORIGIN:settings.appOrigin,WORKSPACE_DOMAIN:settings.workspaceDomain,AUTH0_DOMAIN:settings.auth0Domain,AUTH0_CLIENT_ID:settings.auth0ClientId,GOOGLE_CLIENT_ID:settings.googleClientId,MICROSOFT_CLIENT_ID:settings.microsoftClientId,MICROSOFT_TENANT:settings.microsoftTenant,DEEPSEEK_MODEL:settings.deepseekModel,SETUP_ONLY:String(settings.setupOnly) };
  config.d1_databases[0] = {...config.d1_databases[0],database_id:settings.databaseId,database_name:settings.databaseName}; config.r2_buckets[0].bucket_name=settings.bucketName;
  if(settings.bucketJurisdiction!=='default')config.r2_buckets[0].jurisdiction=settings.bucketJurisdiction;
  config.containers[0].max_instances=settings.maxInstances;
  config.routes=[{pattern:origin.hostname,custom_domain:true},...settings.setupOnly?[]:[{pattern:`*.${settings.workspaceDomain}/*`,zone_name:settings.zoneName}]];
  const path=resolve(`.wrangler.${environment}.json`);await writeFile(path,JSON.stringify(config,null,2)+'\n');return{settings,config,path};
}
export function command(args, options={}) {
  const node=resolve('node_modules/node/bin/node');
  const result=spawnSync(node,args,{stdio:'inherit',env:{...process.env,PATH:`${resolve('node_modules/node/bin')}:${process.env.PATH}`},...options});
  if(result.error)throw result.error;if(result.status!==0)throw new Error(`Command failed: ${args[0]} (${result.status})`);return result;
}
export async function secrets(environment, setupOnly=false) {
  const path=resolve(`.secrets.${environment}.json`);const source=await readFile(path,'utf8');let values;
  try{values=JSON.parse(source);}catch{throw new Error('Secrets file must contain valid JSON; values have not been printed');}
  const required=setupOnly?['TOKEN_ENCRYPTION_KEYS']:secretNames;
  const missing=required.filter(name=>typeof values[name]!=='string'||!values[name].trim());if(missing.length)throw new Error(`Missing secret values: ${missing.join(', ')}`);
  if(Object.keys(values).some(name=>!secretNames.includes(name)))throw new Error('Secrets file includes an unexpected key; remove it before upload');
  let keys;try{keys=JSON.parse(values.TOKEN_ENCRYPTION_KEYS);}catch{throw new Error('TOKEN_ENCRYPTION_KEYS must be a valid JSON key ring');}
  if(!keys||Array.isArray(keys)||typeof keys!=='object'||!Object.keys(keys).length||Object.values(keys).some(k=>typeof k!=='string'||Buffer.from(k,'base64url').length!==32))throw new Error('TOKEN_ENCRYPTION_KEYS must contain 32-byte base64url AES keys');
  return{path,values:Object.fromEntries(Object.entries(values).filter(([,value])=>typeof value==='string'&&value.trim()))};
}
