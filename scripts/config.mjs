import { readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import { parseEncryptionKeyRing } from '../shared/encryption-keys.mjs';
export const secretNames = ['TOKEN_ENCRYPTION_KEYS','GOOGLE_LOGIN_CLIENT_SECRET','GOOGLE_CLIENT_SECRET','MICROSOFT_CLIENT_SECRET','DEEPSEEK_API_KEY','OPENROUTER_API_KEY','DEEPGRAM_API_KEY','ELEVENLABS_API_KEY','LIVE_VOICE_OPENAI_API_KEY','WEBSITE_EDITOR_CLIENTS','APPLE_LOGIN_PRIVATE_KEY','APPLE_PUSH_PRIVATE_KEY','OIDC_CLIENT_SECRET','OIDC_SIGNING_KEY'];
/** @param {NodeJS.ProcessEnv} env */
export function withoutDeploymentSecrets(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !secretNames.includes(name)));
}
const hostname = z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/);
const bucketName = z.string().regex(/^[a-z][a-z0-9-]+$/);
const optionalBucketName = z.union([bucketName, z.literal('')]).default('');
const organisationId = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const websiteIdentifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/);
const websitePublicOrigin = z.string().max(2048).refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value && !url.username && !url.password;
  } catch { return false; }
}, 'Website origin must be a canonical HTTPS origin without credentials or a path');
const websitePublicOrigins = z.record(websiteIdentifier, websitePublicOrigin).default({});
const websiteEditorAreas = z.record(websiteIdentifier,
  z.array(z.enum(['news','pages','settings'])).min(1).max(3).refine(values=>new Set(values).size===values.length,'Website editor areas must be unique')).default({});
