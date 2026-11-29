import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import Ajv2020 from 'ajv/dist/2020.js';
import brandSpecSchema from '../../../runtime/estate/brand-spec.schema.json' with { type: 'json' };
import { estateCampaignContentSchema, estatePropertyCategory } from '@dsh-office/estate-agents/contracts';
import {
  socialVideoFamilyOf,
  socialVideoInternalKinds,
  socialVideoLimits,
  socialVideoMaxFileBytes,
  socialVideoMusic,
  socialVideoVideoKinds,
  socialVideoVoices,
  socialVideoCoordinatorName,
  type SocialVideoMusicTrack,
} from './social-video.js';
import { membership } from './db.js';
import {
  crmPropertyGet,
  type CrmPropertyActor,
  type CrmPropertyRow,
} from './crm-property-store.js';
import { boundedBody, now, sha256Hex, bytesToBase64 } from './security.js';
import type { AppBindings, Env, Principal } from './types.js';

export type EstateEnv = Env;
export type JsonObject = Record<string,unknown>;

export type AssetKind = 'photo'|'floor_plan'|'ber'|'particulars'|'brand'|'font'|'logo'|'guideline'|'example'|'generated_spec'|'other'|'voice_note'|'transcript';
export interface AssetRow { id:string; organisation_id:string; property_id:string|null; brand_version_id:string|null; kind:AssetKind; filename:string; content_type:string; storage_key:string; bytes:number; digest:string; created_by:string; created_at:number; delete_requested_at:number|null; deleted_at:number|null; is_generated:number; generated_by_job_id:string|null }
export type JobType = 'brand_analysis'|'property_extraction'|'property_assistant'|'campaign_render'|'property_transcription';
export interface JobRow { id:string; organisation_id:string; actor_user_id:string; type:JobType; target_id:string; status:string; attempts:number; snapshot_json:string; result_json:string|null; error:string|null; created_at:number; started_at:number|null; finished_at:number|null; retry_of:string|null }
export const estateJobCoordinatorPrefix = 'estate-job-agency:';
export const estateJobWaitMilliseconds = 10_000;
export const estateJobCleanupMilliseconds = 60_000;
export const estateJobQueueLimit = 20;
export interface EstateJobLease { jobId: string; token: string; deadline: number; reclaiming: boolean }
export type PropertyRow = CrmPropertyRow;
export const estateImageSourceMaxBytes = 20_000_000;
// The largest accepted JSON mutation is a reviewed brand specification: its
// schema permits roughly 600 KiB of text. Leave room for JSON structure while
// rejecting edge-sized bodies before they are fully buffered and parsed.
export const estateJsonMaximumBytes = 1024 * 1024;
export const thumbnailMaxBytes = 512 * 1024;
export const thumbnailSources = "asset.kind='photo' AND asset.content_type IN ('image/jpeg','image/png') AND asset.bytes BETWEEN 1 AND ?";
export const thumbnailCacheName = 'estate-photo-thumbnails-v1';
// The named edge cache is content-addressed and is consulted only after current
// organisation authority is checked. Do not also retain private thumbnails in
// the browser: the browser session cookie survives an organisation switch, so
// it cannot be a safe cache partition for mutable account authority.
export const thumbnailHeaders = { 'content-type': 'image/webp', 'cache-control': 'private, no-store' };
export interface BrandVersionRow { id:string; organisation_id:string; version:number; revision:number; status:string; source_asset_ids:string; human_specification:string|null; specification_json:string|null; observations_json:string; conflicts_json:string; missing_assets_json:string; created_at:number; activated_at:number|null; analysis_job_id:string|null }
export interface CampaignRow { id:string; organisation_id:string; property_id:string; brand_version_id:string; version:number; revision:number; property_revision:number; status:string; content_json:string; issues_json:string; photo_order_json:string; crops_json:string; asset_ids:string; created_at:number; updated_at:number; approved_by:string|null; approved_at:number|null }
export interface CampaignJoinedRow extends CampaignRow { current_property_revision:number; current_property_status:string; brand_status:string; facts_status:string }
export interface JobTargetRow { id:string; type:JobType; target_id:string }
export interface CampaignFileRow { id:string; campaign_id:string; kind:string; filename:string; content_type:string; storage_key:string; bytes:number; digest:string }
export interface HistoryQueryRow { action:string; targetId:string; metadata_json:string; createdAt:number; actorUserId:string }
export interface PropertyMessageRow { id:string; user_id:string; role:string; content:string; job_id:string; created_at:number }
export interface BrandLayout { width:number; height:number; unit:string; orientation:string; heroRatio:number; template?:'editorial-a4' }
export interface BrandSpecification {
  schemaVersion:number; agencyName:string; confidence:number; colours:Record<string,unknown>;
  typography:{heading:{family:string;weight:number;fallbacks:unknown[]};body:{family:string;weight:number;fallbacks:unknown[]}};
  logos:{primaryAssetId:unknown;darkAssetId?:unknown;placement:string;minimumWidthPx:number;clearSpaceRatio:number};
  spacing:{unitPx:number;pageMarginsMm:unknown[];gridColumns:number;gutterMm:number};
  layouts:Record<string,Record<string,BrandLayout>>;
  imagery:{crop:string;cornerRadiusPx:number;overlayOpacity:number};
  content:{tone:unknown;featureStyle:string;prohibitedClaims:unknown[]};
  footer:{showLicenceNumber:boolean;alignment:string;contactLines:unknown[]};
  ber:{placement:string;minimumWidthMm:number;background:string};
  evidence:Array<{status:unknown;assetId:unknown;rule:unknown;detail:unknown}>; warnings:unknown[];
}
export interface BrandAnalysisSnapshot { assetIds?:string[]; sourceBrandId?:string; editFingerprint?:string }
export interface ExtractionSnapshot { property?:{revision?:number} }
export interface CampaignSnapshot { property?:{id?:unknown;revision?:unknown}; brand?:{id?:unknown;revision?:unknown} }
export interface EstateRuntimeInput { type:'brand-analysis'|'property-extraction'|'property-assistant'|'campaign-render'; organisationId:string; payload:unknown; assets:Array<{id:string;filename:string;kind:string;contentType:string;dataBase64:string}> }
export interface BrokerUploadReceipt { id:string;key:string;filename:string;kind:string;contentType:string;bytes:number;digest:string }
export interface EstateRuntimeOutput { result:unknown; files?:Array<{filename:string;kind:string;contentType:string;dataBase64:string}>; uploads?:BrokerUploadReceipt[] }
export interface SocialVideoNarrationCheckpoint { key:string; audioReceiptId:string; timing:string }

