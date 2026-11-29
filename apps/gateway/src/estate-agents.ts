import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { estateAssistantMessageSchema, estatePropertyCategory, estateSocialVideoConfigSchema, estateSocialVideoContentSchema } from '@dsh-office/estate-agents/contracts';
import {
  socialVideoCreateInput,
  socialVideoDailyGenerationLimit,
  socialVideoEditInput,
  socialVideoEnabled,
  socialVideoFamilyOf,
  socialVideoFamilySql,
  socialVideoMusic,
  socialVideoVoices,
  socialVideoCoordinatorName,
} from './social-video.js';
import { audit, membership } from './db.js';
import { valuationLearning } from './valuation-learning.js';
import {
  crmPropertyConfirm,
  crmPropertyCreate,
  crmPropertyGet,
  crmPropertyList,
  crmPropertyUpdate,
} from './crm-property-store.js';
import { exportManifestComplete } from './estate-exports.js';
import { estateReceipt, replayEstateReceipt, writeEstateReceipt } from './estate-receipts.js';
import { modelConfigured } from './model.js';
import { registerEstateDraftMaterial } from './estate-draft-material.js';
import { registerEstateVoice } from './estate-voice.js';
import { estateWorkflow, estateWorkflowFilters, estateWorkflowMatches, estateWorkflowRows, type EstateWorkflowRow } from './estate-workflow.js';
import { boundedBody, boundedJson, decodeURIComponentHeader, hash, integerLimit, now, safeFilename, sha256Hex, privateFileResponse } from './security.js';
import type { AppBindings, Env, Principal } from './types.js';
import {
  abortSocialVideoAdmission, allowedContentTypes, assertCampaignPropertyCurrent,
  assertSocialVideoNarration, assetRowsByIds, assetView, assistantAssetSelection,
  brandVersionLoader, brandView, campaignAssetIds, campaignContent, campaignFileView,
  campaignView, canonicalJson, cleanupSocialVideoAttempt, currentProperty, enabled, enqueue,
  estateCampaignAssetIds, estateCampaignMaxBytes, estateCampaignMaxFiles,
  estateCampaignPageDefault, estateCampaignPageMaximum, estateCrops,
  estateImageSourceMaxBytes, estateJobQueueAvailable, estateJobQueueFull,
  estateJobQueueHasRoom, estateJsonMaximumBytes, estatePhotoOrder, estatePropertyListType,
  existingJobTarget, extractionResult, factsValue, feature, history, idempotentWrite,
  jobAccessChanged, jobAssetUnavailable, jobResult, jobResultStatus, jobView, json,
  mutableProperty, operationKey, ordinaryEstateJobInsert, propertyActor,
  propertyHistory, propertyInput, propertyView, socialVideoAssetSelection,
  socialVideoMusicTrack, thumbnailCacheName, thumbnailHeaders,
  thumbnailMaxBytes, thumbnailSources, validateBrandSpecification, validateListingType,
  recoverableEstateJobCondition,
  verifiedCampaignFileBytes, writeAndEnqueueJobTarget, writeOrdinaryEstateJob,
  type AssetKind, type AssetRow, type BrandAnalysisSnapshot, type BrandVersionRow,
  type CampaignFileRow, type CampaignJoinedRow, type CampaignRow,
  type ExtractionSnapshot, type HistoryQueryRow, type JobRow, type JobTargetRow,
  type JobType, type PropertyMessageRow, type PropertyRow,
} from './estate-agent-support.js';

export { estateCampaignInputBudget } from './estate-agent-support.js';
export { EstateJob, processEstateJobs } from './estate-job.js';
export { estateCampaignAssetIds, estatePropertyListType };

export const estateAgents = new Hono<AppBindings>();