const socialVideoMusicCatalogue = z.object({
  schemaVersion: z.literal(1),
  tracks: z.array(z.object({
    id: z.string().trim().min(1).max(100), name: z.string().trim().min(1).max(120), mood: z.enum(['calm','contemporary','upbeat']),
    durationSeconds: z.number().int().min(30).max(600), bytes: z.number().int().min(1).max(50*1024*1024), sha256: z.string().regex(/^[0-9a-f]{64}$/),
    storageKey: z.string().regex(/^estate\/social-video\/music\/[A-Za-z0-9._-]{1,100}$/),
    excerpts: z.object({'30':z.object({offsetSeconds:z.number().min(0)}).strict(),'60':z.object({offsetSeconds:z.number().min(0)}).strict()}).strict(),
    licence: z.object({reference:z.string().trim().min(1).max(400)}).strict(),
  }).strict()).max(50),
}).strict().superRefine((catalogue,context)=>{
  const ids=new Set();
  for(const [index,track] of catalogue.tracks.entries()){
    if(ids.has(track.id))context.addIssue({code:'custom',path:['tracks',index,'id'],message:'Music track IDs must be unique'});else ids.add(track.id);
    for(const duration of ['30','60'])if(track.excerpts[duration].offsetSeconds+Number(duration)>track.durationSeconds)context.addIssue({code:'custom',path:['tracks',index,'excerpts',duration,'offsetSeconds'],message:'Music excerpt exceeds the track duration'});
  }
}).default({schemaVersion:1,tracks:[]});
const nativeIOS = z.strictObject({
  appIdentifier: z.string().regex(/^[A-Z0-9]{10}\.[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)+$/u),
  organisations: z.array(organisationId).max(100).default([]),
  appleKeyId: z.string().regex(/^[A-Z0-9]{10}$/u).optional(),
  appleTeamId: z.string().regex(/^[A-Z0-9]{10}$/u).optional(),
  pushKeyId: z.string().regex(/^[A-Z0-9]{10}$/u).optional(),
  pushTeamId: z.string().regex(/^[A-Z0-9]{10}$/u).optional(),
  pushEnvironment: z.enum(['development','production']).default('production'),
  invitationEmailFrom: z.email().max(254).optional(),
});
const openrouterReasoningEffort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional();
const settingsSchema = z.object({ environment:z.enum(['staging','production']),cloudflareAccountId:z.string().regex(/^[a-f0-9]{32}$/),zoneName:hostname,appOrigin:z.url(),legacyAppOrigin:z.url().optional(),workspaceDomain:hostname,workspaceRouting:z.enum(['subdomain','shared']).default('subdomain'),databaseId:z.uuid(),databaseName:z.string().regex(/^[a-z][a-z0-9-]+$/),bucketName,bucketJurisdiction:z.enum(['default','eu','fedramp']).default('default'),traceBucketName:optionalBucketName,traceBucketJurisdiction:z.enum(['eu','fedramp']).default('eu'),googleLoginClientId:z.string().default(''),googleClientId:z.string().default(''),microsoftClientId:z.string().default(''),microsoftTenant:z.string().default('organizations'),modelProvider:z.enum(['deepseek','openrouter']).default('deepseek'),deepseekModel:z.string().min(1).default('deepseek-flash'),openrouterModel:z.string().min(1).default('deepseek/deepseek-v4.1-flash-1017'),openrouterReasoningEffort,websitePublicOrigins,websiteEditorAreas,websiteEditorPaused:z.boolean().default(false),websiteMediaMaxStorageBytes:z.number().int().positive().max(1024*1024*1024*1024).optional(),estateGuidedOrganisations:z.array(organisationId).default([]),estateVoiceDailyMinutes:z.number().int().positive().max(1440).default(120),liveVoiceOrganisations:z.array(organisationId).max(100).default([]),liveVoiceSavedWork:z.boolean().default(false),nativeIOS:nativeIOS.optional(),estateSocialVideoOrganisations:z.array(organisationId).default([]),estateSocialVideoMusic:socialVideoMusicCatalogue,estateSocialVideoDailyGenerations:z.number().int().min(1).max(1000).default(10),estateSocialVideoDailyNarrationCharacters:z.number().int().min(1000).max(1_000_000).default(50_000),estateMaxInstances:z.number().int().min(1).max(100).default(3),signudocBaseUrl:z.string().default(''),signudocAllowedRoles:z.array(z.enum(['owner','admin','member'])).min(1).default(['owner','admin']),oidcClientId:z.string().default(''),oidcRedirectUris:z.array(z.url()).default([]),maxInstances:z.number().int().min(1).max(100).default(10),setupOnly:z.boolean().default(false),workspaceRoutingEnabled:z.boolean().default(false),preserveRemoteSecrets:z.boolean().default(false) }).strict().superRefine((settings,context)=>{
  for(const siteId of Object.keys(settings.websiteEditorAreas))if(!(siteId in settings.websitePublicOrigins))context.addIssue({code:'custom',path:['websiteEditorAreas',siteId],message:'Website editor sites require a configured public origin'});
});
/** @typedef {{ environment: 'staging' | 'production', cloudflareAccountId: string, zoneName: string, appOrigin: string, legacyAppOrigin?: string, workspaceDomain: string, workspaceRouting: 'subdomain' | 'shared', databaseId: string, databaseName: string, bucketName: string, bucketJurisdiction: 'default' | 'eu' | 'fedramp', traceBucketName: string, traceBucketJurisdiction: 'eu' | 'fedramp', googleLoginClientId: string, googleClientId: string, microsoftClientId: string, microsoftTenant: string, modelProvider: 'deepseek' | 'openrouter', deepseekModel: string, openrouterModel: string, openrouterReasoningEffort?: z.infer<typeof openrouterReasoningEffort>, websitePublicOrigins?: Record<string, string>, websiteEditorAreas: Record<string, Array<'news'|'pages'|'settings'>>, websiteEditorPaused: boolean, websiteMediaMaxStorageBytes?: number, estateGuidedOrganisations: string[], estateVoiceDailyMinutes: number, liveVoiceOrganisations: string[], liveVoiceSavedWork: boolean, nativeIOS?: z.infer<typeof nativeIOS>, estateSocialVideoOrganisations: string[], estateSocialVideoMusic: { schemaVersion: 1, tracks: Array<Record<string, unknown>> }, estateSocialVideoDailyGenerations: number, estateSocialVideoDailyNarrationCharacters: number, estateMaxInstances: number, signudocBaseUrl: string, signudocAllowedRoles: Array<'owner'|'admin'|'member'>, oidcClientId: string, oidcRedirectUris: string[], maxInstances: number, setupOnly: boolean, workspaceRoutingEnabled: boolean, preserveRemoteSecrets: boolean }} DeploymentSettings */
/** @typedef {{ binding: string, service: string, entrypoint?: string }} ServiceBinding */
/** @typedef {{ binding: string, bucket_name: string, jurisdiction?: string }} BucketBinding */
/** @typedef {{ class_name: string, max_instances: number, image_vars?: Record<string, string> }} ContainerBinding */
/** @typedef {{ name?: string, account_id?: string, services: ServiceBinding[], vars: Record<string, string>, d1_databases: Array<Record<string, unknown>>, r2_buckets: BucketBinding[], containers: ContainerBinding[], secrets?: { required: string[] }, routes?: Array<Record<string, string | boolean>>, send_email?: Array<{name: string, allowed_sender_addresses: string[]}> }} WranglerConfig */
/** @param {DeploymentSettings} settings */
export function requiredSecretNames(settings) {
  if(settings.setupOnly)return ['TOKEN_ENCRYPTION_KEYS'];
  if(!settings.googleLoginClientId?.trim())throw new Error('Configure Google sign-in before activation');
  const required=['TOKEN_ENCRYPTION_KEYS','GOOGLE_LOGIN_CLIENT_SECRET'];
  required.push(settings.modelProvider==='openrouter'?'OPENROUTER_API_KEY':'DEEPSEEK_API_KEY');
  if(settings.googleClientId?.trim())required.push('GOOGLE_CLIENT_SECRET');
  if(settings.microsoftClientId?.trim())required.push('MICROSOFT_CLIENT_SECRET');
  if(Object.keys(settings.websiteEditorAreas??{}).length)required.push('WEBSITE_EDITOR_CLIENTS');
  if(settings.liveVoiceOrganisations?.length)required.push('LIVE_VOICE_OPENAI_API_KEY');
  if(settings.nativeIOS?.appleKeyId && settings.nativeIOS.organisations.length)required.push('APPLE_LOGIN_PRIVATE_KEY');
  if(settings.nativeIOS?.pushKeyId && settings.nativeIOS.organisations.length)required.push('APPLE_PUSH_PRIVATE_KEY');
  if(settings.oidcClientId?.trim())required.push('OIDC_CLIENT_SECRET','OIDC_SIGNING_KEY');
  return required;
}
/** @param {string} originHostname @param {DeploymentSettings} settings */
export function workerRoutes(originHostname, settings) {
  /** @type {Array<Record<string, string | boolean>>} */
  const routes=[{pattern:originHostname,custom_domain:true}];
  if (settings.legacyAppOrigin) routes.push({ pattern: new URL(settings.legacyAppOrigin).hostname, custom_domain: true });
  const attachWorkspaceRoutes = settings.workspaceRouting === 'shared'
    ? settings.workspaceRoutingEnabled
    : !settings.setupOnly || settings.workspaceRoutingEnabled;
  if(attachWorkspaceRoutes)routes.push(
    {pattern:settings.workspaceDomain,custom_domain:true},
    {pattern:`*.${settings.workspaceDomain}/*`,zone_name:settings.zoneName}
  );
  return routes;
}
/** @param {string} [environment] @param {string} [outputPath] @param {string} [releaseId] @returns {Promise<{ settings: DeploymentSettings, config: WranglerConfig, path: string }>} */
export async function configuration(environment = 'staging', outputPath, releaseId) {
  if (!['staging','production'].includes(environment)) throw new Error('Choose staging or production');
  /** @type {DeploymentSettings} */
  const settings = settingsSchema.parse(JSON.parse(await readFile(`deployment.${environment}.json`, 'utf8')));
  if (settings.environment !== environment) throw new Error('Deployment environment does not match');
  requiredSecretNames(settings);
  const origin = new URL(settings.appOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== settings.appOrigin || origin.username || origin.password || origin.port || origin.hostname === settings.workspaceDomain || origin.hostname.endsWith(`.${settings.workspaceDomain}`)) throw new Error('Use separate HTTPS account and workspace hosts');
  if (![origin.hostname,settings.workspaceDomain].every(h=>h.endsWith(`.${settings.zoneName}`))) throw new Error('Both hosts must be inside the configured Cloudflare zone');
  if (settings.legacyAppOrigin) {
    const legacy = new URL(settings.legacyAppOrigin);
    if (legacy.protocol !== 'https:' || legacy.origin !== settings.legacyAppOrigin || legacy.port || legacy.origin === origin.origin ||
      !hostname.safeParse(legacy.hostname).success || !legacy.hostname.endsWith(`.${settings.zoneName}`) ||
      legacy.hostname === settings.workspaceDomain || legacy.hostname.endsWith(`.${settings.workspaceDomain}`)) {
      throw new Error('Use a separate HTTPS legacy account host inside the configured Cloudflare zone');
    }
  }
  if (settings.zoneName === 'example.com' || origin.hostname.includes('example.com')) throw new Error('Replace the example domain before deployment');
  /** @type {WranglerConfig} */
  const config = JSON.parse(await readFile('wrangler.jsonc','utf8'));
  config.name = `dsh-office-${environment}`; config.account_id = settings.cloudflareAccountId;
  config.services=config.services.map(service=>service.binding==='CRM'?{...service,service:`estate-crm-${environment}`,entrypoint:'CrmService'}:service);
  if(settings.setupOnly)config.services=config.services.filter(service=>service.binding!=='CRM');
  config.vars = { ...config.vars, ENVIRONMENT:environment,APP_ORIGIN:settings.appOrigin,WORKSPACE_DOMAIN:settings.workspaceDomain,WORKSPACE_ROUTING:settings.workspaceRouting,GOOGLE_LOGIN_CLIENT_ID:settings.googleLoginClientId,GOOGLE_CLIENT_ID:settings.googleClientId,MICROSOFT_CLIENT_ID:settings.microsoftClientId,MICROSOFT_TENANT:settings.microsoftTenant,MODEL_PROVIDER:settings.modelProvider,DEEPSEEK_MODEL:settings.deepseekModel,OPENROUTER_MODEL:settings.openrouterModel,SETUP_ONLY:String(settings.setupOnly),WEBSITE_PUBLIC_ORIGINS:JSON.stringify(settings.websitePublicOrigins ?? {}),WEBSITE_EDITOR_AREAS:JSON.stringify(settings.websiteEditorAreas),WEBSITE_EDITOR_PAUSED:String(settings.websiteEditorPaused),ESTATE_GUIDED_ORGANISATIONS:settings.estateGuidedOrganisations.join(','),ESTATE_VOICE_DAILY_MINUTES:String(settings.estateVoiceDailyMinutes),ESTATE_SOCIAL_VIDEO_ORGS:settings.estateSocialVideoOrganisations.join(','),ESTATE_SOCIAL_VIDEO_MUSIC:JSON.stringify(settings.estateSocialVideoMusic),ESTATE_SOCIAL_VIDEO_DAILY_GENERATIONS:String(settings.estateSocialVideoDailyGenerations),ESTATE_SOCIAL_VIDEO_DAILY_NARRATION_CHARACTERS:String(settings.estateSocialVideoDailyNarrationCharacters),SIGNUDOC_BASE_URL:settings.signudocBaseUrl,SIGNUDOC_ALLOWED_ROLES:settings.signudocAllowedRoles.join(','),OIDC_CLIENT_ID:settings.oidcClientId,OIDC_REDIRECT_URIS:settings.oidcRedirectUris.join(',') };
  if (settings.openrouterReasoningEffort === undefined) delete config.vars.OPENROUTER_REASONING_EFFORT;
  else config.vars.OPENROUTER_REASONING_EFFORT = settings.openrouterReasoningEffort;
  config.vars.LIVE_VOICE_ORGANISATIONS = settings.liveVoiceOrganisations.join(',');
  config.vars.LIVE_VOICE_SAVED_WORK = String(settings.liveVoiceSavedWork);
  if (settings.nativeIOS) {
    const { appIdentifier, organisations, appleKeyId, appleTeamId, pushKeyId, pushTeamId,
      pushEnvironment, invitationEmailFrom } = settings.nativeIOS;
    config.vars.NATIVE_IOS_APP_ID = appIdentifier;
    config.vars.NATIVE_IOS_ORGANISATIONS = organisations.join(',');
    if (appleKeyId) {
      config.vars.APPLE_LOGIN_TEAM_ID = appleTeamId ?? appIdentifier.slice(0, 10);
      config.vars.APPLE_LOGIN_CLIENT_ID = appIdentifier.slice(11);
      config.vars.APPLE_LOGIN_KEY_ID = appleKeyId;
    }
    if (pushKeyId) {
      config.vars.APPLE_PUSH_TEAM_ID = pushTeamId ?? appIdentifier.slice(0, 10);
      config.vars.APPLE_PUSH_KEY_ID = pushKeyId;
      config.vars.APPLE_PUSH_ENVIRONMENT = pushEnvironment;
    }
    if (invitationEmailFrom && appleKeyId && organisations.length && !settings.setupOnly) {
      config.vars.INVITATION_EMAIL_FROM = invitationEmailFrom;
      config.send_email = [{ name: 'INVITATION_EMAIL', allowed_sender_addresses: [invitationEmailFrom] }];
    }
  }
  if (releaseId) config.vars.RELEASE_ID = releaseId;
  if (settings.websiteMediaMaxStorageBytes === undefined) delete config.vars.WEBSITE_MEDIA_MAX_STORAGE_BYTES;
  else config.vars.WEBSITE_MEDIA_MAX_STORAGE_BYTES = String(settings.websiteMediaMaxStorageBytes);
  if (settings.legacyAppOrigin) config.vars.LEGACY_APP_ORIGIN = settings.legacyAppOrigin;
  config.d1_databases[0] = {...config.d1_databases[0],database_id:settings.databaseId,database_name:settings.databaseName};
  const filesBucket=config.r2_buckets.find(bucket=>bucket.binding==='FILES');
  if(!filesBucket)throw new Error('The FILES R2 binding is missing from wrangler.jsonc');
  filesBucket.bucket_name=settings.bucketName;
  if(settings.bucketJurisdiction!=='default')filesBucket.jurisdiction=settings.bucketJurisdiction;
  const traceBucket=config.r2_buckets.find(bucket=>bucket.binding==='TRACE_ARCHIVE');
  config.r2_buckets=config.r2_buckets.filter(bucket=>bucket.binding!=='TRACE_ARCHIVE');
  if(settings.traceBucketName){
    if(!traceBucket)throw new Error('The TRACE_ARCHIVE R2 binding is missing from wrangler.jsonc');
    config.r2_buckets.push({...traceBucket,bucket_name:settings.traceBucketName,jurisdiction:settings.traceBucketJurisdiction});
  }
  config.containers[0].max_instances=settings.maxInstances;
  // Every deployable hosted runtime enforces the reviewed browser operation
  // inventory. Staging remains the release-qualification gate; production
  // configuration must not silently rebuild the unrestricted policy variant.
  for(const container of config.containers)container.image_vars={...container.image_vars,DSH_ENABLE_BROWSER_PRODUCT_POLICY:'1'};
  const estateContainer=config.containers.find(container=>container.class_name==='EstateContainer');
  if(estateContainer)estateContainer.max_instances=settings.estateMaxInstances;
  config.secrets={required:requiredSecretNames(settings)};
  config.routes=workerRoutes(origin.hostname,settings);
  const path=outputPath ? resolve(outputPath) : resolve(`.wrangler.${environment}.json`);
  // Generated configs carry secret *names*; still write them `wx` + 0600 and
  // remove any stale default-path file first so a previous 0644 file cannot
  // linger or be clobbered silently.
  if(!outputPath)await rm(path,{force:true});
  await writeFile(path,JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:0o600});return{settings,config,path};
}
/** @param {string[]} args @param {import('node:child_process').SpawnSyncOptions} [options] */
export function command(args, options={}) {
  const node=resolve('node_modules/node/bin/node');
  const result=spawnSync(node,args,{stdio:'inherit',env:{...process.env,PATH:`${resolve('node_modules/node/bin')}:${process.env.PATH}`},...options});
  if(result.error)throw result.error;if(result.status!==0)throw new Error(`Command failed: ${args[0]} (${result.status})`);return result;
}
/** @param {string} output */
export function parseRemoteSecretNames(output) {
  let listed;try{listed=JSON.parse(output);}catch{throw new Error('Could not verify the deployed secret names; Wrangler returned an unreadable response');}
  if(!Array.isArray(listed)||listed.some(item=>!item||typeof item.name!=='string'||item.type!=='secret_text'))throw new Error('Could not verify the deployed secret names; Wrangler returned an unexpected response');
  return new Set(listed.map(item=>item.name));
}
/** @param {string} path */
export function remoteSecretNames(path) {
  const node=resolve('node_modules/node/bin/node');
  const result=spawnSync(node,['node_modules/wrangler/bin/wrangler.js','secret','list','--format','json','--config',path],{encoding:'utf8',env:{...process.env,NO_COLOR:'1',CI:'true',PATH:`${resolve('node_modules/node/bin')}:${process.env.PATH}`}});
  if(result.error)throw result.error;
  if(result.status!==0)throw new Error('Could not verify the deployed secret names. Authenticate Wrangler for the exact target account and retry');
  return parseRemoteSecretNames(result.stdout);
}
/** @param {unknown} values @param {DeploymentSettings} settings @param {boolean} [preserveRemoteSecrets] @param {Set<string>} [remoteNames] */
export function validateSecrets(values, settings, preserveRemoteSecrets=false, remoteNames=new Set()) {
  if(!values||Array.isArray(values)||typeof values!=='object')throw new Error('Secrets file must contain a JSON object');
  if(Object.keys(values).some(name=>!secretNames.includes(name)))throw new Error('Secrets file includes an unexpected key; remove it before upload');
  if(Object.entries(values).some(([,value])=>typeof value!=='string'))throw new Error('Every supplied secret value must be a string');
  const supplied=Object.fromEntries(Object.entries(values).filter(([,value])=>typeof value==='string'&&value.trim()));
  if('TOKEN_ENCRYPTION_KEYS' in supplied)parseEncryptionKeyRing(supplied.TOKEN_ENCRYPTION_KEYS);
  if('WEBSITE_EDITOR_CLIENTS' in supplied){
    let clients;try{clients=JSON.parse(supplied.WEBSITE_EDITOR_CLIENTS);}catch{throw new Error('WEBSITE_EDITOR_CLIENTS must be a valid JSON object');}
    if(!clients||Array.isArray(clients)||typeof clients!=='object'||Object.entries(clients).some(([siteId,client])=>
      !websiteIdentifier.safeParse(siteId).success||typeof client!=='string'||!/^[A-Za-z0-9_-]{43,128}$/u.test(client))||
      Object.keys(clients).some(siteId=>!(siteId in (settings.websiteEditorAreas??{})))||
      Object.keys(settings.websiteEditorAreas??{}).some(siteId=>!(siteId in clients)))throw new Error('WEBSITE_EDITOR_CLIENTS must contain one valid credential for every configured editor site');
  }
  const required=requiredSecretNames(settings);
  const available=new Set([...Object.keys(supplied),...(preserveRemoteSecrets?remoteNames:[])]);
  const missing=required.filter(name=>!available.has(name));
  if(missing.length)throw new Error(`Missing secret values: ${missing.join(', ')}`);
  return supplied;
}
/** @param {string} environment @param {DeploymentSettings} settings @param {boolean} [preserveRemoteSecrets] @param {Set<string>} [remoteNames] */
export async function secrets(environment, settings, preserveRemoteSecrets=false, remoteNames=new Set()) {
  const path=resolve(`.secrets.${environment}.json`);let source='{}';let values;
  try{source=await readFile(path,'utf8');}catch(e){if(!(e instanceof Error && 'code' in e && e.code==='ENOENT')||!preserveRemoteSecrets)throw e;}
  try{values=JSON.parse(source);}catch{throw new Error('Secrets file must contain valid JSON; values have not been printed');}
  return{path,values:validateSecrets(values,settings,preserveRemoteSecrets,remoteNames)};
}