export async function cleanupSocialVideoAttempt(env:Env,organisationId:string,jobId:string):Promise<boolean>{
  const container=env.ESTATE_CONTAINERS.getByName(jobId);
  try{
    // Fence broker uploads before listing receipts, otherwise a late upload
    // could arrive after cleanup has released the reservation.
    await container.cancel();
  }catch(error){
    console.warn(JSON.stringify({event:'social_video_cleanup_fence_pending',jobId,category:error instanceof Error?error.name:'Unknown'}));
    return false;
  }
  try{
    await container.svCleanupReceipts();
  }catch(error){
    console.warn(JSON.stringify({event:'social_video_cleanup_pending',jobId,category:error instanceof Error?error.name:'Unknown'}));
    return false;
  }
  try{
    await env.ESTATE_JOBS.getByName(socialVideoCoordinatorName(organisationId)).svConfirmCleanup({jobId});
    return true;
  }catch(error){
    console.warn(JSON.stringify({event:'social_video_cleanup_ack_pending',jobId,category:error instanceof Error?error.name:'Unknown'}));
    return false;
  }
}

export async function commitSocialVideoAttempt(env:Env,organisationId:string,jobId:string,artefactBytes:number):Promise<boolean>{
  const container=env.ESTATE_CONTAINERS.getByName(jobId);
  try{
    // Fence broker uploads before retiring receipt metadata. The succeeded D1
    // row makes new broker requests fail closed, while cancel drains requests
    // that crossed that boundary before publication committed.
    await container.cancel();
  }catch(error){
    console.warn(JSON.stringify({event:'social_video_commit_fence_pending',jobId,category:error instanceof Error?error.name:'Unknown'}));
    return false;
  }
  try{
    // Pass the durable identity explicitly: if receipt retirement succeeded but
    // coordinator finalisation failed, deleteAll removed the container copy and
    // this operation must remain idempotently retryable.
    await container.svCommitReceipts(jobId);
  }catch(error){
    console.warn(JSON.stringify({event:'social_video_receipt_commit_pending',jobId,category:error instanceof Error?error.name:'Unknown'}));
    return false;
  }
  try{
    await env.ESTATE_JOBS.getByName(socialVideoCoordinatorName(organisationId)).svCommit({jobId,artefactBytes});
    return true;
  }catch(error){
    console.warn(JSON.stringify({event:'social_video_commit_pending',jobId,category:error instanceof Error?error.name:'Unknown'}));
    return false;
  }
}

export async function abortSocialVideoAdmission(env:Env,organisationId:string,jobId:string):Promise<boolean>{
  const coordinator=env.ESTATE_JOBS.getByName(socialVideoCoordinatorName(organisationId));
  let lastError:unknown;
  for(let attempt=0;attempt<3;attempt+=1){
    try{return await coordinator.svAbortAdmission({jobId});}
    catch(error){lastError=error;}
  }
  console.error(JSON.stringify({event:'social_video_admission_rollback_failed',jobId,category:lastError instanceof Error?lastError.name:'Unknown'}));
  throw lastError;
}

export const allowedContentTypes = new Set([
  'application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document','image/png','image/jpeg','image/svg+xml',
  'font/ttf','font/otf','font/woff','font/woff2','application/font-sfnt','application/octet-stream',
]);
export const estateCampaignMaxFiles=100;
export const estateCampaignMaxBytes=20*1024*1024;
export const estateCampaignPhotoOptimiseBytes=2*1024*1024;
export const estateCampaignPageDefault=20;
export const estateCampaignPageMaximum=50;
export const d1AssetQueryChunkSize=90;
export const socialVideoNarrationTiming=z.object({
  cacheKey:z.string().length(64),modelId:z.string().min(1).max(100),voiceId:z.string().min(8).max(200),
  totalSeconds:z.number().nonnegative().max(60),sentences:z.array(z.object({text:z.string(),factKeys:z.array(z.string()),start:z.number().nonnegative(),end:z.number().nonnegative()}).loose()).max(60),
}).loose();
export const recoverableEstateJobCondition=`(
  job.status IN ('queued','retry','running')
  OR (
    job.status='failed'
    AND NOT EXISTS(
      SELECT 1 FROM estate_jobs newer
      WHERE newer.organisation_id=job.organisation_id
        AND newer.type=job.type
        AND newer.target_id=job.target_id
        AND (
          newer.created_at>job.created_at
          OR (newer.created_at=job.created_at AND newer.rowid>job.rowid)
        )
    )
  )
)`;
export const estateCampaignAssetIds=z.array(z.uuid()).max(estateCampaignMaxFiles).optional();
export const estatePhotoOrder=z.array(z.uuid()).max(estateCampaignMaxFiles).refine(ids=>new Set(ids).size===ids.length,'Photograph order must contain each photo only once');
export const estateCropRectangle=z.object({
  x:z.number().min(0).lt(1).optional(),y:z.number().min(0).lt(1).optional(),
  width:z.number().positive().max(1).optional(),height:z.number().positive().max(1).optional(),
  w:z.number().positive().max(1).optional(),h:z.number().positive().max(1).optional(),
}).strict().refine(value=>(value.x??0)+(value.width??value.w??1)<=1.00001&&(value.y??0)+(value.height??value.h??1)<=1.00001,'Crop rectangle must stay inside the photograph');
export const estateCrop=z.union([z.enum(['centre','top','bottom','left','right']),estateCropRectangle]);
export const estateCrops=z.record(z.uuid(),estateCrop);
export const jobRowAccessGuard=(alias:string)=>`EXISTS(SELECT 1 FROM memberships access JOIN estate_settings settings ON settings.organisation_id=access.organisation_id JOIN organisations organisation ON organisation.id=access.organisation_id WHERE access.organisation_id=${alias}.organisation_id AND access.user_id=${alias}.actor_user_id AND access.status='active' AND settings.enabled=1 AND organisation.deleted_at IS NULL)`;
export const factsValue=z.record(z.string().max(100),z.unknown()).refine(value=>new TextEncoder().encode(JSON.stringify(value)).length<=64*1024,'Property facts exceed 64 KB');
export const marketingType=z.enum(['sale','letting']);
export const estatePropertyListType=z.enum([...marketingType.options,'auction']);
export const propertyInput = z.object({
  address:z.string().trim().min(3).max(500), category:estatePropertyCategory.nullable().optional(),
  marketingType, isAuction:z.boolean().optional(), price:z.number().int().nonnegative().max(1_000_000_000).nullable().optional(),
  priceQualifier:z.string().trim().max(100).nullable().optional(), bedrooms:z.number().int().nonnegative().max(100).nullable().optional(),
  bathrooms:z.number().int().nonnegative().max(100).nullable().optional(), facts:factsValue.default({}),
}).strict();
export const mutableProperty = propertyInput.partial().extend({ revision:z.number().int().positive(), status:z.literal('draft').optional(), facts:factsValue.optional() }).strict();
export function validateListingType(type:z.infer<typeof marketingType>,isAuction:boolean){
  if(isAuction&&type!=='sale')throw new HTTPException(400,{message:'Only properties for sale can be listed for auction.'});
}
export const campaignContent = estateCampaignContentSchema;
export const brandResult = z.object({ humanSpecification:z.string().min(1).max(100000), specification:z.record(z.string(),z.unknown()), observations:z.array(z.unknown()).max(500).default([]), conflicts:z.array(z.unknown()).max(500).default([]), missingAssets:z.array(z.unknown()).max(500).default([]) }).strict();
export const campaignResult = z.object({ content:campaignContent, issues:z.array(z.object({ code:z.string().max(100), message:z.string().max(1000), blocking:z.boolean() }).strict()).max(200).default([]) }).strict();
export const socialVideoIssues = z.array(z.object({ code:z.string().max(100), message:z.string().max(1000), blocking:z.boolean() }).strict()).max(200).default([]);
export const extractionResult=z.object({suggestions:z.array(z.object({field:z.string().min(1).max(100),value:z.unknown(),sourceAssetId:z.string().min(1).max(100),page:z.number().int().positive().nullable().optional(),sourceText:z.string().min(1).max(1000),confidence:z.number().min(0).max(1),voiceSource:z.object({sourceAssetId:z.string(),transcriptRevision:z.number().int().positive(),start:z.number().nonnegative(),end:z.number().nonnegative()}).strict().optional()}).strict()).max(500),conflicts:z.array(z.object({field:z.string().max(100),message:z.string().max(1000),sourceAssetIds:z.array(z.string()).max(20)}).strict()).max(200).default([])}).strict();
export const assistantResult=z.object({answer:z.string().min(1).max(50000)}).strict();
export const validateBrandSpecification = new Ajv2020({ allErrors:true }).compile(brandSpecSchema);
export const isBrandSpecification=(value:unknown):value is BrandSpecification=>validateBrandSpecification(value);