/** Invoke the existing Estate Agents routes for an already-authenticated workspace principal. */
export async function estateAgentRequestForPrincipal(request:Request,env:Env,principal:Principal):Promise<Response>{
  const internal=new Hono<AppBindings>();
  internal.onError((error,c)=>{const status=error instanceof HTTPException?error.status:error instanceof z.ZodError?400:500,message=error instanceof HTTPException?error.message:error instanceof z.ZodError?'Invalid request':'The operation could not be completed. Please retry.';return c.json({error:message},status);});
  internal.use('*',async(c,next)=>{c.set('principal',principal);await next();});
  internal.route('/',estateAgents);
  return internal.fetch(request,env);
}
function estateBinaryUpload(method:string,path:string,contentType:string|undefined):boolean{
  if(method==='POST'&&path.endsWith('/assets'))return true;
  if(method==='PUT'&&/\/voice-drafts\/[^/]+\/chunks\/[^/]+$/u.test(path))return true;
  const mediaType=contentType?.split(';')[0]?.trim().toLowerCase();
  return method==='POST'&&/\/properties\/[^/]+\/voice-notes$/u.test(path)&&mediaType!=='application/json';
}
async function assertEstateCommandBodySize(request:Request,maximum:number):Promise<void>{
  if(Number(request.headers.get('content-length')??0)>maximum)throw new HTTPException(413,{message:'File or response is too large'});
  const reader=(request.clone().body as ReadableStream<Uint8Array>|null)?.getReader();
  if(!reader)return;
  let size=0;
  try{
    while(true){
      const{value,done}=await reader.read();
      if(done)return;
      size+=value.length;
      if(size>maximum){
        // Awaiting cancellation of one tee branch can wait forever for the
        // untouched request branch, which is deliberately abandoned on 413.
        reader.cancel().catch(()=>undefined);
        throw new HTTPException(413,{message:'File or response is too large'});
      }
    }
  }finally{reader.releaseLock();}
}
estateAgents.use('*',async(c,next)=>{
  if(!['GET','HEAD'].includes(c.req.method)&&!estateBinaryUpload(c.req.method,c.req.path,c.req.header('content-type'))){
    // Request.json() parses bytes independently of their declared media type, so
    // apply the JSON command limit by route rather than trusting Content-Type.
    await assertEstateCommandBodySize(c.req.raw,256*1024);
  }
  await next();
});
async function uploadSignature(request: Request): Promise<Uint8Array> {
  // Request bodies are byte streams; Workers' merged body type loses the chunk type.
  const reader = (request.clone().body as ReadableStream<Uint8Array> | null)?.getReader();
  const signature = new Uint8Array(4096);
  if (!reader) return signature.subarray(0, 0);
  let offset = 0;
  try {
    while (offset < signature.length) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new TypeError('Upload body did not contain bytes');
      const chunk = value.subarray(0, signature.length - offset);
      signature.set(chunk, offset);
      offset += chunk.length;
    }
    return signature.subarray(0, offset);
  } finally {
    // A tee branch's cancellation can wait for the original request to be consumed.
    reader.cancel().catch(() => {});
  }
}
estateAgents.use('*',async(c,next)=>{if(c.req.method==='POST'&&c.req.path.endsWith('/assets')){const raw=(c.req.header('content-type')??'application/octet-stream').split(';')[0]!.toLowerCase(),filename=decodeURIComponentHeader(c.req.header('x-filename'),'filename').toLowerCase(),extension=filename.split('.').pop()??'',kind=c.req.header('x-asset-kind')??'';if(raw==='application/octet-stream'&&(kind!=='font'||!['ttf','otf','woff','woff2'].includes(extension)))throw new HTTPException(415,{message:'Unknown binary files are not supported'});const expected:Record<string,string[]>= {pdf:['application/pdf'],docx:['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],png:['image/png'],jpg:['image/jpeg'],jpeg:['image/jpeg'],svg:['image/svg+xml'],ttf:['font/ttf','application/octet-stream','application/font-sfnt'],otf:['font/otf','application/octet-stream','application/font-sfnt'],woff:['font/woff','application/octet-stream'],woff2:['font/woff2','application/octet-stream']};if(!expected[extension]?.includes(raw))throw new HTTPException(415,{message:'The filename and file type do not match a supported format'});const bytes=await uploadSignature(c.req.raw),ascii=new TextDecoder().decode(bytes.subarray(0,4096)).trimStart(),magic=extension==='pdf'?ascii.startsWith('%PDF-'):extension==='docx'?bytes[0]===0x50&&bytes[1]===0x4b:extension==='png'?bytes[0]===0x89&&bytes[1]===0x50&&bytes[2]===0x4e&&bytes[3]===0x47:['jpg','jpeg'].includes(extension)?bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff:extension==='svg'?/^(?:<\?(?:xml)[^>]*>\s*|<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(ascii):extension==='ttf'?String.fromCharCode(...bytes.subarray(0,4))==='\x00\x01\x00\x00'||String.fromCharCode(...bytes.subarray(0,4))==='true':extension==='otf'?String.fromCharCode(...bytes.subarray(0,4))==='OTTO':extension==='woff'?String.fromCharCode(...bytes.subarray(0,4))==='wOFF':extension==='woff2'?String.fromCharCode(...bytes.subarray(0,4))==='wOF2':false;if(!magic)throw new HTTPException(415,{message:'The file contents do not match the declared format'});}await next();});

estateAgents.route('/valuations/learning', valuationLearning);

estateAgents.get('/status',async c=>{ const p=c.get('principal');const role=await membership(c.env,p);const active=await c.env.DB.prepare("SELECT id FROM estate_brand_versions WHERE organisation_id=? AND status='active'").bind(p.organisationId).first<{id:string}>();return c.json({enabled:await feature(c.env,p.organisationId!),role,activeBrandId:active?.id??null,visionConfigured:Boolean(c.env.OPENROUTER_API_KEY),copyConfigured:modelConfigured(c.env),runtimeConfigured:Boolean(c.env.ESTATE_JOBS&&c.env.ESTATE_CONTAINERS),photoOptimisationConfigured:Boolean(c.env.ESTATE_IMAGES)}); });
estateAgents.post('/enable',async c=>{ const p=c.get('principal');await membership(c.env,p,['owner','admin']);if(!c.env.OPENROUTER_API_KEY||!modelConfigured(c.env)||!c.env.ESTATE_JOBS||!c.env.ESTATE_CONTAINERS)throw new HTTPException(503,{message:'Configure visual analysis, copy generation and the estate runtime before enabling this plugin'});await c.env.DB.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,1,?,?) ON CONFLICT(organisation_id) DO UPDATE SET enabled=1,enabled_at=excluded.enabled_at,enabled_by=excluded.enabled_by').bind(p.organisationId,now(),p.userId).run();await audit(c.env,'estate.enabled','success',p,'estate-agents');return c.json({enabled:true}); });
estateAgents.post('/disable',async c=>{const p=c.get('principal');await membership(c.env,p,['owner','admin']);const org=p.organisationId!,ts=now(),running=await c.env.DB.prepare("SELECT job.id,CASE WHEN job.type='campaign_render' AND json_extract(campaign.content_json,'$.kind')='social_video' THEN 1 ELSE 0 END AS social_video FROM estate_jobs job LEFT JOIN estate_campaigns campaign ON campaign.id=job.target_id AND campaign.organisation_id=job.organisation_id WHERE job.organisation_id=? AND job.status IN ('queued','retry','running')").bind(org).all<{id:string;social_video:number}>();await c.env.DB.batch([c.env.DB.prepare('UPDATE estate_settings SET enabled=0 WHERE organisation_id=?').bind(org),c.env.DB.prepare("UPDATE estate_brand_versions SET status='failed' WHERE organisation_id=? AND status='analysing' AND EXISTS(SELECT 1 FROM estate_jobs job WHERE job.id=estate_brand_versions.analysis_job_id AND job.organisation_id=? AND job.type='brand_analysis' AND job.status IN ('queued','retry','running'))").bind(org,org),c.env.DB.prepare("UPDATE estate_campaigns SET status='failed' WHERE organisation_id=? AND status='generating' AND EXISTS(SELECT 1 FROM estate_jobs job WHERE job.target_id=estate_campaigns.id AND job.organisation_id=? AND job.type='campaign_render' AND job.status IN ('queued','retry','running'))").bind(org,org),c.env.DB.prepare("UPDATE estate_jobs SET status='cancelled',error='Cancelled because Estate Agents was disabled.',finished_at=?,updated_at=? WHERE organisation_id=? AND status IN ('queued','retry','running')").bind(ts,ts,org)]);await Promise.allSettled(running.results.map(job=>job.social_video?cleanupSocialVideoAttempt(c.env,org,job.id):c.env.ESTATE_CONTAINERS.getByName(job.id).cancel()));await audit(c.env,'estate.disabled','success',p,'estate-agents');return c.json({enabled:false,preserved:true});});

estateAgents.get('/properties', async c => {
  const principal=c.get('principal'),org = await enabled(c.env, principal),actor=propertyActor(principal,org);
  const type = estatePropertyListType.optional().parse(c.req.query('type') || undefined);
  const category = estatePropertyCategory.optional().parse(c.req.query('category') || undefined);
  const status = z.enum(['draft','facts_confirmed','campaign_ready','approved','archived']).optional().parse(c.req.query('status') || undefined);
  const query = z.string().trim().max(200).parse(c.req.query('q') ?? '');
  const limit = z.coerce.number().int().min(1).max(200).parse(c.req.query('limit') ?? 50);
  let after = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u).optional().parse(c.req.query('after'));
  const workflowFilter = c.req.query('workflow') || undefined;
  if (workflowFilter && !estateWorkflowFilters.has(workflowFilter)) throw new HTTPException(400, { message: 'Invalid workflow filter' });
  const filtered:PropertyRow[]=[],workflows=new Map<string,EstateWorkflowRow>();
  const visited = new Set<string>();
  // CRM filters canonical facts before paging. Only local workflow filters need
  // progressive scanning; return a continuation after bounded work, even if empty.
  for(let page=0;page<(workflowFilter?5:1)&&filtered.length<limit;page+=1){
    if(after)visited.add(after);
    const remaining=limit-filtered.length;
    const result=await crmPropertyList(c.env,actor,{query:query||undefined,type,category,status,after,limit:remaining});
    if(result.properties.length>remaining||(result.next&&visited.has(result.next)))throw new HTTPException(502,{message:'The CRM returned an invalid property page.'});
    const pageWorkflows=await estateWorkflowRows(c.env,org,result.properties);
    for(const property of result.properties){
      const workflow=pageWorkflows.get(property.id)!;
      if(estateWorkflowMatches(workflowFilter,workflow)){filtered.push(property);workflows.set(property.id,workflow);}
    }
    after=result.next??undefined;
    if(!after)break;
  }
  const ids=JSON.stringify(filtered.map(property=>property.id));
  const covers=filtered.length?await c.env.DB.prepare(`SELECT asset.id,asset.property_id FROM estate_assets asset WHERE asset.organisation_id=?
    AND property_id IN (SELECT value FROM json_each(?)) AND ${thumbnailSources}
    AND asset.deleted_at IS NULL AND asset.delete_requested_at IS NULL ORDER BY asset.created_at,asset.id`)
    .bind(org,ids,c.env.ESTATE_IMAGES?estateImageSourceMaxBytes:0).all<{id:string;property_id:string}>():{results:[]};
  const coverByProperty=new Map<string,string>();for(const cover of covers.results)if(!coverByProperty.has(cover.property_id))coverByProperty.set(cover.property_id,cover.id);
  return c.json({ properties: filtered.map(property => {
    const cover=coverByProperty.get(property.id);
    // Use a fresh browser cache key for thumbnails previously served with a week-long lifetime.
    return {...propertyView(property),workflow:estateWorkflow(workflows.get(property.id)!),...(cover?{coverPhotoUrl:`/api/estate-agents/properties/${property.id}/assets/${cover}/thumbnail?v=2`}:{})};
  }), next: after??null });
});
estateAgents.post('/properties',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),input=propertyInput.parse(await boundedJson(c.req.raw,estateJsonMaximumBytes));
  const isAuction=input.isAuction??false;
  validateListingType(input.marketingType,isAuction);
  const row=await crmPropertyCreate(c.env,propertyActor(p,org),{...input,idempotencyKey:operationKey(c)});
  await propertyHistory(c.env,p,'property.created',row);
  return c.json({property:propertyView(row)},201);
});
estateAgents.get('/properties/:id',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),id=c.req.param('id'),property=await crmPropertyGet(c.env,propertyActor(p,org),id,{includeArchiveState:true});
  const campaignLimit=z.coerce.number().int().min(1).max(estateCampaignPageMaximum).parse(c.req.query('campaignLimit')??estateCampaignPageDefault);
  const campaignBeforeVersion=c.req.query('campaignBeforeVersion')===undefined?undefined:z.coerce.number().int().positive().parse(c.req.query('campaignBeforeVersion'));
  const workflow=(await estateWorkflowRows(c.env,org,[property])).get(id)!;
  const recoverableJobs=()=>c.env.DB.prepare(`
    SELECT job.*
    FROM estate_jobs job
    WHERE job.organisation_id=?
      AND (
        (job.type IN ('property_extraction','property_assistant','property_transcription') AND job.target_id=?)
        OR (
          job.type='campaign_render'
          AND EXISTS(
            SELECT 1 FROM estate_campaigns campaign
            WHERE campaign.id=job.target_id
              AND campaign.organisation_id=?
              AND campaign.property_id=?
          )
        )
      )
      AND ${recoverableEstateJobCondition}
    ORDER BY job.created_at DESC,job.rowid DESC
    LIMIT 100
  `).bind(org,id,org,id).all<JobRow>();
  const campaignConditions=['campaign.organisation_id=?','campaign.property_id=?'],campaignBindings:Array<string|number>=[org,id];
  // Family filtering happens before pagination so one campaign family can never
  // crowd the other out of a page.
  const campaignFamilyFilter=z.enum(['marketing_pack','social_video']).optional().parse(c.req.query('campaignFamily')||undefined);
  if(campaignFamilyFilter)campaignConditions.push(socialVideoFamilySql('campaign',campaignFamilyFilter));
  if(campaignBeforeVersion!==undefined){campaignConditions.push('campaign.version<?');campaignBindings.push(campaignBeforeVersion);}
  const campaignRows=await c.env.DB.prepare(`SELECT campaign.*,brand.status AS brand_status FROM estate_campaigns campaign JOIN estate_brand_versions brand ON brand.id=campaign.brand_version_id AND brand.organisation_id=campaign.organisation_id WHERE ${campaignConditions.join(' AND ')} ORDER BY campaign.version DESC LIMIT ?`).bind(...campaignBindings,campaignLimit+1).all<CampaignJoinedRow>();
  const campaignHasMore=campaignRows.results.length>campaignLimit,campaigns=campaignRows.results.slice(0,campaignLimit),campaignIds=campaigns.map(campaign=>campaign.id);
  const campaignFiles:Promise<{results:CampaignFileRow[]}>=campaignIds.length
    ?c.env.DB.prepare(`SELECT f.id,f.campaign_id,f.kind,f.filename,f.content_type,f.bytes,f.digest FROM estate_campaign_files f WHERE f.organisation_id=? AND f.campaign_id IN (${campaignIds.map(()=>'?').join(',')}) ORDER BY f.created_at`).bind(org,...campaignIds).all<CampaignFileRow>()
    :Promise.resolve({results:[]});
  const [assets,files,events,messages,jobs,suggestionJob]=await Promise.all([
    c.env.DB.prepare('SELECT id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at,deleted_at,delete_requested_at,is_generated,generated_by_job_id FROM estate_assets WHERE organisation_id=? AND property_id=? AND deleted_at IS NULL AND delete_requested_at IS NULL ORDER BY created_at').bind(org,id).all<AssetRow>(),
    campaignFiles,
    c.env.DB.prepare('SELECT action,target_id AS targetId,metadata_json,created_at AS createdAt,actor_user_id AS actorUserId FROM estate_history WHERE organisation_id=? AND property_id=? ORDER BY created_at DESC LIMIT 200').bind(org,id).all<HistoryQueryRow>(),
    c.env.DB.prepare('SELECT id,user_id,role,content,job_id,created_at FROM estate_property_messages WHERE organisation_id=? AND property_id=? ORDER BY created_at DESC LIMIT 100').bind(org,id).all<PropertyMessageRow>(),
    recoverableJobs(),
    property.fact_suggestions_job_id?c.env.DB.prepare("SELECT result_json FROM estate_jobs WHERE id=? AND organisation_id=? AND type='property_extraction' AND status='succeeded'").bind(property.fact_suggestions_job_id,org).first<{result_json:string|null}>():null,
  ]);
  const filesByCampaign=new Map<string,CampaignFileRow[]>();for(const file of files.results){const current=filesByCampaign.get(file.campaign_id)??[];current.push(file);filesByCampaign.set(file.campaign_id,current);}
  const campaignViews=campaigns.map(campaign=>{const current={...campaign,current_property_revision:property.revision,current_property_status:property.status,facts_status:property.facts_status};return{...campaignView(current),files:(filesByCampaign.get(campaign.id)??[]).map(file=>campaignFileView(campaign,file))};});
  const factConflicts=extractionResult.safeParse(json<unknown>(suggestionJob?.result_json,null));
  return c.json({property:{...propertyView(property,factConflicts.success?factConflicts.data.conflicts:[]),workflow:estateWorkflow(workflow)},assets:assets.results.map(assetView),campaigns:campaignViews,campaignPage:{limit:campaignLimit,hasMore:campaignHasMore,nextCursor:campaignHasMore?campaigns.at(-1)!.version:null},jobs:jobs.results.map(jobView),messages:[...messages.results].reverse(),history:events.results.map(event=>({action:event.action,targetId:event.targetId,metadata:json(event.metadata_json,{}),createdAt:event.createdAt,actorUserId:event.actorUserId}))});
});
estateAgents.patch('/properties/:id',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),input=mutableProperty.parse(await boundedJson(c.req.raw,estateJsonMaximumBytes)),id=c.req.param('id'),idempotencyKey=operationKey(c);
  const current=await crmPropertyGet(c.env,propertyActor(p,org),id);
  const values={category:input.category===undefined?current.category:input.category,marketingType:input.marketingType??current.marketing_type,isAuction:input.isAuction??(current.is_auction===1),address:input.address??current.address,price:input.price===undefined?current.price:input.price,priceQualifier:input.priceQualifier===undefined?current.price_qualifier:input.priceQualifier,bedrooms:input.bedrooms===undefined?current.bedrooms:input.bedrooms,bathrooms:input.bathrooms===undefined?current.bathrooms:input.bathrooms,facts:input.facts??json(current.facts_json,{})};
  validateListingType(values.marketingType,values.isAuction);
  const {revision,...changes}=input;
  const row=await crmPropertyUpdate(c.env,propertyActor(p,org),{id,expectedRevision:revision,changes,idempotencyKey});
  await propertyHistory(c.env,p,'property.updated',row);
  return c.json({property:propertyView(row)});
});
estateAgents.post('/properties/:id/facts/confirm',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),id=c.req.param('id');
  const input=z.object({revision:z.number().int().positive(),facts:factsValue}).strict().parse(await boundedJson(c.req.raw,estateJsonMaximumBytes));
  const row=await crmPropertyConfirm(c.env,propertyActor(p,org),{id,expectedRevision:input.revision,facts:input.facts,idempotencyKey:operationKey(c)});
  await propertyHistory(c.env,p,'property.facts_confirmed',row);
  return c.json({property:propertyView(row)});
});
async function upload(c:Context<AppBindings>,owner:'property'|'brand'){
  const p=c.get('principal'),env=c.env,org=await enabled(env,p),propertyId=owner==='property'?(c.req.param('id')??null):null;
  if(owner==='property'&&!propertyId)throw new HTTPException(400,{message:'Property ID is required'});
  if(propertyId)await currentProperty(env,propertyActor(p,org),propertyId);
  const filename=safeFilename(decodeURIComponentHeader(c.req.header('x-filename'),'filename'));
  const contentType=(c.req.header('content-type')??'application/octet-stream').split(';')[0]!.trim().toLowerCase();
  if(!allowedContentTypes.has(contentType))throw new HTTPException(415,{message:'Use PDF, DOCX, PNG, JPEG, SVG or a standard font file'});
  const kind=(c.req.header('x-asset-kind')??(owner==='brand'?'brand':'other')) as AssetKind;
  const valid:AssetKind[]=owner==='brand'?['brand','font','logo','guideline','example','other']:['photo','floor_plan','ber','particulars','other'];
  if(!valid.includes(kind))throw new HTTPException(400,{message:'Invalid asset kind'});
  const bytes=await boundedBody(c.req.raw,integerLimit(env.MAX_FILE_BYTES,52428800,52428800));
  if(!bytes.length)throw new HTTPException(400,{message:'The file is empty'});
  const sha=await sha256Hex(bytes);
  const load=(id:string)=>env.DB.prepare('SELECT * FROM estate_assets WHERE id=? AND organisation_id=? AND deleted_at IS NULL AND delete_requested_at IS NULL').bind(id,org).first<AssetRow>();
  const receipt=owner==='property'
    ? await estateReceipt(c.req.raw,p,`property.upload:${c.req.param('id')}`,{filename,contentType,kind,sha})
    : undefined;
  const replay=await replayEstateReceipt(env,receipt,load);
  if(replay)return c.json({asset:assetView(replay)},201);
  let brandId:string|null=null;
  if(owner==='brand'){
    const latest=await env.DB.prepare("SELECT * FROM estate_brand_versions WHERE organisation_id=? AND status IN ('draft','analysing','failed') ORDER BY version DESC LIMIT 1").bind(org).first<BrandVersionRow>();
    if(latest)brandId=latest.id;
    else{brandId=crypto.randomUUID();await env.DB.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES(?,?,(SELECT COALESCE(MAX(version),0)+1 FROM estate_brand_versions WHERE organisation_id=?),'draft',?,?)").bind(brandId,org,org,p.userId,now()).run();}
  }
  const id=crypto.randomUUID(),key=`estate/${org}/${owner}/${owner==='property'?propertyId:brandId}/${id}`;
  await env.FILES.put(key,bytes,{httpMetadata:{contentType}});
  const write=env.DB.prepare('INSERT INTO estate_assets(id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at,deleted_at,is_generated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,0) RETURNING *').bind(id,org,propertyId,brandId,kind,filename,contentType,key,bytes.length,sha,p.userId,now());
  let result;
  try{
    result=await writeEstateReceipt(env,receipt,id,write,load);
  }catch(error){
    // A failed response can follow a committed upload. Retain its bytes unless D1 confirms there is no metadata.
    const existing=await env.DB.prepare('SELECT id FROM estate_assets WHERE id=? AND organisation_id=?').bind(id,org).first().catch(()=>undefined);
    if(existing===null){
      try{await env.FILES.delete(key);}catch{try{await env.DB.prepare('INSERT OR IGNORE INTO estate_storage_deletions(storage_key,organisation_id,bytes,created_at) VALUES(?,?,?,?)').bind(key,org,bytes.length,now()).run();}catch(queueError){console.warn(JSON.stringify({event:'estate_storage_cleanup_queue_failed',organisationId:org,category:queueError instanceof Error?queueError.name:'Unknown'}));}}
    }
    throw error;
  }
  if(result.replayed)await env.FILES.delete(key).catch(async ()=>{
    await env.DB.prepare('INSERT OR IGNORE INTO estate_storage_deletions(storage_key,organisation_id,bytes,created_at) VALUES(?,?,?,?)').bind(key,org,bytes.length,now()).run();
  });
  else await history(env,p,'asset.uploaded',id,propertyId,{kind,filename});
  const {row}=result;
  if(!row)throw new Error('Asset insert did not return a row');
  return c.json({asset:assetView(row)},201);
}
estateAgents.post('/properties/:id/assets',c=>upload(c,'property'));
estateAgents.post('/brand/assets',c=>upload(c,'brand'));
estateAgents.get('/properties/:id/assets/:assetId/thumbnail', async c => {
  const principal=c.get('principal'),org = await enabled(c.env, principal),propertyId = c.req.param('id'), assetId = c.req.param('assetId');
  await currentProperty(c.env,propertyActor(principal,org),propertyId);
  const images = c.env.ESTATE_IMAGES;
  if (!images) throw new HTTPException(503, { message: 'Property thumbnails are unavailable' });
  const asset = await c.env.DB.prepare(`
    SELECT asset.storage_key, asset.digest FROM estate_assets asset
    WHERE asset.id=? AND asset.organisation_id=? AND asset.property_id=? AND ${thumbnailSources}
      AND asset.deleted_at IS NULL AND asset.delete_requested_at IS NULL
  `).bind(assetId, org, propertyId, estateImageSourceMaxBytes).first<{ storage_key: string; digest: string }>();
  if (!asset) throw new HTTPException(404, { message: 'Property thumbnail not found' });

  // This named edge cache is only consulted after checking the current agency and source asset.
  const cache = typeof caches === 'undefined' ? undefined : await caches.open(thumbnailCacheName).catch(() => undefined);
  const cachePath = [org, propertyId, assetId, asset.digest].map(encodeURIComponent).join('/');
  const cacheKey = new Request(new URL(`/_estate-thumbnail-cache/${cachePath}`, c.env.APP_ORIGIN));
  const cached = await cache?.match(cacheKey).catch(() => undefined);
  if (cached) return new Response(cached.body, { headers: thumbnailHeaders });

  const original = await c.env.FILES.get(asset.storage_key);
  if (!original) throw new HTTPException(503, { message: 'Property asset could not be restored' });
  if (original.size > estateImageSourceMaxBytes) {
    await original.body.cancel();
    throw new HTTPException(404, { message: 'Property thumbnail not found' });
  }
  try {
    const thumbnail = await images.input(original.body as ReadableStream<Uint8Array>)
      .transform({ width: 768, height: 768, fit: 'scale-down' })
      .output({ format: 'image/webp', quality: 75, anim: false });
    const response = thumbnail.response();
    if (!response.ok || thumbnail.contentType() !== 'image/webp') {
      await response.body?.cancel();
      throw new Error('Invalid property thumbnail');
    }
    const bytes = await boundedBody(response, thumbnailMaxBytes);
    if (!bytes.length) throw new Error('Empty property thumbnail');
    await cache?.put(cacheKey, new Response(bytes, {
      headers: { 'content-type': 'image/webp', 'cache-control': 'max-age=604800' },
    })).catch(() => undefined);
    return new Response(bytes, { headers: thumbnailHeaders });
  } catch {
    throw new HTTPException(503, { message: 'Property thumbnail could not be generated' });
  }
});
estateAgents.get('/properties/:id/assets/:assetId',async c=>{const p=c.get('principal'),org=await enabled(c.env,p),propertyId=c.req.param('id');await currentProperty(c.env,propertyActor(p,org),propertyId);const row=await c.env.DB.prepare('SELECT * FROM estate_assets WHERE id=? AND organisation_id=? AND property_id=? AND deleted_at IS NULL AND delete_requested_at IS NULL').bind(c.req.param('assetId'),org,propertyId).first<AssetRow>();if(!row)throw new HTTPException(404,{message:'Property asset not found'});const object=await c.env.FILES.get(row.storage_key);if(!object)throw new HTTPException(503,{message:'Property asset could not be restored'});return privateFileResponse(object.body,row,'attachment');});
estateAgents.delete('/properties/:id/assets/:assetId',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),assetId=c.req.param('assetId'),propertyId=c.req.param('id'),ts=now();
  await currentProperty(c.env,propertyActor(p,org),propertyId);
  const pending=await c.env.DB.prepare('SELECT * FROM estate_assets WHERE id=? AND organisation_id=? AND property_id=? AND deleted_at IS NULL AND delete_requested_at IS NOT NULL').bind(assetId,org,propertyId).first<AssetRow>();
  if(pending)return c.json({ok:true,pending:true},202);
  const row=await c.env.DB.prepare(`
    UPDATE estate_assets SET delete_requested_at=?
    WHERE id=? AND organisation_id=? AND property_id=?
      AND deleted_at IS NULL AND delete_requested_at IS NULL
      AND NOT EXISTS(
        SELECT 1 FROM estate_jobs job
        JOIN json_each(job.snapshot_json,'$.assetIds') input ON input.value=estate_assets.id
        WHERE job.organisation_id=estate_assets.organisation_id
          AND job.status IN ('queued','retry','running')
      )
    RETURNING *
  `).bind(ts,assetId,org,propertyId).first<AssetRow>();
  if(!row){
    const current=await c.env.DB.prepare('SELECT delete_requested_at FROM estate_assets WHERE id=? AND organisation_id=? AND property_id=? AND deleted_at IS NULL').bind(assetId,org,propertyId).first<{delete_requested_at:number|null}>();
    if(current?.delete_requested_at!==null&&current?.delete_requested_at!==undefined)return c.json({ok:true,pending:true},202);
    if(current)throw new HTTPException(409,{message:'Wait for the property job using this asset to finish, or cancel it first'});
    throw new HTTPException(404,{message:'Asset not found'});
  }
  let deletionPending=false;
  try{await c.env.FILES.delete(row.storage_key);await c.env.DB.prepare('UPDATE estate_assets SET deleted_at=? WHERE id=? AND organisation_id=? AND delete_requested_at=?').bind(ts,row.id,org,ts).run();}catch{deletionPending=true;}
  await history(c.env,p,'asset.deleted',row.id,row.property_id,{pending:deletionPending});
  return c.json({ok:true,pending:deletionPending},deletionPending?202:200);
});
estateAgents.get('/brand/assets/:assetId',async c=>{const p=c.get('principal'),org=await enabled(c.env,p);const row=await c.env.DB.prepare('SELECT * FROM estate_assets WHERE id=? AND organisation_id=? AND brand_version_id IS NOT NULL AND deleted_at IS NULL AND delete_requested_at IS NULL').bind(c.req.param('assetId'),org).first<AssetRow>();if(!row)throw new HTTPException(404,{message:'Brand asset not found'});const object=await c.env.FILES.get(row.storage_key);if(!object)throw new HTTPException(503,{message:'Brand asset could not be restored'});return privateFileResponse(object.body,row,'attachment');});
estateAgents.get('/brand/:brandId/previews/:assetId',async c=>{const p=c.get('principal'),org=await enabled(c.env,p);const row=await c.env.DB.prepare("SELECT * FROM estate_assets WHERE id=? AND organisation_id=? AND brand_version_id=? AND is_generated=1 AND kind='example' AND deleted_at IS NULL AND delete_requested_at IS NULL AND content_type IN ('image/png','image/jpeg','application/pdf')").bind(c.req.param('assetId'),org,c.req.param('brandId')).first<AssetRow>();if(!row)throw new HTTPException(404,{message:'Brand preview not found'});const object=await c.env.FILES.get(row.storage_key);if(!object)throw new HTTPException(503,{message:'Brand preview could not be restored'});return privateFileResponse(object.body,row,'inline');});
estateAgents.post('/properties/:id/extract', async c => {
  const p = c.get('principal'), org = await enabled(c.env, p), propertyId = c.req.param('id');
  const input = z.object({
    revision: z.number().int().positive(),
    assetIds: z.array(z.uuid()).max(100).optional(),
    idempotencyKey: z.string().min(8).max(200).optional(),
  }).strict().parse(await boundedJson(c.req.raw,estateJsonMaximumBytes));
  const fingerprint = await hash(JSON.stringify(['property.extract', propertyId, input]));
  const matches = (job: JobRow) => job.actor_user_id === p.userId && job.target_id === propertyId
    && json<{ fingerprint?: string }>(job.snapshot_json, {}).fingerprint === fingerprint;
  const reply = (job: JobRow) => c.json({ job: { id: job.id, status: job.status, result: json<unknown>(job.result_json, null) } }, job.status === 'succeeded' ? 200 : 202);
  const property=await currentProperty(c.env,propertyActor(p,org),propertyId,input.revision);
  if (input.idempotencyKey) {
    const prior = await c.env.DB.prepare("SELECT * FROM estate_jobs WHERE organisation_id=? AND type='property_extraction' AND idempotency_key=?")
      .bind(org, input.idempotencyKey).first<JobRow>();
    if (prior) {
      if (!matches(prior)) throw new HTTPException(409, { message: 'This retry belongs to a different document check.' });
      return reply(prior);
    }
  }
  const available = await c.env.DB.prepare(`
    SELECT asset.* FROM estate_assets asset WHERE organisation_id=? AND property_id=?
    AND deleted_at IS NULL AND delete_requested_at IS NULL AND kind NOT IN ('photo','voice_note')
    AND (kind<>'transcript' OR EXISTS(
      SELECT 1 FROM estate_transcripts current JOIN estate_assets source ON source.id=current.source_asset_id
      WHERE current.document_asset_id=asset.id AND current.organisation_id=asset.organisation_id
      AND source.deleted_at IS NULL AND source.delete_requested_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM estate_transcripts newer WHERE newer.source_asset_id=current.source_asset_id AND newer.revision>current.revision)
    ))
    ORDER BY asset.created_at,asset.id
  `).bind(org, propertyId).all<AssetRow>();
  const selected = input.assetIds?.length
    ? available.results.filter(asset => input.assetIds!.includes(asset.id))
    : available.results.filter(asset => asset.kind !== 'transcript');
  if (!selected.length || input.assetIds && selected.length !== new Set(input.assetIds).size) {
    throw new HTTPException(400, { message: 'Choose available property documents for extraction' });
  }
  if (selected.reduce((sum, asset) => sum + asset.bytes, 0) > estateCampaignMaxBytes) {
    throw new HTTPException(413, { message: 'Selected documents exceed the 20 MB processing limit. Choose fewer files.' });
  }
  const jobId = crypto.randomUUID(), ts = now();
  const snapshot = { fingerprint, property: propertyView(property), assetIds: selected.map(asset => asset.id) };
  const insert = ordinaryEstateJobInsert(c.env, { id: jobId, organisationId: org, actor: p.userId,
    type: 'property_extraction', target: propertyId, key: input.idempotencyKey, snapshot, timestamp: ts });
  const raced = await idempotentWrite(() => writeOrdinaryEstateJob(c.env, insert),
    c.env, org, 'property_extraction', input.idempotencyKey, matches);
  if (raced) return reply(raced);
  await enqueue(c.env, jobId);
  return c.json({ job: { id: jobId, status: 'queued' } }, 202);
});
estateAgents.post('/properties/:id/assistant',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),propertyId=c.req.param('id'),input=z.object({message:estateAssistantMessageSchema,threadId:z.string().max(100).optional(),assetIds:z.array(z.uuid()).max(estateCampaignMaxFiles).optional(),idempotencyKey:z.string().min(8).max(200).optional()}).strict().parse(await boundedJson(c.req.raw,estateJsonMaximumBytes));
  const fingerprint=await hash(JSON.stringify(['property.assistant',propertyId,input.message,input.threadId??null,input.assetIds??null]));
  const matches=(job:JobRow)=>job.actor_user_id===p.userId&&job.target_id===propertyId&&json<{fingerprint?:string}>(job.snapshot_json,{}).fingerprint===fingerprint;
  const property=await currentProperty(c.env,propertyActor(p,org),propertyId);
  if(input.idempotencyKey){const prior=await c.env.DB.prepare('SELECT * FROM estate_jobs WHERE organisation_id=? AND type=? AND idempotency_key=?').bind(org,'property_assistant',input.idempotencyKey).first<JobRow>();if(prior){if(!matches(prior))throw new HTTPException(409,{message:'This idempotency key belongs to a different request'});const message=await c.env.DB.prepare("SELECT id,role,content,job_id AS jobId,created_at AS createdAt FROM estate_property_messages WHERE job_id=? AND role='user'").bind(prior.id).first();const priorSnapshot=json<Record<string,unknown>>(prior.snapshot_json,{});return c.json({message,sourceSelection:priorSnapshot.sourceSelection,job:{id:prior.id,status:prior.status,result:json(prior.result_json,null)}},prior.status==='succeeded'?200:202);}}
  const [messages,selection]=await Promise.all([c.env.DB.prepare('SELECT role,content FROM estate_property_messages WHERE organisation_id=? AND property_id=? ORDER BY created_at DESC LIMIT 20').bind(org,propertyId).all(),assistantAssetSelection(c.env,org,propertyId,input.assetIds)]),jobId=crypto.randomUUID(),messageId=crypto.randomUUID(),ts=now(),snapshot={fingerprint,property:propertyView(property),assetIds:selection.assets.map(asset=>asset.id),sourceSelection:selection.sourceSelection,message:input.message,history:[...messages.results].reverse(),threadId:input.threadId??propertyId};
  const insert = ordinaryEstateJobInsert(c.env, { id: jobId, organisationId: org, actor: p.userId,
    type: 'property_assistant', target: propertyId, key: input.idempotencyKey, snapshot, timestamp: ts });
  const message = c.env.DB.prepare(`INSERT INTO estate_property_messages SELECT ?,?,?,?,?,?,?,?
    WHERE EXISTS(SELECT 1 FROM estate_jobs WHERE id=?)`)
    .bind(messageId, org, propertyId, p.userId, 'user', input.message, jobId, ts, jobId);
  const raced = await idempotentWrite(() => writeOrdinaryEstateJob(c.env, insert, [message]), c.env, org,
    'property_assistant', input.idempotencyKey, matches, 'This idempotency key belongs to a different request');
  if(raced){const message=await c.env.DB.prepare("SELECT id,role,content,job_id AS jobId,created_at AS createdAt FROM estate_property_messages WHERE job_id=? AND role='user'").bind(raced.id).first();const priorSnapshot=json<Record<string,unknown>>(raced.snapshot_json,{});return c.json({message,sourceSelection:priorSnapshot.sourceSelection,job:{id:raced.id,status:raced.status,result:json(raced.result_json,null)}},raced.status==='succeeded'?200:202);}
  await enqueue(c.env,jobId);return c.json({message:{id:messageId,role:'user',content:input.message,jobId},sourceSelection:selection.sourceSelection,job:{id:jobId,status:'queued'}},202);
});