export function json<T>(value:string|T|null|undefined,fallback:T):T { if(value===null||value===undefined||value==='')return fallback;if(typeof value!=='string')return value;try{return JSON.parse(value) as T;}catch{return fallback;} }
export function canonicalJson(value:unknown):unknown{
  if(Array.isArray(value))return value.map(canonicalJson);
  if(value!==null&&typeof value==='object')return Object.fromEntries(Object.entries(value as JsonObject).sort(([left],[right])=>left<right?-1:left>right?1:0).map(([key,item])=>[key,canonicalJson(item)]));
  return value;
}
export function readableBrandSpecification(specification:BrandSpecification):string{
  const inline=(value:unknown)=>String(value??'').replace(/\s+/g,' ').trim(),asset=(value:unknown)=>inline(value)||'not supplied',lines=[`# ${inline(specification.agencyName)} brand specification`,'',`Schema version: ${specification.schemaVersion}`,`Confidence: ${specification.confidence}`,'','## Colours',...Object.entries(specification.colours).map(([name,value])=>`- ${name}: ${inline(value)}`),'','## Typography',`- Heading: ${inline(specification.typography.heading.family)}; weight ${specification.typography.heading.weight}; fallbacks ${specification.typography.heading.fallbacks.map(inline).join(', ')}`,`- Body: ${inline(specification.typography.body.family)}; weight ${specification.typography.body.weight}; fallbacks ${specification.typography.body.fallbacks.map(inline).join(', ')}`,'','## Logos',`- Primary asset: ${asset(specification.logos.primaryAssetId)}`,`- Dark-background asset: ${asset(specification.logos.darkAssetId)}`,`- Placement: ${specification.logos.placement}`,`- Minimum width: ${specification.logos.minimumWidthPx}px`,`- Clear-space ratio: ${specification.logos.clearSpaceRatio}`,'','## Spacing and grid',`- Base spacing unit: ${specification.spacing.unitPx}px`,`- Page margins (top, right, bottom, left): ${specification.spacing.pageMarginsMm.join(', ')}mm`,`- Grid: ${specification.spacing.gridColumns} columns; ${specification.spacing.gutterMm}mm gutter`,'','## Layouts'];
  const labels:Record<string,string>={brochure:'Brochure',windowCard:'Window card',socialSquare:'Social square',socialPortrait:'Social portrait'};for(const [channel,set] of Object.entries(specification.layouts)) {lines.push('',`### ${channel[0]!.toUpperCase()}${channel.slice(1)}`);for(const [name,layout] of Object.entries(set))lines.push(`- ${labels[name]??name}: ${layout.width} × ${layout.height}${layout.unit}; ${layout.orientation}; hero ratio ${layout.heroRatio}${layout.template ? `; template ${layout.template}` : '; template standard'}`);}
  lines.push('','## Imagery',`- Crop: ${specification.imagery.crop}`,`- Corner radius: ${specification.imagery.cornerRadiusPx}px`,`- Overlay opacity: ${specification.imagery.overlayOpacity}`,'','## Content',`- Tone: ${inline(specification.content.tone)}`,`- Feature style: ${specification.content.featureStyle}`,`- Prohibited claims: ${specification.content.prohibitedClaims.length?specification.content.prohibitedClaims.map(inline).join('; '):'none'}`,'','## Footer',`- Show licence number: ${specification.footer.showLicenceNumber?'yes':'no'}`,`- Alignment: ${specification.footer.alignment}`,`- Contact lines: ${specification.footer.contactLines.length?specification.footer.contactLines.map(inline).join(' | '):'none'}`,'','## BER',`- Placement: ${specification.ber.placement}`,`- Minimum width: ${specification.ber.minimumWidthMm}mm`,`- Background: ${specification.ber.background}`,'','## Evidence');
  if(!specification.evidence.length)lines.push('- No source-backed rules recorded.');else for(const item of specification.evidence)lines.push(`- [${item.status}] Asset ${asset(item.assetId)} — ${inline(item.rule)}: ${inline(item.detail)}`);
  lines.push('','## Review warnings',...(specification.warnings.length?specification.warnings.map((warning:unknown)=>`- ${inline(warning)}`):['- None']));return lines.join('\n');
}
export function propertyView(row:PropertyRow,factConflicts:unknown[]=[]){return{id:row.id,address:row.address,category:row.category,marketingType:row.marketing_type,isAuction:row.is_auction===1,price:row.price,priceQualifier:row.price_qualifier,bedrooms:row.bedrooms,bathrooms:row.bathrooms,status:row.status,archiveBlockedReason:row.archive_blocked_reason,facts:json<JsonObject>(row.facts_json,{}),factSuggestions:json<unknown[]>(row.fact_suggestions_json,[]),factConflicts,factsStatus:row.facts_status,revision:row.revision,createdAt:row.created_at,updatedAt:row.updated_at};}
export function assetView(row:AssetRow) { return { id:row.id,propertyId:row.property_id,brandVersionId:row.brand_version_id,kind:row.kind,filename:row.filename,contentType:row.content_type,bytes:row.bytes,digest:row.digest,createdAt:row.created_at,...(row.property_id?{downloadUrl:`/api/estate-agents/properties/${row.property_id}/assets/${row.id}`}:{}) }; }
export function jobView(row:JobRow){return{id:row.id,type:row.type,targetId:row.target_id,status:row.status,attempts:row.attempts,error:row.error,result:json<unknown>(row.result_json,null),createdAt:row.created_at,startedAt:row.started_at,finishedAt:row.finished_at};}
export function brandView(row:BrandVersionRow) { const specification=json<unknown>(row.specification_json,null);return { id:row.id,version:row.version,revision:row.revision,status:row.status,sourceAssetIds:json<string[]>(row.source_asset_ids,[]),humanSpecification:isBrandSpecification(specification)?readableBrandSpecification(specification):row.human_specification,specification,observations:json<unknown[]>(row.observations_json,[]),conflicts:json<unknown[]>(row.conflicts_json,[]),missingAssets:json<unknown[]>(row.missing_assets_json,[]),createdAt:row.created_at,activatedAt:row.activated_at }; }
export function campaignView(row:CampaignRow) { const state=row as Partial<CampaignJoinedRow>,stale=state.current_property_revision!==undefined&&(state.current_property_revision!==row.property_revision||state.current_property_status==='archived'||state.facts_status!=='confirmed'||state.brand_status!=='active');return { id:row.id,propertyId:row.property_id,brandVersionId:row.brand_version_id,version:row.version,revision:row.revision,propertyRevision:row.property_revision,status:row.status,family:socialVideoFamilyOf(row.content_json),content:json<JsonObject>(row.content_json,{}),issues:json<unknown[]>(row.issues_json,[]),photoOrder:json<string[]>(row.photo_order_json,[]),crops:json<JsonObject>(row.crops_json,{}),assetIds:json<string[]>(row.asset_ids,[]),stale,approvalEligible:row.status==='ready'&&!stale&&state.current_property_revision!==undefined,createdAt:row.created_at,updatedAt:row.updated_at,approvedBy:row.approved_by,approvedAt:row.approved_at }; }
export function campaignFileView(campaign:CampaignRow,file:CampaignFileRow){const previewUrl=`/api/estate-agents/campaigns/${campaign.id}/preview/${file.id}`,downloadUrl=`/api/estate-agents/campaigns/${campaign.id}/download/${file.id}`,publicVideo=socialVideoVideoKinds.has(file.kind)&&['video/mp4','image/jpeg'].includes(file.content_type),socialPreview=file.kind==='social'&&['image/png','image/jpeg'].includes(file.content_type),internalVideo=socialVideoInternalKinds.has(file.kind);return{id:file.id,kind:file.kind,filename:file.filename,contentType:file.content_type,bytes:file.bytes,digest:file.digest,...(internalVideo?{}:file.kind==='preview'?{previewUrl}:socialPreview||publicVideo?{previewUrl,downloadUrl}:{downloadUrl})};}
export async function assertCampaignPropertyCurrent(env:Env,actor:CrmPropertyActor,campaign:Pick<CampaignRow,'property_id'|'property_revision'>){
  // CRM and D1 cannot commit atomically. Pin local artefacts to a CRM revision here and recheck again whenever they are served.
  return currentProperty(env,actor,campaign.property_id,campaign.property_revision,true);
}
export function campaignSnapshotMatches(snapshot:CampaignSnapshot,campaign:{property_id:string;property_revision:number;brand_version_id:string;brand_revision:number;brand_status:string}):boolean{
  return snapshot.property?.id===campaign.property_id&&snapshot.property.revision===campaign.property_revision
    &&snapshot.brand?.id===campaign.brand_version_id&&snapshot.brand.revision===campaign.brand_revision&&campaign.brand_status==='active';
}
export async function verifiedCampaignFileBytes(env:Env,row:CampaignFileRow,message:string):Promise<Uint8Array>{
  const byteCap=socialVideoVideoKinds.has(row.kind)?socialVideoMaxFileBytes(row.kind):estateCampaignMaxBytes;
  if(!Number.isSafeInteger(row.bytes)||row.bytes<1||row.bytes>byteCap)throw new HTTPException(503,{message});
  const object=await env.FILES.get(row.storage_key);if(!object)throw new HTTPException(503,{message});
  if(typeof object.size==='number'&&object.size!==row.bytes){await object.body.cancel();throw new HTTPException(503,{message});}
  const bytes=new Uint8Array(await object.arrayBuffer());
  if(bytes.length!==row.bytes||await sha256Hex(bytes)!==row.digest)throw new HTTPException(503,{message});
  return bytes;
}
export async function assetRowsByIds<T>(env:Env,organisationId:string,ids:string[],columns:string,predicate:string):Promise<T[]>{
  const rows:T[]=[];
  for(let index=0;index<ids.length;index+=d1AssetQueryChunkSize){
    const chunk=ids.slice(index,index+d1AssetQueryChunkSize);
    const result=await env.DB.prepare(`SELECT ${columns} FROM estate_assets WHERE organisation_id=? AND ${predicate} AND id IN (${chunk.map(()=>'?').join(',')})`).bind(organisationId,...chunk).all<T>();
    rows.push(...result.results);
  }
  return rows;
}
export async function campaignAssetInventory(env:Env,organisationId:string,propertyId:string,brand:BrandVersionRow){
  const propertyAssets=(await env.DB.prepare("SELECT id,bytes,kind,content_type FROM estate_assets WHERE organisation_id=? AND property_id=? AND kind NOT IN ('voice_note','transcript') AND deleted_at IS NULL AND delete_requested_at IS NULL AND is_generated=0 ORDER BY created_at").bind(organisationId,propertyId).all<{id:string;bytes:number;kind:AssetKind;content_type:string}>()).results;
  const sourceIds=[...new Set(json<string[]>(brand.source_asset_ids,[]))];
  const brandAssets=await assetRowsByIds<{id:string;bytes:number;kind:AssetKind;content_type:string}>(env,organisationId,sourceIds,'id,bytes,kind,content_type','brand_version_id IS NOT NULL AND deleted_at IS NULL AND delete_requested_at IS NULL AND is_generated=0');
  if(brandAssets.length!==sourceIds.length)throw new HTTPException(409,{message:'An approved primary logo, font or other brand asset is unavailable. Restore the brand assets or activate a new brand version.'});
  return{propertyAssets,sourceIds,brandAssets};
}
export const optimisableCampaignPhoto=(asset:{kind:AssetKind;content_type:string;bytes:number})=>
  asset.kind==='photo'&&asset.bytes<=estateImageSourceMaxBytes&&['image/jpeg','image/png'].includes(asset.content_type);
export const campaignUnmodifiedBytesError='Selected assets that cannot be resized exceed the 20 MiB processing limit. Select fewer files or resize large photographs before uploading.';
export async function readRuntimeAsset(env:Env,asset:AssetRow):Promise<Uint8Array<ArrayBuffer>>{
  const object=await env.FILES.get(asset.storage_key);
  if(!object)throw new Error(`Asset unavailable: ${asset.id}`);
  if(typeof object.size==='number'&&object.size!==asset.bytes){
    await object.body.cancel();
    throw new Error(`Permanent job failure: Snapshotted asset failed integrity validation: ${asset.id}`);
  }
  const bytes=new Uint8Array(await object.arrayBuffer());
  if(bytes.length!==asset.bytes||await sha256Hex(bytes)!==asset.digest)throw new Error(`Permanent job failure: Snapshotted asset failed integrity validation: ${asset.id}`);
  return bytes;
}
export async function campaignRuntimeAssets(env:Env,assets:AssetRow[]):Promise<Array<{id:string;filename:string;kind:string;contentType:string;dataBase64:string}>>{
  const rawTotal=assets.reduce((total,asset)=>total+asset.bytes,0);
  const optimiseAllPhotos=rawTotal>estateCampaignMaxBytes;
  const candidates=new Set(assets.filter(asset=>optimisableCampaignPhoto(asset)&&(optimiseAllPhotos||asset.bytes>estateCampaignPhotoOptimiseBytes)));
  const unmodifiedBytes=assets.reduce((total,asset)=>total+(candidates.has(asset)?0:asset.bytes),0);
  if(unmodifiedBytes>estateCampaignMaxBytes)throw new Error(`Permanent job failure: ${campaignUnmodifiedBytesError}`);
  const images=env.ESTATE_IMAGES;
  if(candidates.size&&!images)throw new Error('Permanent job failure: Large campaign photographs require photo optimisation; configure ESTATE_IMAGES or select fewer files.');
  const profiles=[
    {maximum:2400,quality:82},
    {maximum:1800,quality:76},
    {maximum:1200,quality:68},
  ];
  // Load at most one original at a time. A smaller profile rereads its sources
  // so the originals and the outputs of previous passes do not build up in memory.
  for(const profile of profiles){
    const prepared=[];
    let remaining=estateCampaignMaxBytes-unmodifiedBytes;
    for(const asset of assets){
      const optimise=candidates.has(asset);
      if(optimise&&remaining===0)break;
      let bytes=await readRuntimeAsset(env,asset);
      if(optimise&&images){
        let response:Response;
        try{
          const source=new ReadableStream<Uint8Array>({start(controller){controller.enqueue(bytes);controller.close();}});
          const image=await images.input(source)
            .transform({width:profile.maximum,height:profile.maximum,fit:'scale-down'})
            .output({format:'image/jpeg',quality:profile.quality});
          response=image.response();
          if(!response.ok||image.contentType()!=='image/jpeg'){
            await response.body?.cancel();
            throw new Error('Invalid image output');
          }
        }catch{
          throw new Error(`Permanent job failure: Campaign photograph ${asset.filename} could not be optimised. Replace it with a valid JPEG or PNG.`);
        }
        // Drop the original before reading the transformed response.
        bytes=new Uint8Array();
        try{
          bytes=await boundedBody(response,remaining);
        }catch(error){
          if(!(error instanceof HTTPException)||error.status!==413)throw error;
          break;
        }
        if(!bytes.length)throw new Error(`Permanent job failure: Campaign photograph ${asset.filename} returned an empty optimised image.`);
        remaining-=bytes.length;
      }
      prepared.push({id:asset.id,filename:asset.filename,kind:asset.kind,
        contentType:optimise?'image/jpeg':asset.content_type,dataBase64:bytesToBase64(bytes)});
    }
    if(prepared.length===assets.length)return prepared;
  }
  throw new Error('Permanent job failure: Campaign photographs still exceed the 20 MB processing limit after optimisation; select fewer photographs.');
}
export async function estateCampaignInputBudget(env:Env,organisationId:string,propertyId:string,brandId:string){
  const brand=await env.DB.prepare("SELECT * FROM estate_brand_versions WHERE id=? AND organisation_id=? AND status='active'").bind(brandId,organisationId).first<BrandVersionRow>();
  if(!brand)throw new HTTPException(409,{message:'An agency administrator must activate the brand specification first'});
  const inventory=await campaignAssetInventory(env,organisationId,propertyId,brand),requiredBrandFiles=inventory.sourceIds.length,requiredBrandBytes=inventory.brandAssets.reduce((total,asset)=>total+asset.bytes,0),allPropertyFiles=inventory.propertyAssets.length,allPropertyBytes=inventory.propertyAssets.reduce((total,asset)=>total+asset.bytes,0);
  if(requiredBrandFiles>estateCampaignMaxFiles||requiredBrandBytes>estateCampaignMaxBytes)throw new HTTPException(413,{message:'Required active-brand assets exceed the campaign processing limit; activate a smaller brand asset set'});
  const optimisablePhotoBytes=inventory.propertyAssets.filter(optimisableCampaignPhoto).reduce((total,asset)=>total+asset.bytes,0);
  const nonOptimisableBytes=requiredBrandBytes+allPropertyBytes-optimisablePhotoBytes;
  const photoOptimisationAvailable=Boolean(env.ESTATE_IMAGES);
  const largePhotoWithoutOptimisation=!photoOptimisationAvailable&&inventory.propertyAssets.some(asset=>optimisableCampaignPhoto(asset)&&asset.bytes>estateCampaignPhotoOptimiseBytes);
  return{maxFiles:estateCampaignMaxFiles,maxBytes:estateCampaignMaxBytes,requiredBrandFiles,requiredBrandBytes,allPropertyFiles,allPropertyBytes,optimisablePhotoBytes,nonOptimisableBytes,photoOptimisationAvailable,selectionRequired:requiredBrandFiles+allPropertyFiles>estateCampaignMaxFiles||nonOptimisableBytes>estateCampaignMaxBytes||largePhotoWithoutOptimisation||(!photoOptimisationAvailable&&requiredBrandBytes+allPropertyBytes>estateCampaignMaxBytes)};
}
export async function campaignAssetIds(env:Env,organisationId:string,propertyId:string,brand:BrandVersionRow,requested?:string[]):Promise<{assetIds:string[];propertyAssetIds:string[];photoAssetIds:string[]}>{
  const {propertyAssets,sourceIds,brandAssets}=await campaignAssetInventory(env,organisationId,propertyId,brand);
  const propertyAssetIds=requested===undefined?propertyAssets.map(asset=>asset.id):[...new Set(requested)];
  if(requested&&propertyAssetIds.length!==requested.length)throw new HTTPException(400,{message:'Choose each available property asset only once'});
  const available=new Map(propertyAssets.map(asset=>[asset.id,asset]));
  if(propertyAssetIds.some(id=>!available.has(id)))throw new HTTPException(400,{message:'Choose only available assets from this property'});
  const assetIds=[...propertyAssetIds,...sourceIds];
  if(assetIds.length>estateCampaignMaxFiles)throw new HTTPException(413,{message:'Choose fewer property assets; campaigns can process at most 100 property and brand files together'});
  const selected=[...propertyAssetIds.map(id=>available.get(id)!),...brandAssets];
  const bytes=selected.reduce((total,asset)=>total+asset.bytes,0);
  const nonOptimisableBytes=selected.filter(asset=>!optimisableCampaignPhoto(asset)).reduce((total,asset)=>total+asset.bytes,0);
  if(nonOptimisableBytes>estateCampaignMaxBytes)throw new HTTPException(413,{message:campaignUnmodifiedBytesError});
  if((bytes>estateCampaignMaxBytes||selected.some(asset=>optimisableCampaignPhoto(asset)&&asset.bytes>estateCampaignPhotoOptimiseBytes))&&!env.ESTATE_IMAGES)throw new HTTPException(413,{message:'Large campaign photographs require photo optimisation. Configure ESTATE_IMAGES or select fewer files.'});
  return{assetIds,propertyAssetIds,photoAssetIds:propertyAssetIds.filter(id=>available.get(id)?.kind==='photo')};
}
/** Candidate photographs for a social video, with video-specific bounds and the active brand assets alongside. */
export interface SocialVideoSourceMeta { id:string;filename:string;kind:string;contentType:string;bytes:number;digest:string }
export async function socialVideoAssetSelection(env:Env,organisationId:string,propertyId:string,brand:BrandVersionRow,requested?:string[]){
  const photos=(await env.DB.prepare("SELECT id,bytes,filename,content_type,digest FROM estate_assets WHERE organisation_id=? AND property_id=? AND kind='photo' AND content_type IN ('image/jpeg','image/png') AND is_generated=0 AND deleted_at IS NULL AND delete_requested_at IS NULL ORDER BY created_at,id").bind(organisationId,propertyId).all<{id:string;bytes:number;filename:string;content_type:string;digest:string}>()).results;
  const eligible=photos.filter(photo=>photo.bytes>=1&&photo.bytes<=socialVideoLimits.perImageBytes);
  const selection=requested===undefined?eligible.map(photo=>photo.id):[...new Set(requested)];
  if(requested&&selection.length!==requested.length)throw new HTTPException(400,{message:'Choose each available property photograph only once'});
  const available=new Set(eligible.map(photo=>photo.id));
  if(selection.some(id=>!available.has(id)))throw new HTTPException(400,{message:'Choose only usable JPEG or PNG property photographs that are not pending deletion'});
  if(selection.length<socialVideoLimits.minimumPhotographs)throw new HTTPException(400,{message:`A social video needs at least ${String(socialVideoLimits.minimumPhotographs)} usable photographs`});
  if(selection.length>socialVideoLimits.candidatePhotographs)throw new HTTPException(413,{message:`Choose at most ${String(socialVideoLimits.candidatePhotographs)} candidate photographs`});
  if(requested===undefined&&photos.length>eligible.length)throw new HTTPException(413,{message:'Some photographs exceed the 20 MB per-image limit. Select the usable photographs explicitly.'});
  const sourceIds=[...new Set(json<string[]>(brand.source_asset_ids,[]))];
  const brandAssets=await assetRowsByIds<{id:string;bytes:number;digest:string;filename:string;content_type:string}>(env,organisationId,sourceIds,'*','brand_version_id IS NOT NULL AND deleted_at IS NULL AND delete_requested_at IS NULL AND is_generated=0');
  if(brandAssets.length!==sourceIds.length)throw new HTTPException(409,{message:'An approved primary logo, font or other brand asset is unavailable. Restore the brand assets or activate a new brand version.'});
  const photoRows=selection.map(id=>eligible.find(photo=>photo.id===id)!);
  const photoBytes=photoRows.reduce((total,photo)=>total+photo.bytes,0),brandBytes=brandAssets.reduce((total,asset)=>total+asset.bytes,0);
  if(photoBytes+brandBytes>socialVideoLimits.totalSourceBytes)throw new HTTPException(413,{message:'Candidate photographs and brand assets exceed the 250 MB social video processing limit; select fewer photographs'});
  const sources:SocialVideoSourceMeta[]=[...photoRows.map(photo=>({id:photo.id,filename:photo.filename,kind:'photo',contentType:photo.content_type,bytes:photo.bytes,digest:photo.digest})),...brandAssets.map(asset=>({id:asset.id,filename:asset.filename,kind:'brand',contentType:asset.content_type,bytes:asset.bytes,digest:asset.digest}))];
  return{assetIds:sources.map(source=>source.id),photoAssetIds:selection,sources,totalBytes:photoBytes+brandBytes};
}
export function assertSocialVideoNarration(env:Env,narration:{enabled:boolean;voiceId?:string}):{enabled:boolean;voiceId:string|null}{
  if(!narration.enabled)return{enabled:false,voiceId:null};
  if(!env.ELEVENLABS_API_KEY)throw new HTTPException(409,{message:'Narration is not configured for this deployment. Generate a music-only video or contact the agency administrator.'});
  const voiceId=narration.voiceId??undefined;
  if(!voiceId||!socialVideoVoices().voices.some(voice=>voice.id===voiceId))throw new HTTPException(400,{message:'Choose an approved narration voice'});
  return{enabled:true,voiceId};
}
export function socialVideoMusicTrack(env:Env,musicId:string):SocialVideoMusicTrack{
  const track=socialVideoMusic(env).tracks.find(entry=>entry.id===musicId);
  if(!track)throw new HTTPException(400,{message:'Choose a track from the approved music catalogue'});
  return track;
}
export async function assistantAssetSelection(env:Env,organisationId:string,propertyId:string,requested?:string[]){
  if(requested){
    const ids=[...new Set(requested)];
    if(ids.length!==requested.length)throw new HTTPException(400,{message:'Choose each property document only once'});
    const rows=await assetRowsByIds<AssetRow>(env,organisationId,ids,'*',"kind NOT IN ('photo','voice_note') AND deleted_at IS NULL AND delete_requested_at IS NULL");
    if(rows.length!==ids.length||rows.some(asset=>asset.property_id!==propertyId))throw new HTTPException(400,{message:'Choose only available documents from this property'});
    const byId=new Map(rows.map(asset=>[asset.id,asset])),assets=ids.map(id=>byId.get(id)!);
    const selectedBytes=assets.reduce((total,asset)=>total+asset.bytes,0);
    if(selectedBytes>estateCampaignMaxBytes)throw new HTTPException(413,{message:'Selected documents exceed the 20 MB assistant processing limit; choose fewer files'});
    return{assets,sourceSelection:{selectedCount:assets.length,selectedBytes,omittedCount:0,omittedBytes:0,omittedFilenames:[] as string[]}};
  }
  const available=(await env.DB.prepare("SELECT * FROM estate_assets WHERE organisation_id=? AND property_id=? AND deleted_at IS NULL AND delete_requested_at IS NULL AND kind NOT IN ('photo','voice_note') ORDER BY created_at DESC,id DESC").bind(organisationId,propertyId).all<AssetRow>()).results;
  const assets:AssetRow[]=[],omitted:AssetRow[]=[];let selectedBytes=0;
  for(const asset of available){if(assets.length>=estateCampaignMaxFiles||selectedBytes+asset.bytes>estateCampaignMaxBytes)omitted.push(asset);else{assets.push(asset);selectedBytes+=asset.bytes;}}
  return{assets,sourceSelection:{selectedCount:assets.length,selectedBytes,omittedCount:omitted.length,omittedBytes:omitted.reduce((total,asset)=>total+asset.bytes,0),omittedFilenames:omitted.slice(0,20).map(asset=>asset.filename)}};
}
export async function feature(env:Env,organisationId:string) { return Boolean(await env.DB.prepare('SELECT organisation_id FROM estate_settings WHERE organisation_id=? AND enabled=1').bind(organisationId).first()); }
export async function enabled(env:Env,p:Principal) { await membership(env,p); if(!p.organisationId||!await feature(env,p.organisationId))throw new HTTPException(404,{message:'Estate agents is not enabled for this agency'}); return p.organisationId; }
export function propertyActor(principal:Principal,organisationId:string):CrmPropertyActor{return{organisationId,userId:principal.userId};}
export function operationKey(c:Context<AppBindings>):string{
  const key=c.req.header('x-idempotency-key');
  if(!key)throw new HTTPException(400,{message:'An idempotency key is required for property changes.'});
  return z.uuid().parse(key);
}
export async function currentProperty(env:Env,actor:CrmPropertyActor,id:string,revision?:number,confirmed=false):Promise<PropertyRow>{
  const property=await crmPropertyGet(env,actor,id);
  if((revision!==undefined&&property.revision!==revision)||(confirmed&&property.facts_status!=='confirmed')||property.status==='archived'){
    throw new HTTPException(409,{message:'The current property facts changed. Refresh and try again.'});
  }
  return property;
}
export async function backgroundCanonical<T>(operation:()=>Promise<T>):Promise<T>{
  try{return await operation();}
  catch(error){
    if(error instanceof HTTPException&&error.status>=400&&error.status<500&&![408,429].includes(error.status)){
      throw new Error(`Permanent job failure: ${error.message}`,{cause:error});
    }
    throw error;
  }
}
export async function history(env:Env,p:Principal,action:string,target:string,propertyId:string|null,metadata:unknown={}) { await env.DB.prepare('INSERT INTO estate_history(id,organisation_id,property_id,actor_user_id,action,target_id,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?)').bind(crypto.randomUUID(),p.organisationId,propertyId,p.userId,action,target,JSON.stringify(metadata),now()).run(); }
export async function propertyHistory(env:Env,p:Principal,action:string,property:PropertyRow){
  const metadata=JSON.stringify({crmRevision:property.revision});
  await env.DB.prepare(`INSERT INTO estate_history(id,organisation_id,property_id,actor_user_id,action,target_id,metadata_json,created_at)
    SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM estate_history
      WHERE organisation_id=? AND property_id=? AND actor_user_id=? AND action=? AND target_id=? AND metadata_json=?)`)
    .bind(crypto.randomUUID(),property.organisation_id,property.id,p.userId,action,property.id,metadata,now(),property.organisation_id,property.id,p.userId,action,property.id,metadata).run();
}
export async function enqueue(env:EstateEnv,id:string) { await env.ESTATE_JOBS.getByName(id).enqueue(id); }
export const estateJobQueueHasRoom = (organisation: string) => `(SELECT COUNT(*) FROM estate_jobs pending
  WHERE pending.organisation_id=${organisation} AND pending.status IN ('queued','retry','running')
    AND pending.type<>'property_transcription'
    AND (pending.type<>'campaign_render' OR (CASE WHEN json_valid(pending.snapshot_json) THEN json_extract(pending.snapshot_json,'$.mode') END) IS NOT 'social_video')
  ) < ${String(estateJobQueueLimit)}`;