estateAgents.get('/brand',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p);
  const recoverableJobs=c.env.DB.prepare(`
    SELECT job.*
    FROM estate_jobs job
    WHERE job.organisation_id=?
      AND job.type='brand_analysis'
      AND EXISTS(
        SELECT 1 FROM estate_brand_versions brand
        WHERE brand.id=job.target_id AND brand.organisation_id=?
      )
      AND ${recoverableEstateJobCondition}
    ORDER BY job.created_at DESC,job.rowid DESC
    LIMIT 50
  `).bind(org,org).all<JobRow>();
  const [versions,assets,jobs]=await Promise.all([
    c.env.DB.prepare('SELECT * FROM estate_brand_versions WHERE organisation_id=? ORDER BY version DESC').bind(org).all<BrandVersionRow>(),
    c.env.DB.prepare('SELECT * FROM estate_assets WHERE organisation_id=? AND brand_version_id IS NOT NULL AND deleted_at IS NULL AND delete_requested_at IS NULL ORDER BY created_at').bind(org).all<AssetRow>(),
    recoverableJobs,
  ]);
  const versionRows=versions.results,active=versionRows.find(version=>version.status==='active');
  const preview=(asset:AssetRow)=>({...assetView(asset),previewUrl:`/api/estate-agents/brand/${asset.brand_version_id}/previews/${asset.id}`});
  const versionById=new Map(versionRows.map(version=>[version.id,version]));
  const current=(asset:AssetRow,version:BrandVersionRow)=>asset.brand_version_id===version.id
    && asset.is_generated===1
    && version.analysis_job_id!==null
    && asset.generated_by_job_id===version.analysis_job_id;
  const isCurrent=(asset:AssetRow)=>{ const version=asset.brand_version_id?versionById.get(asset.brand_version_id):undefined; return version!==undefined && current(asset,version); };
  const visibleGenerated=assets.results.filter(isCurrent);
  return c.json({
    versions:versionRows.map(version=>({
      ...brandView(version!),
      previews:assets.results.filter(asset=>current(asset,version)&&asset.kind==='example').map(preview),
      specificationFiles:assets.results.filter(asset=>current(asset,version)&&asset.kind==='generated_spec').map(assetView),
    })),
    assets:assets.results.filter(asset=>asset.is_generated===0).map(assetView),
    previews:visibleGenerated.filter(asset=>asset.kind==='example').map(preview),
    jobs:jobs.results.map(jobView),
    activeBrandId:active?.id??null,
  });
});
estateAgents.post('/brand/analyse',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),input=z.object({assetIds:z.array(z.uuid()).min(1).max(100),idempotencyKey:z.string().min(8).max(200).optional()}).strict().parse(await boundedJson(c.req.raw,estateJsonMaximumBytes));
  const assetIds=[...new Set(input.assetIds)].sort(),accepts=(job:JobRow)=>JSON.stringify([...json<BrandAnalysisSnapshot>(job.snapshot_json,{}).assetIds??[]].sort())===JSON.stringify(assetIds);
  const targetOptions={env:c.env,organisationId:org,type:'brand_analysis' as const,key:input.idempotencyKey,loadTarget:brandVersionLoader(c.env,org),accept:(job:JobRow)=>accepts(job),conflictMessage:'This idempotency key belongs to another brand analysis'};
  const assets=await assetRowsByIds<AssetRow>(c.env,org,assetIds,'*','brand_version_id IS NOT NULL AND deleted_at IS NULL AND delete_requested_at IS NULL AND is_generated=0');
  if(assets.length!==assetIds.length)throw new HTTPException(400,{message:'One or more brand source assets are unavailable'});
  if(assets.reduce((sum,asset)=>sum+asset.bytes,0)>estateCampaignMaxBytes)throw new HTTPException(413,{message:'Selected brand assets exceed the 20 MB processing limit; optimise or select fewer files'});
  const existing=await existingJobTarget(targetOptions);
  if(existing)return c.json({version:brandView(existing.target),job:jobResult(existing.job)},jobResultStatus(existing.job));
  const versionId=crypto.randomUUID(),jobId=crypto.randomUUID(),ts=now(),snapshot={versionId,assetIds};
  const insert = ordinaryEstateJobInsert(c.env, { id: jobId, organisationId: org, actor: p.userId,
    type: 'brand_analysis', target: versionId, key: input.idempotencyKey, snapshot, timestamp: ts });
  const version = c.env.DB.prepare(`INSERT INTO estate_brand_versions(id,organisation_id,version,status,source_asset_ids,created_by,created_at,analysis_job_id)
    SELECT ?,?,(SELECT COALESCE(MAX(version),0)+1 FROM estate_brand_versions WHERE organisation_id=?),'analysing',?,?,?,?
    WHERE EXISTS(SELECT 1 FROM estate_jobs WHERE id=?)`).bind(versionId,org,org,JSON.stringify(assetIds),p.userId,ts,jobId,jobId);
  const result=await writeAndEnqueueJobTarget({...targetOptions,jobId,targetId:versionId,write:()=>writeOrdinaryEstateJob(c.env,insert,[version]),missingWriteMessage:'The brand analysis inputs changed. Refresh and try again.'});
  return c.json({version:brandView(result.target),job:jobResult(result.job)},jobResultStatus(result.job));
});
estateAgents.patch('/brand/:id',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),sourceBrandId=c.req.param('id');await membership(c.env,p,['owner','admin']);const input=z.object({revision:z.number().int().positive(),humanSpecification:z.string().min(1).max(100000),specification:z.record(z.string(),z.unknown()),idempotencyKey:z.string().min(8).max(200).optional()}).strict().parse(await boundedJson(c.req.raw,estateJsonMaximumBytes));if(!validateBrandSpecification(input.specification))throw new HTTPException(400,{message:'The design specification does not match the supported schema'});
  const editFingerprint=await hash(JSON.stringify(canonicalJson(['brand.edit',sourceBrandId,input.revision,input.humanSpecification,input.specification])));
  const accepts=(prior:JobRow)=>{
    const snapshot=json<BrandAnalysisSnapshot>(prior.snapshot_json,{});
    if(prior.actor_user_id!==p.userId||snapshot.sourceBrandId!==sourceBrandId)return false;
    return snapshot.editFingerprint===editFingerprint;
  };
  const targetOptions={env:c.env,organisationId:org,type:'brand_analysis' as const,key:input.idempotencyKey,loadTarget:brandVersionLoader(c.env,org),accept:(job:JobRow)=>accepts(job),conflictMessage:'This idempotency key belongs to another brand revision'};
  const existing=await existingJobTarget(targetOptions);
  if(existing)return c.json({version:brandView(existing.target),job:jobResult(existing.job)},jobResultStatus(existing.job));
  const current=await c.env.DB.prepare('SELECT * FROM estate_brand_versions WHERE id=? AND organisation_id=?').bind(sourceBrandId,org).first<BrandVersionRow>();if(!current||current.revision!==input.revision)throw new HTTPException(409,{message:'This brand proposal changed. Refresh and try again.'});let versionId=current.id;const jobId=crypto.randomUUID(),ts=now(),assets=json<string[]>(current.source_asset_ids,[]),snapshot={versionId,sourceBrandId,assetIds:assets,editFingerprint,previewOnly:true},statements:D1PreparedStatement[]=[],verifyJobWritten=['draft','failed'].includes(current.status);
  if(verifyJobWritten){
    statements.push(c.env.DB.prepare(`INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,idempotency_key,snapshot_json,created_at,updated_at)
      SELECT ?,?,?, 'brand_analysis',target.id,'queued',?,?,?,? FROM estate_brand_versions target
      WHERE target.id=? AND target.organisation_id=? AND target.revision=? AND target.status IN ('draft','failed')
      AND NOT EXISTS(SELECT 1 FROM estate_jobs active WHERE active.organisation_id=target.organisation_id AND active.type='brand_analysis' AND active.target_id=target.id AND active.status IN ('queued','retry','running'))
      AND ${estateJobQueueHasRoom('target.organisation_id')}`)
      .bind(jobId,org,p.userId,input.idempotencyKey??null,JSON.stringify(snapshot),ts,ts,versionId,org,input.revision));
    statements.push(c.env.DB.prepare("UPDATE estate_brand_versions SET status='analysing',human_specification=?,specification_json=?,analysis_job_id=?,revision=revision+1 WHERE id=? AND organisation_id=? AND revision=? AND status IN ('draft','failed') AND EXISTS(SELECT 1 FROM estate_jobs WHERE id=? AND target_id=estate_brand_versions.id)").bind(input.humanSpecification,JSON.stringify(input.specification),jobId,versionId,org,input.revision,jobId));
  }else{
    versionId=crypto.randomUUID();snapshot.versionId=versionId;
    statements.push(ordinaryEstateJobInsert(c.env, { id: jobId, organisationId: org, actor: p.userId,
      type: 'brand_analysis', target: versionId, key: input.idempotencyKey, snapshot, timestamp: ts }));
    statements.push(c.env.DB.prepare(`INSERT INTO estate_brand_versions(id,organisation_id,version,status,source_asset_ids,human_specification,specification_json,created_by,created_at,analysis_job_id)
      SELECT ?,?,(SELECT COALESCE(MAX(version),0)+1 FROM estate_brand_versions WHERE organisation_id=?),'analysing',?,?,?,?,?,?
      WHERE EXISTS(SELECT 1 FROM estate_jobs WHERE id=?)`).bind(versionId,org,org,current.source_asset_ids,input.humanSpecification,JSON.stringify(input.specification),p.userId,ts,jobId,jobId));
  }
  const write = async () => {
    const [result] = await c.env.DB.batch(statements);
    if (!result?.meta.changes && (!verifyJobWritten || !await estateJobQueueAvailable(c.env, org))) throw estateJobQueueFull();
  };
  const result=await writeAndEnqueueJobTarget({...targetOptions,jobId,targetId:versionId,write,missingWriteMessage:'This brand proposal changed. Refresh and try again.',verifyJobWritten});
  return c.json({version:brandView(result.target),job:jobResult(result.job)},jobResultStatus(result.job));
});
estateAgents.post('/brand/:id/activate',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p);
  await membership(c.env,p,['owner','admin']);
  const {revision}=z.object({revision:z.number().int().positive()}).strict().parse(await boundedJson(c.req.raw,estateJsonMaximumBytes));
  const id=c.req.param('id'),ts=now();
  const target=await c.env.DB.prepare(
    "SELECT * FROM estate_brand_versions WHERE id=? AND organisation_id=? AND revision=? AND status='draft' AND specification_json IS NOT NULL"
  ).bind(id,org,revision).first<BrandVersionRow>();
  if(!target||!target.analysis_job_id||!validateBrandSpecification(json(target.specification_json,null))){
    throw new HTTPException(409,{message:'This brand version cannot be activated. Refresh and try again.'});
  }
  const previews=await c.env.DB.prepare(`
    SELECT filename,kind,content_type AS contentType FROM estate_assets
    WHERE organisation_id=?
      AND brand_version_id=?
      AND generated_by_job_id=?
      AND is_generated=1
      AND kind='example'
      AND deleted_at IS NULL
      AND delete_requested_at IS NULL
  `).bind(org,id,target.analysis_job_id).all<{filename:string;kind:string;contentType:string}>();
  const manifest=previews.results.map(preview=>({...preview,kind:'brand-preview'}));
  if(!exportManifestComplete(manifest,'brand')){
    throw new HTTPException(409,{message:'Generate and review all sample outputs before activating this brand'});
  }
  const validTarget="EXISTS(SELECT 1 FROM estate_brand_versions target WHERE target.id=? AND target.organisation_id=? AND target.revision=? AND target.status='draft' AND target.analysis_job_id=?)";
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE estate_brand_versions SET status='superseded',revision=revision+1 WHERE organisation_id=? AND status='active' AND ${validTarget}`).bind(org,id,org,revision,target.analysis_job_id),
    c.env.DB.prepare("UPDATE estate_brand_versions SET status='active',revision=revision+1,activated_by=?,activated_at=? WHERE id=? AND organisation_id=? AND revision=? AND status='draft' AND analysis_job_id=?").bind(p.userId,ts,id,org,revision,target.analysis_job_id),
    c.env.DB.prepare("UPDATE estate_settings SET active_brand_id=? WHERE organisation_id=? AND EXISTS(SELECT 1 FROM estate_brand_versions WHERE id=? AND organisation_id=? AND status='active' AND analysis_job_id=? AND activated_by=? AND activated_at=?)").bind(id,org,id,org,target.analysis_job_id,p.userId,ts),
  ]);
  const activated=await c.env.DB.prepare("SELECT id FROM estate_brand_versions WHERE id=? AND organisation_id=? AND status='active' AND analysis_job_id=? AND activated_by=? AND activated_at=?").bind(id,org,target.analysis_job_id,p.userId,ts).first();
  if(!activated)throw new HTTPException(409,{message:'This brand version changed before activation. Refresh and try again.'});
  await audit(c.env,'estate.brand.activated','success',p,id);
  return c.json({activeBrandId:id});
});

estateAgents.post('/properties/:id/campaigns',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),input=z.object({revision:z.number().int().positive(),assetIds:estateCampaignAssetIds,idempotencyKey:z.string().min(8).max(200).optional()}).strict().parse(await boundedJson(c.req.raw,estateJsonMaximumBytes)),propertyId=c.req.param('id');
  const fingerprint=await hash(JSON.stringify(['campaign.create',propertyId,input]));
  const matches=(job:JobRow)=>job.actor_user_id===p.userId&&json<{fingerprint?:string}>(job.snapshot_json,{}).fingerprint===fingerprint;
  const prop=await currentProperty(c.env,propertyActor(p,org),propertyId,input.revision,true);
  const loadCampaign=(id:string)=>c.env.DB.prepare('SELECT * FROM estate_campaigns WHERE id=? AND organisation_id=?').bind(id,org).first<CampaignRow>();
  const targetOptions={env:c.env,organisationId:org,type:'campaign_render' as const,key:input.idempotencyKey,loadTarget:loadCampaign,accept:(job:JobRow,campaign:CampaignRow)=>matches(job)&&campaign.property_id===propertyId,conflictMessage:'This idempotency key belongs to another property'};
  const existing=await existingJobTarget(targetOptions);
  if(existing)return c.json({campaign:campaignView(existing.target),job:jobResult(existing.job)},jobResultStatus(existing.job));
  const brand=await c.env.DB.prepare("SELECT * FROM estate_brand_versions WHERE organisation_id=? AND status='active'").bind(org).first<BrandVersionRow>();if(!brand)throw new HTTPException(409,{message:'An agency administrator must activate the brand specification first'});
  const selection=await campaignAssetIds(c.env,org,propertyId,brand,input.assetIds),campaignId=crypto.randomUUID(),jobId=crypto.randomUUID(),ts=now(),snapshot={fingerprint,property:propertyView(prop),brand:brandView(brand),assetIds:selection.assetIds};
  const insert = ordinaryEstateJobInsert(c.env, { id: jobId, organisationId: org, actor: p.userId,
    type: 'campaign_render', target: campaignId, key: input.idempotencyKey, snapshot, timestamp: ts });
  const campaign = c.env.DB.prepare(`INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,asset_ids,created_by,created_at,updated_by,updated_at)
    SELECT ?,?,?,?,(SELECT COALESCE(MAX(version),0)+1 FROM estate_campaigns WHERE organisation_id=? AND property_id=?),?,'generating',?,?,?,?,?
    WHERE EXISTS(SELECT 1 FROM estate_jobs WHERE id=?)`).bind(campaignId,org,propertyId,brand.id,org,propertyId,prop.revision,JSON.stringify(selection.propertyAssetIds),p.userId,ts,p.userId,ts,jobId);
  const result=await writeAndEnqueueJobTarget({...targetOptions,jobId,targetId:campaignId,write:()=>writeOrdinaryEstateJob(c.env,insert,[campaign]),missingWriteMessage:'The campaign inputs changed. Refresh and try again.'});
  return c.json({campaign:campaignView(result.target),job:jobResult(result.job)},jobResultStatus(result.job));
});
estateAgents.get('/campaigns/:id',async c=>{const p=c.get('principal'),org=await enabled(c.env,p),id=c.req.param('id'),campaign=await c.env.DB.prepare('SELECT campaign.*,brand.status AS brand_status FROM estate_campaigns campaign JOIN estate_brand_versions brand ON brand.id=campaign.brand_version_id AND brand.organisation_id=campaign.organisation_id WHERE campaign.id=? AND campaign.organisation_id=?').bind(id,org).first<CampaignJoinedRow>();if(!campaign)throw new HTTPException(404,{message:'Campaign not found'});const property=await crmPropertyGet(c.env,propertyActor(p,org),campaign.property_id);const current={...campaign,current_property_revision:property.revision,current_property_status:property.status,facts_status:property.facts_status};const files=await c.env.DB.prepare('SELECT id,campaign_id,kind,filename,content_type,bytes,digest FROM estate_campaign_files WHERE campaign_id=? AND organisation_id=? ORDER BY created_at').bind(id,org).all<CampaignFileRow>();return c.json({campaign:{...campaignView(current),files:files.results.map(file=>campaignFileView(campaign,file))}});});
estateAgents.get('/jobs/:id',async c=>{const p=c.get('principal'),org=await enabled(c.env,p);const row=await c.env.DB.prepare('SELECT id,type,target_id,status,attempts,error,result_json,created_at,started_at,finished_at FROM estate_jobs WHERE id=? AND organisation_id=?').bind(c.req.param('id'),org).first<JobRow>();if(!row)throw new HTTPException(404,{message:'Job not found'});const job=jobView(row) as ReturnType<typeof jobView>&{progress?:{stage:string;duration:number|null}};if(row.type==='campaign_render'){const video=await c.env.DB.prepare("SELECT json_extract(content_json,'$.kind') AS kind FROM estate_campaigns WHERE id=? AND organisation_id=?").bind(row.target_id,org).first<{kind:string|null}>();if(video?.kind==='social_video'){const coordinator=c.env.ESTATE_JOBS.getByName(socialVideoCoordinatorName(org)) as unknown as {svJobProgress?:(input:{jobId:string})=>Promise<{stage:string;duration:number|null;attempt:number;updatedAt:number}|null>};const progress=coordinator.svJobProgress?await coordinator.svJobProgress({jobId:row.id}).catch(()=>null):null;const active=['queued','retry','running'].includes(row.status);if(row.status==='succeeded')job.progress={stage:'ready',duration:null};else if(active&&progress&&progress.attempt===row.attempts)job.progress={stage:progress.stage,duration:progress.duration};else if(active)job.progress={stage:'queued',duration:null};}}return c.json({job});});
estateAgents.post('/jobs/:id/cancel',async c=>{const p=c.get('principal'),org=await enabled(c.env,p),id=c.req.param('id'),ts=now(),row=await c.env.DB.prepare("SELECT id,type,target_id FROM estate_jobs WHERE id=? AND organisation_id=? AND status IN ('queued','retry','running')").bind(id,org).first<JobTargetRow>();if(!row)return c.json({cancelled:false});await c.env.DB.batch([...(row.type==='brand_analysis'?[c.env.DB.prepare("UPDATE estate_brand_versions SET status='failed' WHERE id=? AND organisation_id=? AND status='analysing' AND analysis_job_id=? AND EXISTS(SELECT 1 FROM estate_jobs WHERE id=? AND organisation_id=? AND status IN ('queued','retry','running'))").bind(row.target_id,org,id,id,org)]:[]),...(row.type==='campaign_render'?[c.env.DB.prepare("UPDATE estate_campaigns SET status='failed' WHERE id=? AND organisation_id=? AND status='generating' AND EXISTS(SELECT 1 FROM estate_jobs WHERE id=? AND organisation_id=? AND target_id=estate_campaigns.id AND status IN ('queued','retry','running'))").bind(row.target_id,org,id,org)]:[]),c.env.DB.prepare("UPDATE estate_jobs SET status='cancelled',error='Cancelled by user.',finished_at=?,updated_at=? WHERE id=? AND organisation_id=? AND status IN ('queued','retry','running')").bind(ts,ts,id,org)]);const cancelled=await c.env.DB.prepare("SELECT id FROM estate_jobs WHERE id=? AND organisation_id=? AND status='cancelled' AND updated_at=?").bind(id,org,ts).first();
  if(cancelled){
    // Cancellation revokes the lease and reclaims provisional video uploads.
    const video=await c.env.DB.prepare("SELECT json_extract(campaign.content_json,'$.kind') AS kind FROM estate_campaigns campaign WHERE campaign.id=? AND campaign.organisation_id=?").bind(row.target_id,org).first<{kind:string|null}>();
    if(row.type==='campaign_render'&&video?.kind==='social_video'){
      await cleanupSocialVideoAttempt(c.env,org,id);
    }else await Promise.allSettled([c.env.ESTATE_CONTAINERS.getByName(id).cancel()]);
  }
  return c.json({cancelled:Boolean(cancelled)});});
estateAgents.post('/jobs/:id/retry',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),id=c.req.param('id');
  const existing=await c.env.DB.prepare('SELECT * FROM estate_jobs WHERE organisation_id=? AND retry_of=?').bind(org,id).first<JobRow>();
  if(existing)return c.json({job:{id:existing.id,status:existing.status,retryOf:id}},existing.status==='succeeded'?200:202);
  const prior=await c.env.DB.prepare("SELECT * FROM estate_jobs WHERE id=? AND organisation_id=? AND status='failed'").bind(id,org).first<JobRow>();
  if(!prior)throw new HTTPException(409,{message:'Only a failed job can be retried'});
  if(prior.type==='campaign_render'){
    const campaign=await c.env.DB.prepare('SELECT property_id,property_revision FROM estate_campaigns WHERE id=? AND organisation_id=?').bind(prior.target_id,org).first<Pick<CampaignRow,'property_id'|'property_revision'>>();
    if(!campaign)throw new HTTPException(409,{message:'The campaign is no longer available.'});
    await assertCampaignPropertyCurrent(c.env,propertyActor(p,org),campaign);
  }else if(prior.type==='property_extraction'){
    const revision=Number(json<ExtractionSnapshot>(prior.snapshot_json,{}).property?.revision);
    await currentProperty(c.env,propertyActor(p,org),prior.target_id,revision);
  }
  const newId=crypto.randomUUID(),ts=now();
  const retryTargets: Partial<Record<JobType,string>> = {
    brand_analysis: "EXISTS(SELECT 1 FROM estate_brand_versions target WHERE target.id=estate_jobs.target_id AND target.organisation_id=estate_jobs.organisation_id AND target.status='failed' AND target.analysis_job_id=estate_jobs.id)",
    campaign_render: `EXISTS(
      SELECT 1 FROM estate_campaigns target
      JOIN estate_brand_versions brand ON brand.id=target.brand_version_id AND brand.organisation_id=target.organisation_id
      WHERE target.id=estate_jobs.target_id AND target.organisation_id=estate_jobs.organisation_id AND target.status='failed'
        AND brand.status='active'
    )`,
    property_extraction: '1=1',
  };
  const targetGuard=retryTargets[prior.type]??'1=1';
  const ordinary = prior.type !== 'property_transcription'
    && !(prior.type === 'campaign_render' && json<Record<string, unknown>>(prior.snapshot_json, {}).mode === 'social_video');
  const queueGuard = ordinary ? `AND ${estateJobQueueHasRoom('estate_jobs.organisation_id')}` : '';
  try{
    await c.env.DB.batch([
      c.env.DB.prepare(`INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at,retry_of)
        SELECT ?,organisation_id,?,type,target_id,'queued',snapshot_json,?,?,id FROM estate_jobs
        WHERE id=? AND organisation_id=? AND status='failed' AND ${targetGuard}
        ${queueGuard}
        AND NOT EXISTS(SELECT 1 FROM estate_jobs successor WHERE successor.retry_of=estate_jobs.id)`)
        .bind(newId,p.userId,ts,ts,id,org),
      ...(prior.type==='brand_analysis'?[c.env.DB.prepare("UPDATE estate_brand_versions SET status='analysing',analysis_job_id=? WHERE id=? AND organisation_id=? AND status='failed' AND analysis_job_id=? AND EXISTS(SELECT 1 FROM estate_jobs WHERE id=? AND retry_of=?)").bind(newId,prior.target_id,org,id,newId,id)]:[]),
      ...(prior.type==='campaign_render'?[c.env.DB.prepare("UPDATE estate_campaigns SET status='generating' WHERE id=? AND organisation_id=? AND status='failed' AND EXISTS(SELECT 1 FROM estate_jobs WHERE id=? AND retry_of=?)").bind(prior.target_id,org,newId,id)]:[]),
    ]);
  }catch(error){
    const raced=await c.env.DB.prepare('SELECT * FROM estate_jobs WHERE organisation_id=? AND retry_of=?').bind(org,id).first<JobRow>();
    if(!raced){if(jobAccessChanged(error))throw new HTTPException(409,{message:'Estate Agents access changed before the retry was queued. Refresh and try again.'});if(jobAssetUnavailable(error))throw new HTTPException(409,{message:'A snapshotted asset is no longer available. Start a new job with the current files.'});throw error;}
    return c.json({job:{id:raced.id,status:raced.status,retryOf:id}},raced.status==='succeeded'?200:202);
  }
  const queued=await c.env.DB.prepare('SELECT id,status FROM estate_jobs WHERE organisation_id=? AND retry_of=?').bind(org,id).first<{id:string;status:string}>();
  if(!queued && ordinary && !await estateJobQueueAvailable(c.env, org))throw estateJobQueueFull();
  if(!queued)throw new HTTPException(409,{message:'The inputs for this job changed. Start a new check or preview with the current details.'});
  if(queued.id===newId)await enqueue(c.env,newId);
  return c.json({job:{...queued,retryOf:id}},queued.status==='succeeded'?200:202);
});
estateAgents.patch('/campaigns/:id',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),input=z.object({revision:z.number().int().positive(),content:campaignContent.optional(),photoOrder:estatePhotoOrder.optional(),crops:estateCrops.optional(),assetIds:estateCampaignAssetIds,useActiveBrand:z.boolean().optional(),idempotencyKey:z.string().min(8).max(200).optional(),video:socialVideoEditInput.optional()}).strict().parse(await boundedJson(c.req.raw,estateJsonMaximumBytes)),sourceId=c.req.param('id');
  const fingerprint=await hash(JSON.stringify(['campaign.update',sourceId,input]));
  const matches=(job:JobRow)=>job.actor_user_id===p.userId&&json<{fingerprint?:string}>(job.snapshot_json,{}).fingerprint===fingerprint;
  const loadCampaign=(id:string)=>c.env.DB.prepare('SELECT * FROM estate_campaigns WHERE id=? AND organisation_id=?').bind(id,org).first<CampaignRow>();
  const sourcePropertyId=async()=>(await c.env.DB.prepare('SELECT property_id FROM estate_campaigns WHERE id=? AND organisation_id=?').bind(sourceId,org).first<{property_id:string}>())?.property_id;
  const targetOptions={env:c.env,organisationId:org,type:'campaign_render' as const,key:input.idempotencyKey,loadTarget:loadCampaign,accept:async(job:JobRow,campaign:CampaignRow)=>matches(job)&&campaign.property_id===await sourcePropertyId(),conflictMessage:'This idempotency key belongs to another campaign'};
  const existing=await existingJobTarget(targetOptions);
  if(existing)return c.json({campaign:campaignView(existing.target),job:jobResult(existing.job)},jobResultStatus(existing.job));
  const source=await c.env.DB.prepare("SELECT c.*,b.status AS brand_status FROM estate_campaigns c JOIN estate_brand_versions b ON b.id=c.brand_version_id WHERE c.id=? AND c.organisation_id=?").bind(sourceId,org).first<CampaignJoinedRow>();if(!source)throw new HTTPException(404,{message:'Campaign not found'});if(source.revision!==input.revision||(!input.useActiveBrand&&source.brand_status!=='active'))throw new HTTPException(409,{message:'This campaign or its brand changed. Refresh and try again.'});
  const sourceFamily=socialVideoFamilyOf(source.content_json);
  if(sourceFamily==='unsupported')throw new HTTPException(422,{message:'This campaign uses an unsupported content type. Regenerate it.'});
  if(sourceFamily==='social_video'&&(input.content||input.photoOrder||input.crops))throw new HTTPException(400,{message:'Use the social video editor fields for social video campaigns'});
  if(sourceFamily==='marketing_pack'&&input.video)throw new HTTPException(400,{message:'Social video editor fields do not apply to ordinary marketing packs'});
  const [property,brand]=await Promise.all([currentProperty(c.env,propertyActor(p,org),source.property_id,undefined,true),input.useActiveBrand?c.env.DB.prepare("SELECT * FROM estate_brand_versions WHERE organisation_id=? AND status='active'").bind(org).first<BrandVersionRow>():c.env.DB.prepare("SELECT * FROM estate_brand_versions WHERE id=? AND organisation_id=? AND status='active'").bind(source.brand_version_id,org).first<BrandVersionRow>()]);if(!brand)throw new HTTPException(409,{message:'The current property facts or active brand changed. Refresh and try again.'});
  if(sourceFamily==='social_video'){
    if(!input.video&&!input.assetIds)throw new HTTPException(400,{message:'Provide social video edits or a photograph selection'});
    if(!socialVideoEnabled(c.env,org))throw new HTTPException(404,{message:'Social video is not available for this agency'});
    const previous=estateSocialVideoContentSchema.safeParse(json<unknown>(source.content_json,{}));
    if(!previous.success)throw new HTTPException(409,{message:'Wait for this social video to finish generating before editing it'});
    const edit=input.video;
    const music=edit?.musicId!==undefined?{id:socialVideoMusicTrack(c.env,edit.musicId).id,catalogueVersion:socialVideoMusic(c.env).schemaVersion}:previous.data.music;
    const narration=edit?.narration!==undefined?assertSocialVideoNarration(c.env,edit.narration):previous.data.narration;
    const videos={...previous.data.videos};
    if(edit?.videos)for(const[key,plan]of Object.entries(edit.videos)){
      const duration=Number(key)as 30|60;
      if(!previous.data.durations.includes(duration))throw new HTTPException(400,{message:'Video plans may be edited only for requested durations'});
      videos[key as '30'|'60']={scenes:plan.scenes,script:plan.script};
    }
    const content=estateSocialVideoContentSchema.parse({...previous.data,music,narration,videos,previousCampaignId:sourceId});
    const selection=await socialVideoAssetSelection(c.env,org,source.property_id,brand,input.assetIds??json<string[]>(source.asset_ids,[]));
    const selectedPhotos=new Set(selection.photoAssetIds);
    for(const plan of Object.values(content.videos))if(plan.scenes.some(scene=>!selectedPhotos.has(scene.assetId)))throw new HTTPException(400,{message:'Scene photographs may reference only selected property photos'});
    const editTrack=socialVideoMusicTrack(c.env,content.music.id);
    const campaignId=crypto.randomUUID(),jobId=crypto.randomUUID(),ts=now(),snapshot={mode:'social_video',fingerprint,property:propertyView(property),brand:brandView(brand),assetIds:selection.assetIds,socialVideo:{config:content,music:{...content.music,excerptOffsetSeconds:{'30':editTrack.excerpts['30'].offsetSeconds,'60':editTrack.excerpts['60'].offsetSeconds},sha256:editTrack.sha256,bytes:editTrack.bytes},sources:selection.sources},sourceCampaignId:sourceId};
    const admitted=await c.env.ESTATE_JOBS.getByName(socialVideoCoordinatorName(org)).svAdmit({organisationId:org,jobId,dailyGenerationLimit:socialVideoDailyGenerationLimit(c.env)});
    if(!admitted.ok)throw new HTTPException(409,{message:admitted.reason==='daily-limit'?'The daily social video generation limit was reached for this agency. Try again tomorrow.':'A social video generation is already in progress for this agency.'});
    let videoResult;
    try{
      videoResult=await writeAndEnqueueJobTarget({...targetOptions,jobId,targetId:campaignId,write:()=>c.env.DB.batch([
        c.env.DB.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,content_json,asset_ids,created_by,created_at,updated_by,updated_at) VALUES(?,?,?,?,(SELECT COALESCE(MAX(version),0)+1 FROM estate_campaigns WHERE organisation_id=? AND property_id=?),?,'generating',?,?,?,?,?,?)").bind(campaignId,org,source.property_id,brand.id,org,source.property_id,property.revision,JSON.stringify(content),JSON.stringify(selection.photoAssetIds),p.userId,ts,p.userId,ts),
        c.env.DB.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,idempotency_key,snapshot_json,created_at,updated_at) VALUES(?,?,?,?,?,'queued',?,?,?,?)").bind(jobId,org,p.userId,'campaign_render',campaignId,input.idempotencyKey??null,JSON.stringify(snapshot),ts,ts),
        c.env.DB.prepare('INSERT INTO estate_history(id,organisation_id,property_id,actor_user_id,action,target_id,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?)').bind(crypto.randomUUID(),org,source.property_id,p.userId,'social_video.revision_created',campaignId,JSON.stringify({sourceCampaignId:sourceId,brandVersionId:brand.id,useActiveBrand:Boolean(input.useActiveBrand)}),ts),
      ]),missingWriteMessage:'This campaign changed. Refresh and try again.'});
    }catch(error){
      await abortSocialVideoAdmission(c.env,org,jobId);
      throw error;
    }
    if(videoResult.reused)await abortSocialVideoAdmission(c.env,org,jobId);
    return c.json({campaign:campaignView(videoResult.target),job:jobResult(videoResult.job)},jobResultStatus(videoResult.job));
  }
  const selection=await campaignAssetIds(c.env,org,source.property_id,brand,input.assetIds??json<string[]>(source.asset_ids,[]));
  const previousCopy=json<unknown>(source.content_json,null);
  const emptyCopy=previousCopy===null||(typeof previousCopy==='object'&&!Array.isArray(previousCopy)&&Object.keys(previousCopy).length===0);
  const savedCopy=emptyCopy?undefined:campaignContent.safeParse(previousCopy);
  const mayReuseCopy=source.property_revision===property.revision;
  if(!input.content&&mayReuseCopy&&savedCopy&&!savedCopy.success)throw new HTTPException(409,{message:'Edit the retained campaign copy before rendering it again.'});
  const content=input.content??(mayReuseCopy?savedCopy?.data:undefined);
  const selectedPhotos=new Set(selection.photoAssetIds);
  if(input.photoOrder?.some(id=>!selectedPhotos.has(id))||input.crops&&Object.keys(input.crops).some(id=>!selectedPhotos.has(id)))throw new HTTPException(400,{message:'Photograph order and crops may reference only selected property photos'});
  const storedCrops=estateCrops.safeParse(json<unknown>(source.crops_json,{})),photoOrder=(input.photoOrder??[...new Set(json<string[]>(source.photo_order_json,[]))]).filter(id=>selectedPhotos.has(id)),crops=Object.fromEntries(Object.entries(input.crops??(storedCrops.success?storedCrops.data:{})).filter(([id])=>selectedPhotos.has(id)));
  const campaignId=crypto.randomUUID(),jobId=crypto.randomUUID(),ts=now(),snapshot={fingerprint,property:propertyView(property),brand:brandView(brand),assetIds:selection.assetIds,contentOverride:content,photoOrder,crops,sourceCampaignId:sourceId};
  const insert = ordinaryEstateJobInsert(c.env, { id: jobId, organisationId: org, actor: p.userId,
    type: 'campaign_render', target: campaignId, key: input.idempotencyKey, snapshot, timestamp: ts });
  const campaign = c.env.DB.prepare(`INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,content_json,photo_order_json,crops_json,asset_ids,created_by,created_at,updated_by,updated_at)
    SELECT ?,?,?,?,(SELECT COALESCE(MAX(version),0)+1 FROM estate_campaigns WHERE organisation_id=? AND property_id=?),?,'generating',?,?,?,?,?,?,?,?
    WHERE EXISTS(SELECT 1 FROM estate_jobs WHERE id=?)`).bind(campaignId,org,source.property_id,brand.id,org,source.property_id,property.revision,JSON.stringify(content??{}),JSON.stringify(photoOrder),JSON.stringify(crops),JSON.stringify(selection.propertyAssetIds),p.userId,ts,p.userId,ts,jobId);
  const revisions = c.env.DB.prepare(`INSERT INTO estate_history SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM estate_jobs WHERE id=?)`)
    .bind(crypto.randomUUID(),org,source.property_id,p.userId,'campaign.revision_created',campaignId,JSON.stringify({sourceCampaignId:sourceId,brandVersionId:brand.id,useActiveBrand:Boolean(input.useActiveBrand)}),ts,jobId);
  const result=await writeAndEnqueueJobTarget({...targetOptions,jobId,targetId:campaignId,write:()=>writeOrdinaryEstateJob(c.env,insert,[campaign,revisions]),missingWriteMessage:'This campaign changed. Refresh and try again.'});
  return c.json({campaign:campaignView(result.target),job:jobResult(result.job)},jobResultStatus(result.job));
});
estateAgents.post('/campaigns/:id/approve',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),{revision}=z.object({revision:z.number().int().positive()}).strict().parse(await boundedJson(c.req.raw,estateJsonMaximumBytes)),id=c.req.param('id'),ts=now();
  const current=await c.env.DB.prepare("SELECT c.*,b.status AS brand_status FROM estate_campaigns c JOIN estate_brand_versions b ON b.id=c.brand_version_id WHERE c.id=? AND c.organisation_id=?").bind(id,org).first<CampaignJoinedRow>();
  if(!current)throw new HTTPException(404,{message:'Campaign not found'});
  const campaignFamily=socialVideoFamilyOf(current.content_json);
  if(campaignFamily==='unsupported')throw new HTTPException(422,{message:'This campaign uses an unsupported content type. Regenerate it.'});
  const property=await currentProperty(c.env,propertyActor(p,org),current.property_id,current.property_revision,true);
  const currentView={...current,current_property_revision:property.revision,current_property_status:property.status,facts_status:property.facts_status};
  if(current.status==='approved'&&current.revision===revision+1&&current.approved_by===p.userId)return c.json({campaign:campaignView(currentView)});
  if(current.revision!==revision||current.status!=='ready'||current.brand_status!=='active')throw new HTTPException(409,{message:'Regenerate or refresh this campaign before approval'});
  const issues=json<Array<{blocking?:boolean}>>(current.issues_json,[]);if(issues.some(i=>i.blocking))throw new HTTPException(409,{message:'Resolve the blocking campaign issues before approval'});
  let videoDurations:readonly (30|60)[]|undefined;
  if(campaignFamily==='social_video'){
    const videoContent=estateSocialVideoContentSchema.safeParse(json<unknown>(current.content_json,{}));
    if(!videoContent.success)throw new HTTPException(409,{message:'Regenerate this social video before approval'});
    videoDurations=videoContent.data.durations;
  }
  const files=await c.env.DB.prepare('SELECT filename,kind,content_type AS contentType FROM estate_campaign_files WHERE campaign_id=? AND organisation_id=?').bind(id,org).all<{filename:string;kind:string;contentType:string}>();
  if(!exportManifestComplete(files.results,campaignFamily==='social_video'?'social_video':'campaign',videoDurations))throw new HTTPException(409,{message:campaignFamily==='social_video'?'The complete social video set must finish rendering before approval':'The complete campaign pack must finish rendering before approval'});
  const approvalId=crypto.randomUUID();
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO estate_campaign_approvals(id,organisation_id,campaign_id,campaign_revision,property_revision,brand_version_id,approved_by,approved_at)
      SELECT ?,?,?,?,?,?,?,? FROM estate_campaigns c
      WHERE c.id=? AND c.organisation_id=? AND c.revision=? AND c.status='ready'
      AND NOT EXISTS(SELECT 1 FROM estate_campaigns newer WHERE newer.property_id=c.property_id AND newer.organisation_id=c.organisation_id AND newer.version>c.version AND COALESCE(json_extract(newer.content_json,'$.kind'),'marketing_pack')=COALESCE(json_extract(c.content_json,'$.kind'),'marketing_pack'))
      AND EXISTS(SELECT 1 FROM estate_brand_versions brand WHERE brand.id=c.brand_version_id AND brand.organisation_id=? AND brand.status='active')`)
      .bind(approvalId,org,id,revision,current.property_revision,current.brand_version_id,p.userId,ts,id,org,revision,org),
    c.env.DB.prepare(`UPDATE estate_campaigns SET status='approved',revision=revision+1,approved_by=?,approved_at=?,updated_by=?,updated_at=?
      WHERE id=? AND organisation_id=? AND revision=? AND status='ready'
      AND EXISTS(SELECT 1 FROM estate_campaign_approvals approval WHERE approval.id=? AND approval.campaign_id=estate_campaigns.id)`)
      .bind(p.userId,ts,p.userId,ts,id,org,revision,approvalId),
  ]);
  const [approved,approval]=await Promise.all([c.env.DB.prepare("SELECT * FROM estate_campaigns WHERE id=? AND organisation_id=? AND status='approved' AND revision=? AND approved_by=? AND approved_at=?").bind(id,org,revision+1,p.userId,ts).first<CampaignRow>(),c.env.DB.prepare('SELECT id FROM estate_campaign_approvals WHERE id=? AND campaign_id=?').bind(approvalId,id).first()]);
  if(!approved||!approval)throw new HTTPException(409,{message:'The campaign changed before approval. Refresh and try again.'});
  await history(c.env,p,'campaign.approved',id,current.property_id,{revision,brandVersionId:current.brand_version_id,propertyRevision:current.property_revision,authority:'artefact-review'});
  // The CRM and artefact store are not atomic: retain the review audit, but report a race and keep serving stale files blocked.
  await currentProperty(c.env,propertyActor(p,org),current.property_id,current.property_revision,true);
  return c.json({campaign:campaignView(approved)});
});
// Social video: catalogue options, curated track samples and generation requests.
// The feature is gated by a server-controlled organisation allowlist and stays disabled by default.
estateAgents.get('/social-video/options',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p);
  if(!socialVideoEnabled(c.env,org))return c.json({enabled:false});
  return c.json({enabled:true,durations:[30,60],defaultDurations:[30,60],music:socialVideoMusic(c.env).tracks.map(track=>({id:track.id,name:track.name,mood:track.mood,durationSeconds:track.durationSeconds})),voices:socialVideoVoices().voices,narrationConfigured:Boolean(c.env.ELEVENLABS_API_KEY),limits:{dailyGenerations:socialVideoDailyGenerationLimit(c.env)}});
});
estateAgents.get('/social-video/music/:id/sample',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p);
  if(!socialVideoEnabled(c.env,org))throw new HTTPException(404,{message:'Social video is not available for this agency'});
  const track=socialVideoMusicTrack(c.env,c.req.param('id'));
  const object=await c.env.FILES.get(track.storageKey);
  if(!object)throw new HTTPException(503,{message:'The music track could not be restored'});
  if(typeof object.size==='number'&&object.size!==track.bytes){await object.body.cancel();throw new HTTPException(503,{message:'The music track failed integrity validation'});}
  const bytes=await boundedBody(new Response(object.body),track.bytes);
  if(bytes.length!==track.bytes||await sha256Hex(bytes)!==track.sha256)throw new HTTPException(503,{message:'The music track failed integrity validation'});
  return privateFileResponse(new Response(bytes).body!,{filename:`${track.id}.mp3`,content_type:'audio/mpeg',bytes:track.bytes} as Pick<AssetRow,'filename'|'content_type'|'bytes'>,'inline');
});
estateAgents.post('/properties/:id/social-videos',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),propertyId=c.req.param('id'),input=socialVideoCreateInput.parse(await boundedJson(c.req.raw,estateJsonMaximumBytes));
  if(!socialVideoEnabled(c.env,org))throw new HTTPException(404,{message:'Social video is not available for this agency'});
  const fingerprint=await hash(JSON.stringify(['social-video.create',propertyId,input]));
  const matches=(job:JobRow)=>job.actor_user_id===p.userId&&json<{fingerprint?:string}>(job.snapshot_json,{}).fingerprint===fingerprint;
  const prop=await currentProperty(c.env,propertyActor(p,org),propertyId,input.revision,true);
  const loadCampaign=(id:string)=>c.env.DB.prepare('SELECT * FROM estate_campaigns WHERE id=? AND organisation_id=?').bind(id,org).first<CampaignRow>();
  const targetOptions={env:c.env,organisationId:org,type:'campaign_render' as const,key:input.idempotencyKey,loadTarget:loadCampaign,accept:(job:JobRow,campaign:CampaignRow)=>matches(job)&&campaign.property_id===propertyId,conflictMessage:'This idempotency key belongs to another property'};
  const existing=await existingJobTarget(targetOptions);
  if(existing)return c.json({campaign:campaignView(existing.target),job:jobResult(existing.job)},jobResultStatus(existing.job));
  const brand=await c.env.DB.prepare("SELECT * FROM estate_brand_versions WHERE organisation_id=? AND status='active'").bind(org).first<BrandVersionRow>();
  if(!brand)throw new HTTPException(409,{message:'An agency administrator must activate the brand specification first'});
  const track=socialVideoMusicTrack(c.env,input.musicId),narration=assertSocialVideoNarration(c.env,input.narration);
  const selection=await socialVideoAssetSelection(c.env,org,propertyId,brand,input.assetIds);
  const catalogueVersion=socialVideoMusic(c.env).schemaVersion;
  const config=estateSocialVideoConfigSchema.parse({kind:'social_video',schemaVersion:1,templateVersion:1,durations:input.durations,music:{id:track.id,catalogueVersion},narration});
  const campaignId=crypto.randomUUID(),jobId=crypto.randomUUID(),ts=now(),snapshot={mode:'social_video',fingerprint,property:propertyView(prop),brand:brandView(brand),assetIds:selection.assetIds,socialVideo:{durations:config.durations,music:{...config.music,excerptOffsetSeconds:{'30':track.excerpts['30'].offsetSeconds,'60':track.excerpts['60'].offsetSeconds},sha256:track.sha256,bytes:track.bytes},narration:config.narration,templateVersion:1,sources:selection.sources}};
  // Admission is coordinated per organisation: one active generation lease and a bounded daily request count.
  const admitted=await c.env.ESTATE_JOBS.getByName(socialVideoCoordinatorName(org)).svAdmit({organisationId:org,jobId,dailyGenerationLimit:socialVideoDailyGenerationLimit(c.env)});
  if(!admitted.ok){
    throw new HTTPException(409,{message:admitted.reason==='daily-limit'?'The daily social video generation limit was reached for this agency. Try again tomorrow.':'A social video generation is already in progress for this agency.'});
  }
  let result;
  try{
    result=await writeAndEnqueueJobTarget({...targetOptions,jobId,targetId:campaignId,write:()=>c.env.DB.batch([
      c.env.DB.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,content_json,asset_ids,created_by,created_at,updated_by,updated_at) VALUES(?,?,?,?,(SELECT COALESCE(MAX(version),0)+1 FROM estate_campaigns WHERE organisation_id=? AND property_id=?),?,'generating',?,?,?,?,?,?)").bind(campaignId,org,propertyId,brand.id,org,propertyId,prop.revision,JSON.stringify(config),JSON.stringify(selection.photoAssetIds),p.userId,ts,p.userId,ts),
      c.env.DB.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,idempotency_key,snapshot_json,created_at,updated_at) VALUES(?,?,?,?,?,'queued',?,?,?,?)").bind(jobId,org,p.userId,'campaign_render',campaignId,input.idempotencyKey??null,JSON.stringify(snapshot),ts,ts),
      c.env.DB.prepare('INSERT INTO estate_history(id,organisation_id,property_id,actor_user_id,action,target_id,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?)').bind(crypto.randomUUID(),org,propertyId,p.userId,'social_video.created',campaignId,JSON.stringify({durations:config.durations,musicId:config.music.id,narration:config.narration.enabled}),ts),
    ]),missingWriteMessage:'The social video inputs changed. Refresh and try again.'});
  }catch(error){
    await abortSocialVideoAdmission(c.env,org,jobId);
    throw error;
  }
  if(result.reused)await abortSocialVideoAdmission(c.env,org,jobId);
  return c.json({campaign:campaignView(result.target),job:jobResult(result.job)},jobResultStatus(result.job));
});
type ByteRange={offset:number;length:number};
function parseSingleRange(header:string|undefined,size:number):ByteRange|'unsatisfiable'|undefined{
  if(!header)return undefined;
  const match=/^bytes=(\d*)-(\d*)\s*$/.exec(header);
  if(!match)return undefined; // unsupported range forms are served complete
  const[,startText,endText]=match;
  if(!startText&&!endText)return undefined;
  const start=startText?Number(startText):undefined,end=endText?Number(endText):undefined;
  if(start!==undefined&&(!Number.isSafeInteger(start)||start<0)||end!==undefined&&(!Number.isSafeInteger(end)||end<0))return undefined;
  if(start===undefined){ // suffix form: the final N bytes
    if(!end)return undefined;
    const length=Math.min(end,size);
    return length===0?'unsatisfiable':{offset:size-length,length};
  }
  if(start>=size)return 'unsatisfiable';
  if(end!==undefined&&end<start)return 'unsatisfiable';
  const last=Math.min(end??size-1,size-1);
  return{offset:start,length:last-start+1};
}
/** Video files stream straight from the verified immutable object; seeks never buffer a whole MP4 in the gateway. */
async function streamCampaignVideo(c:Context<AppBindings>,env:Env,row:CampaignFileRow,disposition:'inline'|'attachment'):Promise<Response>{
  const range=parseSingleRange(c.req.header('range'),row.bytes);
  if(range==='unsatisfiable')return new Response(null,{status:416,headers:{'content-range':`bytes */${String(row.bytes)}`,'accept-ranges':'bytes','cache-control':'private, no-store'}});
  const object=range?await env.FILES.get(row.storage_key,{range:{offset:range.offset,length:range.length}}):await env.FILES.get(row.storage_key);
  if(!object||typeof object.size==='number'&&object.size!==row.bytes)throw new HTTPException(503,{message:'Campaign video failed integrity validation'});
  const bytes=range?range.length:row.bytes;
  return new Response(object.body,{status:range?206:200,headers:{
    'content-type':row.content_type,'content-length':String(bytes),
    'content-disposition':`${disposition}; filename*=UTF-8''${encodeURIComponent(row.filename)}`,
    'x-content-type-options':'nosniff','cache-control':'private, no-store','accept-ranges':'bytes',
    ...(range?{'content-range':`bytes ${String(range.offset)}-${String(range.offset+bytes-1)}/${String(row.bytes)}`}:{})}});
}
estateAgents.get('/campaigns/:id/preview/:fileId',async c=>{const p=c.get('principal'),org=await enabled(c.env,p);const row=await c.env.DB.prepare("SELECT f.*,c.property_id,c.property_revision FROM estate_campaign_files f JOIN estate_campaigns c ON c.id=f.campaign_id JOIN estate_brand_versions b ON b.id=c.brand_version_id AND b.organisation_id=c.organisation_id AND b.status='active' WHERE f.id=? AND f.campaign_id=? AND f.organisation_id=? AND ((f.kind='preview' AND f.content_type IN ('image/png','image/jpeg','application/pdf')) OR (f.kind='social' AND f.content_type IN ('image/png','image/jpeg')) OR (f.kind='video' AND f.content_type='video/mp4') OR (f.kind='video-cover' AND f.content_type='image/jpeg'))").bind(c.req.param('fileId'),c.req.param('id'),org).first<CampaignFileRow&Pick<CampaignRow,'property_id'|'property_revision'>>();if(!row)throw new HTTPException(404,{message:'Campaign preview not found'});const actor=propertyActor(p,org);await assertCampaignPropertyCurrent(c.env,actor,row);if(row.kind==='video')return streamCampaignVideo(c,c.env,row,'inline');const bytes=await verifiedCampaignFileBytes(c.env,row,'Campaign preview failed integrity validation');await assertCampaignPropertyCurrent(c.env,actor,row);return privateFileResponse(new Response(bytes).body!,row,'inline');});
estateAgents.get('/campaigns/:id/download/:fileId',async c=>{const p=c.get('principal'),org=await enabled(c.env,p);
  // Public downloads are an explicit allowlist: internal narration, timing and manifest artefacts are rejected here, not hidden.
  const row=await c.env.DB.prepare("SELECT f.*,c.property_id,c.property_revision FROM estate_campaign_files f JOIN estate_campaigns c ON c.id=f.campaign_id JOIN estate_brand_versions b ON b.id=c.brand_version_id AND b.organisation_id=c.organisation_id AND b.status='active' WHERE f.id=? AND f.campaign_id=? AND f.organisation_id=? AND c.status='approved' AND f.kind<>'preview' AND f.kind NOT IN ('video-narration','video-narration-timing','video-render-manifest')").bind(c.req.param('fileId'),c.req.param('id'),org).first<CampaignFileRow&Pick<CampaignRow,'property_id'|'property_revision'>>();
  if(!row)throw new HTTPException(404,{message:'Approved campaign file not found'});
  const actor=propertyActor(p,org);await assertCampaignPropertyCurrent(c.env,actor,row);
  if(row.kind==='video')return streamCampaignVideo(c,c.env,row,'attachment');
  const bytes=await verifiedCampaignFileBytes(c.env,row,'Campaign file failed integrity validation');await assertCampaignPropertyCurrent(c.env,actor,row);return privateFileResponse(new Response(bytes).body!,row,'attachment');});

registerEstateDraftMaterial(estateAgents, enabled);
registerEstateVoice(estateAgents, {
  enabled,
  enqueue,
  extract: (c, propertyId, assetId, input) => estateAgentRequestForPrincipal(
    new Request(new URL(`/properties/${propertyId}/extract`, c.req.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...input, assetIds: [assetId] }),
    }),
    c.env,
    c.get('principal'),
  ),
});