export function estateJobQueueFull(): HTTPException {
  return new HTTPException(429, { message: 'This agency’s Estate Agents job queue is full. Wait for a job to finish and try again.' });
}

export async function estateJobQueueAvailable(env: Env, organisationId: string): Promise<boolean> {
  return await env.DB.prepare(`SELECT ${estateJobQueueHasRoom('?')} AS available`).bind(organisationId).first('available') === 1;
}

export function ordinaryEstateJobInsert(env: Env, job: {
  id: string; organisationId: string; actor: string; type: Exclude<JobType, 'property_transcription'>; target: string;
  key: string | undefined; snapshot: unknown; timestamp: number;
}): D1PreparedStatement {
  return env.DB.prepare(`INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,idempotency_key,snapshot_json,created_at,updated_at)
    SELECT ?,?,?,?,?,'queued',?,?,?,? WHERE ${estateJobQueueHasRoom('?')}`)
    .bind(job.id, job.organisationId, job.actor, job.type, job.target, job.key ?? null,
      JSON.stringify(job.snapshot), job.timestamp, job.timestamp, job.organisationId);
}

export async function writeOrdinaryEstateJob(env: Env, job: D1PreparedStatement, related: D1PreparedStatement[] = []): Promise<void> {
  const [result] = await env.DB.batch([job, ...related]);
  if (!result?.meta.changes) throw estateJobQueueFull();
}

export function jobAccessChanged(error:unknown):boolean{return error instanceof Error&&error.message.includes('Estate job access changed');}
export function jobAssetUnavailable(error:unknown):boolean{return error instanceof Error&&error.message.includes('Estate job asset unavailable');}
export async function jobByIdempotencyKey(env:Env,organisationId:string,type:JobType,key:string|undefined):Promise<JobRow|undefined>{
  if(!key)return;
  return (await env.DB.prepare('SELECT * FROM estate_jobs WHERE organisation_id=? AND type=? AND idempotency_key=?').bind(organisationId,type,key).first<JobRow>())??undefined;
}
export function brandVersionLoader(env:Env,organisationId:string){
  return(id:string)=>env.DB.prepare('SELECT * FROM estate_brand_versions WHERE id=? AND organisation_id=?').bind(id,organisationId).first<BrandVersionRow>();
}
export function jobResult(job:Pick<JobRow,'id'|'status'>){return{id:job.id,status:job.status};}
export function jobResultStatus(job:Pick<JobRow,'status'>):200|202{return job.status==='succeeded'?200:202;}
export interface JobTarget<T>{job:Pick<JobRow,'id'|'status'>;target:T;reused:boolean}
export interface JobTargetOptions<T>{
  env:Env;
  organisationId:string;
  type:JobType;
  key:string|undefined;
  loadTarget:(targetId:string)=>Promise<T|null>;
  accept:(job:JobRow,target:T)=>boolean|Promise<boolean>;
  conflictMessage:string;
}
export async function existingJobTarget<T>(options:JobTargetOptions<T>):Promise<JobTarget<T>|undefined>{
  const job=await jobByIdempotencyKey(options.env,options.organisationId,options.type,options.key);
  if(!job)return;
  const target=await options.loadTarget(job.target_id);
  if(!target||!await options.accept(job,target))throw new HTTPException(409,{message:options.conflictMessage});
  return{job,target,reused:true};
}
export async function idempotentWrite(write:()=>Promise<unknown>,env:Env,organisationId:string,type:JobType,key:string|undefined,accept:(job:JobRow)=>boolean|Promise<boolean>,conflictMessage='This idempotency key belongs to another property or campaign'):Promise<JobRow|undefined>{
  try{await write();return;}
  catch(error){
    const prior=await jobByIdempotencyKey(env,organisationId,type,key);
    if(prior){
      if(!await accept(prior))throw new HTTPException(409,{message:conflictMessage});
      return prior;
    }
    if(jobAccessChanged(error))throw new HTTPException(409,{message:'Estate Agents access changed before the job was queued. Refresh and try again.'});
    if(jobAssetUnavailable(error))throw new HTTPException(409,{message:'A selected asset is no longer available. Refresh and choose the current files.'});
    throw error;
  }
}
export interface WriteJobTargetOptions<T> extends JobTargetOptions<T>{
  jobId:string;
  targetId:string;
  write:()=>Promise<unknown>;
  missingWriteMessage:string;
  verifyJobWritten?:boolean;
}
export async function writeAndEnqueueJobTarget<T>(options:WriteJobTargetOptions<T>):Promise<JobTarget<T>>{
  const acceptsJob=async(job:JobRow)=>{
    const target=await options.loadTarget(job.target_id);
    return target?options.accept(job,target):false;
  };
  const raced=await idempotentWrite(options.write,options.env,options.organisationId,options.type,options.key,acceptsJob,options.conflictMessage);
  if(raced){
    const target=await options.loadTarget(raced.target_id);
    if(!target||!await options.accept(raced,target))throw new HTTPException(409,{message:options.conflictMessage});
    return{job:raced,target,reused:true};
  }
  let queued:JobRow|undefined;
  if(options.verifyJobWritten){
    queued=(await options.env.DB.prepare('SELECT * FROM estate_jobs WHERE id=? AND organisation_id=?').bind(options.jobId,options.organisationId).first<JobRow>())??undefined;
    if(!queued){
      const winner=await existingJobTarget(options);
      if(winner)return winner;
      throw new HTTPException(409,{message:options.missingWriteMessage});
    }
  }
  await enqueue(options.env,options.jobId);
  const target=await options.loadTarget(options.targetId);
  if(!target)throw new HTTPException(409,{message:options.missingWriteMessage});
  return{job:queued??{id:options.jobId,status:'queued'},target,reused:false};
}

/** Load narration retained by the immediately preceding campaign version. */
export async function inheritedSocialVideoNarration(env:EstateEnv,organisationId:string,targetCampaignId:string,sourceCampaignId:unknown):Promise<SocialVideoNarrationCheckpoint[]>{
  if(typeof sourceCampaignId!=='string'||!z.uuid().safeParse(sourceCampaignId).success)return[];
  const files=await env.DB.prepare(`
    SELECT file.id,file.campaign_id,file.kind,file.filename,file.content_type,file.storage_key,file.bytes,file.digest
    FROM estate_campaign_files file
    JOIN estate_campaigns source ON source.id=file.campaign_id AND source.organisation_id=file.organisation_id
    JOIN estate_campaigns target ON target.id=? AND target.organisation_id=source.organisation_id AND target.property_id=source.property_id
    WHERE source.id=? AND source.organisation_id=?
      AND json_extract(source.content_json,'$.kind')='social_video'
      AND file.kind IN ('video-narration','video-narration-timing')
  `).bind(targetCampaignId,sourceCampaignId,organisationId).all<CampaignFileRow>();
  const byFilename=new Map(files.results.map(file=>[file.filename,file]));
  const checkpoints:SocialVideoNarrationCheckpoint[]=[];
  for(const duration of [30,60] as const){
    const audio=byFilename.get(`social-video-${String(duration)}-narration.mp3`);
    const timing=byFilename.get(`social-video-${String(duration)}-timing.json`);
    if(!audio||!timing||audio.kind!=='video-narration'||audio.content_type!=='audio/mpeg'||timing.kind!=='video-narration-timing'||timing.content_type!=='application/json')continue;
    if(timing.bytes<1||timing.bytes>20000||!/^[0-9a-f]{64}$/.test(timing.digest))continue;
    const object=await env.FILES.get(timing.storage_key);
    if(!object)continue;
    if(typeof object.size==='number'&&object.size!==timing.bytes){await object.body.cancel();continue;}
    try{
      const bytes=await boundedBody(new Response(object.body),20000);
      if(bytes.length!==timing.bytes||await sha256Hex(bytes)!==timing.digest)continue;
      const timingText=new TextDecoder('utf-8',{fatal:true,ignoreBOM:false}).decode(bytes);
      const parsed=socialVideoNarrationTiming.safeParse(JSON.parse(timingText));
      if(parsed.success)checkpoints.push({key:parsed.data.cacheKey,audioReceiptId:audio.id,timing:timingText});
    }catch{/* Invalid retained artefacts fall back to fresh synthesis. */}
  }
  return checkpoints;
}

