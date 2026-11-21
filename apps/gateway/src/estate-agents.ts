import { DurableObject } from 'cloudflare:workers';
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import Ajv2020 from 'ajv/dist/2020.js';
import brandSpecSchema from '../../../runtime/estate/brand-spec.schema.json' with { type: 'json' };
import { estateAssistantMessageSchema, estateCampaignContentSchema, estatePropertyCategory, estateSocialVideoConfigSchema, estateSocialVideoContentSchema } from '@dsh-office/estate-agents/contracts';
import {
  socialVideoCreateInput,
  socialVideoDailyGenerationLimit,
  socialVideoEditInput,
  socialVideoEnabled,
  socialVideoFamilyOf,
  socialVideoFamilySql,
  socialVideoInternalKinds,
  socialVideoLimits,
  socialVideoMaxFileBytes,
  socialVideoMusic,
  socialVideoVideoKinds,
  socialVideoVoices,
  socialVideoCoordinatorName,
  type SocialVideoMusicTrack,
} from './social-video.js';
import { audit, membership } from './db.js';
import { valuationLearning } from './valuation-learning.js';
import {
  crmPropertyConfirm,
  crmPropertyCreate,
  crmPropertyGet,
  crmPropertyList,
  crmPropertySuggest,
  crmPropertyUpdate,
  type CrmPropertyActor,
  type CrmPropertyRow,
} from './crm-property-store.js';
import { brandExportsMatchSpecification, campaignExportsMatchContent, exportManifestComplete, validGeneratedExport } from './estate-exports.js';
import { deleteEstateStorageObject } from './estate-storage-cleanup.js';
import { estateReceipt, replayEstateReceipt, writeEstateReceipt } from './estate-receipts.js';
import { estateContentType } from './estate-content-type.js';
import { crmBrochureAlarmWorkMilliseconds, runCrmBrochureJob } from './crm-integration.js';
import { modelConfigured } from './model.js';
import { registerEstateDraftMaterial } from './estate-draft-material.js';
import { enrichVoiceSuggestions, registerEstateVoice, runEstateTranscription } from './estate-voice.js';
import { estateWorkflow, estateWorkflowFilters, estateWorkflowMatches, estateWorkflowRows, type EstateWorkflowRow } from './estate-workflow.js';
import { boundedBody, boundedJson, decodeURIComponentHeader, hash, integerLimit, now, safeFilename, sha256Hex, privateFileResponse, bytesToBase64 } from './security.js';
import type { AppBindings, Env, Principal } from './types.js';

type EstateEnv = Env;
type JsonObject = Record<string,unknown>;

type AssetKind = 'photo'|'floor_plan'|'ber'|'particulars'|'brand'|'font'|'logo'|'guideline'|'example'|'generated_spec'|'other'|'voice_note'|'transcript';
interface AssetRow { id:string; organisation_id:string; property_id:string|null; brand_version_id:string|null; kind:AssetKind; filename:string; content_type:string; storage_key:string; bytes:number; digest:string; created_by:string; created_at:number; delete_requested_at:number|null; deleted_at:number|null; is_generated:number; generated_by_job_id:string|null }
type JobType = 'brand_analysis'|'property_extraction'|'property_assistant'|'campaign_render'|'property_transcription';
interface JobRow { id:string; organisation_id:string; actor_user_id:string; type:JobType; target_id:string; status:string; attempts:number; snapshot_json:string; result_json:string|null; error:string|null; created_at:number; started_at:number|null; finished_at:number|null; retry_of:string|null }
const estateJobCoordinatorPrefix = 'estate-job-agency:';
const estateJobWaitMilliseconds = 10_000;
const estateJobCleanupMilliseconds = 60_000;
const estateJobQueueLimit = 20;
interface EstateJobLease { jobId: string; token: string; deadline: number; reclaiming: boolean }
type PropertyRow = CrmPropertyRow;
const thumbnailSourceMaxBytes = 20_000_000;
// The largest accepted JSON mutation is a reviewed brand specification: its
// schema permits roughly 600 KiB of text. Leave room for JSON structure while
// rejecting edge-sized bodies before they are fully buffered and parsed.
const estateJsonMaximumBytes = 1024 * 1024;
const thumbnailMaxBytes = 512 * 1024;
const thumbnailSources = "asset.kind='photo' AND asset.content_type IN ('image/jpeg','image/png') AND asset.bytes BETWEEN 1 AND ?";
const thumbnailCacheName = 'estate-photo-thumbnails-v1';
const thumbnailHeaders = { 'content-type': 'image/webp', 'cache-control': 'private, max-age=604800', 'vary': 'Cookie' };
interface BrandVersionRow { id:string; organisation_id:string; version:number; revision:number; status:string; source_asset_ids:string; human_specification:string|null; specification_json:string|null; observations_json:string; conflicts_json:string; missing_assets_json:string; created_at:number; activated_at:number|null; analysis_job_id:string|null }
interface CampaignRow { id:string; organisation_id:string; property_id:string; brand_version_id:string; version:number; revision:number; property_revision:number; status:string; content_json:string; issues_json:string; photo_order_json:string; crops_json:string; asset_ids:string; created_at:number; updated_at:number; approved_by:string|null; approved_at:number|null }
interface CampaignJoinedRow extends CampaignRow { current_property_revision:number; current_property_status:string; brand_status:string; facts_status:string }
interface JobTargetRow { id:string; type:JobType; target_id:string }
interface CampaignFileRow { id:string; campaign_id:string; kind:string; filename:string; content_type:string; storage_key:string; bytes:number; digest:string }
interface HistoryQueryRow { action:string; targetId:string; metadata_json:string; createdAt:number; actorUserId:string }
interface PropertyMessageRow { id:string; user_id:string; role:string; content:string; job_id:string; created_at:number }
interface BrandLayout { width:number; height:number; unit:string; orientation:string; heroRatio:number; template?:'editorial-a4' }
interface BrandSpecification {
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
interface BrandAnalysisSnapshot { assetIds?:string[]; sourceBrandId?:string; editFingerprint?:string }
interface ExtractionSnapshot { property?:{revision?:number} }
interface CampaignSnapshot { property?:{id?:unknown;revision?:unknown}; brand?:{id?:unknown;revision?:unknown} }
interface EstateRuntimeInput { type:'brand-analysis'|'property-extraction'|'property-assistant'|'campaign-render'; organisationId:string; payload:unknown; assets:Array<{id:string;filename:string;kind:string;contentType:string;dataBase64:string}> }
interface BrokerUploadReceipt { id:string;key:string;filename:string;kind:string;contentType:string;bytes:number;digest:string }
interface EstateRuntimeOutput { result:unknown; files?:Array<{filename:string;kind:string;contentType:string;dataBase64:string}>; uploads?:BrokerUploadReceipt[] }
interface SocialVideoNarrationCheckpoint { key:string; audioReceiptId:string; timing:string }
interface CampaignRuntimeAsset { asset:AssetRow; bytes:Uint8Array; optimised:boolean }

async function cleanupSocialVideoAttempt(env:Env,organisationId:string,jobId:string):Promise<boolean>{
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

async function commitSocialVideoAttempt(env:Env,organisationId:string,jobId:string,artefactBytes:number):Promise<boolean>{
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

async function abortSocialVideoAdmission(env:Env,organisationId:string,jobId:string):Promise<boolean>{
  const coordinator=env.ESTATE_JOBS.getByName(socialVideoCoordinatorName(organisationId));
  let lastError:unknown;
  for(let attempt=0;attempt<3;attempt+=1){
    try{return await coordinator.svAbortAdmission({jobId});}
    catch(error){lastError=error;}
  }
  console.error(JSON.stringify({event:'social_video_admission_rollback_failed',jobId,category:lastError instanceof Error?lastError.name:'Unknown'}));
  throw lastError;
}

const allowedContentTypes = new Set([
  'application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document','image/png','image/jpeg','image/svg+xml',
  'font/ttf','font/otf','font/woff','font/woff2','application/font-sfnt','application/octet-stream',
]);
const estateCampaignMaxFiles=100;
const estateCampaignMaxBytes=20*1024*1024;
const estateCampaignPhotoOptimiseBytes=2*1024*1024;
const estateCampaignPageDefault=20;
const estateCampaignPageMaximum=50;
const d1AssetQueryChunkSize=90;
const socialVideoNarrationTiming=z.object({
  cacheKey:z.string().length(64),modelId:z.string().min(1).max(100),voiceId:z.string().min(8).max(200),
  totalSeconds:z.number().nonnegative().max(60),sentences:z.array(z.object({text:z.string(),factKeys:z.array(z.string()),start:z.number().nonnegative(),end:z.number().nonnegative()}).loose()).max(60),
}).loose();
const recoverableEstateJobCondition=`(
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
const estatePhotoOrder=z.array(z.uuid()).max(estateCampaignMaxFiles).refine(ids=>new Set(ids).size===ids.length,'Photograph order must contain each photo only once');
const estateCropRectangle=z.object({
  x:z.number().min(0).lt(1).optional(),y:z.number().min(0).lt(1).optional(),
  width:z.number().positive().max(1).optional(),height:z.number().positive().max(1).optional(),
  w:z.number().positive().max(1).optional(),h:z.number().positive().max(1).optional(),
}).strict().refine(value=>(value.x??0)+(value.width??value.w??1)<=1.00001&&(value.y??0)+(value.height??value.h??1)<=1.00001,'Crop rectangle must stay inside the photograph');
const estateCrop=z.union([z.enum(['centre','top','bottom','left','right']),estateCropRectangle]);
const estateCrops=z.record(z.uuid(),estateCrop);
const jobRowAccessGuard=(alias:string)=>`EXISTS(SELECT 1 FROM memberships access JOIN estate_settings settings ON settings.organisation_id=access.organisation_id JOIN organisations organisation ON organisation.id=access.organisation_id WHERE access.organisation_id=${alias}.organisation_id AND access.user_id=${alias}.actor_user_id AND access.status='active' AND settings.enabled=1 AND organisation.deleted_at IS NULL)`;
const factsValue=z.record(z.string().max(100),z.unknown()).refine(value=>new TextEncoder().encode(JSON.stringify(value)).length<=64*1024,'Property facts exceed 64 KB');
const marketingType=z.enum(['sale','letting']);
export const estatePropertyListType=z.enum([...marketingType.options,'auction']);
const propertyInput = z.object({
  address:z.string().trim().min(3).max(500), category:estatePropertyCategory.nullable().optional(),
  marketingType, isAuction:z.boolean().optional(), price:z.number().int().nonnegative().max(1_000_000_000).nullable().optional(),
  priceQualifier:z.string().trim().max(100).nullable().optional(), bedrooms:z.number().int().nonnegative().max(100).nullable().optional(),
  bathrooms:z.number().int().nonnegative().max(100).nullable().optional(), facts:factsValue.default({}),
}).strict();
const mutableProperty = propertyInput.partial().extend({ revision:z.number().int().positive(), status:z.literal('draft').optional(), facts:factsValue.optional() }).strict();
function validateListingType(type:z.infer<typeof marketingType>,isAuction:boolean){
  if(isAuction&&type!=='sale')throw new HTTPException(400,{message:'Only properties for sale can be listed for auction.'});
}
const campaignContent = estateCampaignContentSchema;
const brandResult = z.object({ humanSpecification:z.string().min(1).max(100000), specification:z.record(z.string(),z.unknown()), observations:z.array(z.unknown()).max(500).default([]), conflicts:z.array(z.unknown()).max(500).default([]), missingAssets:z.array(z.unknown()).max(500).default([]) }).strict();
const campaignResult = z.object({ content:campaignContent, issues:z.array(z.object({ code:z.string().max(100), message:z.string().max(1000), blocking:z.boolean() }).strict()).max(200).default([]) }).strict();
const socialVideoIssues = z.array(z.object({ code:z.string().max(100), message:z.string().max(1000), blocking:z.boolean() }).strict()).max(200).default([]);
const extractionResult=z.object({suggestions:z.array(z.object({field:z.string().min(1).max(100),value:z.unknown(),sourceAssetId:z.string().min(1).max(100),page:z.number().int().positive().nullable().optional(),sourceText:z.string().min(1).max(1000),confidence:z.number().min(0).max(1),voiceSource:z.object({sourceAssetId:z.string(),transcriptRevision:z.number().int().positive(),start:z.number().nonnegative(),end:z.number().nonnegative()}).strict().optional()}).strict()).max(500),conflicts:z.array(z.object({field:z.string().max(100),message:z.string().max(1000),sourceAssetIds:z.array(z.string()).max(20)}).strict()).max(200).default([])}).strict();
const assistantResult=z.object({answer:z.string().min(1).max(50000)}).strict();
const validateBrandSpecification = new Ajv2020({ allErrors:true }).compile(brandSpecSchema);
const isBrandSpecification=(value:unknown):value is BrandSpecification=>validateBrandSpecification(value);

function json<T>(value:string|T|null|undefined,fallback:T):T { if(value===null||value===undefined||value==='')return fallback;if(typeof value!=='string')return value;try{return JSON.parse(value) as T;}catch{return fallback;} }
function canonicalJson(value:unknown):unknown{
  if(Array.isArray(value))return value.map(canonicalJson);
  if(value!==null&&typeof value==='object')return Object.fromEntries(Object.entries(value as JsonObject).sort(([left],[right])=>left<right?-1:left>right?1:0).map(([key,item])=>[key,canonicalJson(item)]));
  return value;
}
function readableBrandSpecification(specification:BrandSpecification):string{
  const inline=(value:unknown)=>String(value??'').replace(/\s+/g,' ').trim(),asset=(value:unknown)=>inline(value)||'not supplied',lines=[`# ${inline(specification.agencyName)} brand specification`,'',`Schema version: ${specification.schemaVersion}`,`Confidence: ${specification.confidence}`,'','## Colours',...Object.entries(specification.colours).map(([name,value])=>`- ${name}: ${inline(value)}`),'','## Typography',`- Heading: ${inline(specification.typography.heading.family)}; weight ${specification.typography.heading.weight}; fallbacks ${specification.typography.heading.fallbacks.map(inline).join(', ')}`,`- Body: ${inline(specification.typography.body.family)}; weight ${specification.typography.body.weight}; fallbacks ${specification.typography.body.fallbacks.map(inline).join(', ')}`,'','## Logos',`- Primary asset: ${asset(specification.logos.primaryAssetId)}`,`- Dark-background asset: ${asset(specification.logos.darkAssetId)}`,`- Placement: ${specification.logos.placement}`,`- Minimum width: ${specification.logos.minimumWidthPx}px`,`- Clear-space ratio: ${specification.logos.clearSpaceRatio}`,'','## Spacing and grid',`- Base spacing unit: ${specification.spacing.unitPx}px`,`- Page margins (top, right, bottom, left): ${specification.spacing.pageMarginsMm.join(', ')}mm`,`- Grid: ${specification.spacing.gridColumns} columns; ${specification.spacing.gutterMm}mm gutter`,'','## Layouts'];
  const labels:Record<string,string>={brochure:'Brochure',windowCard:'Window card',socialSquare:'Social square',socialPortrait:'Social portrait'};for(const [channel,set] of Object.entries(specification.layouts)) {lines.push('',`### ${channel[0]!.toUpperCase()}${channel.slice(1)}`);for(const [name,layout] of Object.entries(set))lines.push(`- ${labels[name]??name}: ${layout.width} × ${layout.height}${layout.unit}; ${layout.orientation}; hero ratio ${layout.heroRatio}${layout.template ? `; template ${layout.template}` : '; template standard'}`);}
  lines.push('','## Imagery',`- Crop: ${specification.imagery.crop}`,`- Corner radius: ${specification.imagery.cornerRadiusPx}px`,`- Overlay opacity: ${specification.imagery.overlayOpacity}`,'','## Content',`- Tone: ${inline(specification.content.tone)}`,`- Feature style: ${specification.content.featureStyle}`,`- Prohibited claims: ${specification.content.prohibitedClaims.length?specification.content.prohibitedClaims.map(inline).join('; '):'none'}`,'','## Footer',`- Show licence number: ${specification.footer.showLicenceNumber?'yes':'no'}`,`- Alignment: ${specification.footer.alignment}`,`- Contact lines: ${specification.footer.contactLines.length?specification.footer.contactLines.map(inline).join(' | '):'none'}`,'','## BER',`- Placement: ${specification.ber.placement}`,`- Minimum width: ${specification.ber.minimumWidthMm}mm`,`- Background: ${specification.ber.background}`,'','## Evidence');
  if(!specification.evidence.length)lines.push('- No source-backed rules recorded.');else for(const item of specification.evidence)lines.push(`- [${item.status}] Asset ${asset(item.assetId)} — ${inline(item.rule)}: ${inline(item.detail)}`);
  lines.push('','## Review warnings',...(specification.warnings.length?specification.warnings.map((warning:unknown)=>`- ${inline(warning)}`):['- None']));return lines.join('\n');
}
function propertyView(row:PropertyRow,factConflicts:unknown[]=[]){return{id:row.id,address:row.address,category:row.category,marketingType:row.marketing_type,isAuction:row.is_auction===1,price:row.price,priceQualifier:row.price_qualifier,bedrooms:row.bedrooms,bathrooms:row.bathrooms,status:row.status,archiveBlockedReason:row.archive_blocked_reason,facts:json<JsonObject>(row.facts_json,{}),factSuggestions:json<unknown[]>(row.fact_suggestions_json,[]),factConflicts,factsStatus:row.facts_status,revision:row.revision,createdAt:row.created_at,updatedAt:row.updated_at};}
function assetView(row:AssetRow) { return { id:row.id,propertyId:row.property_id,brandVersionId:row.brand_version_id,kind:row.kind,filename:row.filename,contentType:row.content_type,bytes:row.bytes,digest:row.digest,createdAt:row.created_at,...(row.property_id?{downloadUrl:`/api/estate-agents/properties/${row.property_id}/assets/${row.id}`}:{}) }; }
function jobView(row:JobRow){return{id:row.id,type:row.type,targetId:row.target_id,status:row.status,attempts:row.attempts,error:row.error,result:json<unknown>(row.result_json,null),createdAt:row.created_at,startedAt:row.started_at,finishedAt:row.finished_at};}
function brandView(row:BrandVersionRow) { const specification=json<unknown>(row.specification_json,null);return { id:row.id,version:row.version,revision:row.revision,status:row.status,sourceAssetIds:json<string[]>(row.source_asset_ids,[]),humanSpecification:isBrandSpecification(specification)?readableBrandSpecification(specification):row.human_specification,specification,observations:json<unknown[]>(row.observations_json,[]),conflicts:json<unknown[]>(row.conflicts_json,[]),missingAssets:json<unknown[]>(row.missing_assets_json,[]),createdAt:row.created_at,activatedAt:row.activated_at }; }
function campaignView(row:CampaignRow) { const state=row as Partial<CampaignJoinedRow>,stale=state.current_property_revision!==undefined&&(state.current_property_revision!==row.property_revision||state.current_property_status==='archived'||state.facts_status!=='confirmed'||state.brand_status!=='active');return { id:row.id,propertyId:row.property_id,brandVersionId:row.brand_version_id,version:row.version,revision:row.revision,propertyRevision:row.property_revision,status:row.status,family:socialVideoFamilyOf(row.content_json),content:json<JsonObject>(row.content_json,{}),issues:json<unknown[]>(row.issues_json,[]),photoOrder:json<string[]>(row.photo_order_json,[]),crops:json<JsonObject>(row.crops_json,{}),assetIds:json<string[]>(row.asset_ids,[]),stale,approvalEligible:row.status==='ready'&&!stale&&state.current_property_revision!==undefined,createdAt:row.created_at,updatedAt:row.updated_at,approvedBy:row.approved_by,approvedAt:row.approved_at }; }
function campaignFileView(campaign:CampaignRow,file:CampaignFileRow){const previewUrl=`/api/estate-agents/campaigns/${campaign.id}/preview/${file.id}`,downloadUrl=`/api/estate-agents/campaigns/${campaign.id}/download/${file.id}`,publicVideo=socialVideoVideoKinds.has(file.kind)&&['video/mp4','image/jpeg'].includes(file.content_type),socialPreview=file.kind==='social'&&['image/png','image/jpeg'].includes(file.content_type),internalVideo=socialVideoInternalKinds.has(file.kind);return{id:file.id,kind:file.kind,filename:file.filename,contentType:file.content_type,bytes:file.bytes,digest:file.digest,...(internalVideo?{}:file.kind==='preview'?{previewUrl}:socialPreview||publicVideo?{previewUrl,downloadUrl}:{downloadUrl})};}
async function assertCampaignPropertyCurrent(env:Env,actor:CrmPropertyActor,campaign:Pick<CampaignRow,'property_id'|'property_revision'>){
  // CRM and D1 cannot commit atomically. Pin local artefacts to a CRM revision here and recheck again whenever they are served.
  return currentProperty(env,actor,campaign.property_id,campaign.property_revision,true);
}
function campaignSnapshotMatches(snapshot:CampaignSnapshot,campaign:{property_id:string;property_revision:number;brand_version_id:string;brand_revision:number;brand_status:string}):boolean{
  return snapshot.property?.id===campaign.property_id&&snapshot.property.revision===campaign.property_revision
    &&snapshot.brand?.id===campaign.brand_version_id&&snapshot.brand.revision===campaign.brand_revision&&campaign.brand_status==='active';
}
async function verifiedCampaignFileBytes(env:Env,row:CampaignFileRow,message:string):Promise<Uint8Array>{
  const byteCap=socialVideoVideoKinds.has(row.kind)?socialVideoMaxFileBytes(row.kind):estateCampaignMaxBytes;
  if(!Number.isSafeInteger(row.bytes)||row.bytes<1||row.bytes>byteCap)throw new HTTPException(503,{message});
  const object=await env.FILES.get(row.storage_key);if(!object)throw new HTTPException(503,{message});
  if(typeof object.size==='number'&&object.size!==row.bytes){await object.body.cancel();throw new HTTPException(503,{message});}
  const bytes=new Uint8Array(await object.arrayBuffer());
  if(bytes.length!==row.bytes||await sha256Hex(bytes)!==row.digest)throw new HTTPException(503,{message});
  return bytes;
}
async function assetRowsByIds<T>(env:Env,organisationId:string,ids:string[],columns:string,predicate:string):Promise<T[]>{
  const rows:T[]=[];
  for(let index=0;index<ids.length;index+=d1AssetQueryChunkSize){
    const chunk=ids.slice(index,index+d1AssetQueryChunkSize);
    const result=await env.DB.prepare(`SELECT ${columns} FROM estate_assets WHERE organisation_id=? AND ${predicate} AND id IN (${chunk.map(()=>'?').join(',')})`).bind(organisationId,...chunk).all<T>();
    rows.push(...result.results);
  }
  return rows;
}
async function campaignAssetInventory(env:Env,organisationId:string,propertyId:string,brand:BrandVersionRow){
  const propertyAssets=(await env.DB.prepare("SELECT id,bytes,kind,content_type FROM estate_assets WHERE organisation_id=? AND property_id=? AND kind NOT IN ('voice_note','transcript') AND deleted_at IS NULL AND delete_requested_at IS NULL AND is_generated=0 ORDER BY created_at").bind(organisationId,propertyId).all<{id:string;bytes:number;kind:AssetKind;content_type:string}>()).results;
  const sourceIds=[...new Set(json<string[]>(brand.source_asset_ids,[]))];
  const brandAssets=await assetRowsByIds<{id:string;bytes:number;kind:AssetKind;content_type:string}>(env,organisationId,sourceIds,'id,bytes,kind,content_type','brand_version_id IS NOT NULL AND deleted_at IS NULL AND delete_requested_at IS NULL AND is_generated=0');
  if(brandAssets.length!==sourceIds.length)throw new HTTPException(409,{message:'An approved primary logo, font or other brand asset is unavailable. Restore the brand assets or activate a new brand version.'});
  return{propertyAssets,sourceIds,brandAssets};
}
const optimisableCampaignPhoto=(asset:{kind:AssetKind;content_type:string})=>asset.kind==='photo'&&['image/jpeg','image/png'].includes(asset.content_type);
async function campaignRuntimeAssets(env:Env,assets:AssetRow[]):Promise<Array<{id:string;filename:string;kind:string;contentType:string;dataBase64:string}>>{
  const loaded:CampaignRuntimeAsset[]=[];
  for(let offset=0;offset<assets.length;offset+=4){
    loaded.push(...await Promise.all(assets.slice(offset,offset+4).map(async asset=>{
      const object=await env.FILES.get(asset.storage_key);
      if(!object)throw new Error(`Asset unavailable: ${asset.id}`);
      if(typeof object.size==='number'&&object.size!==asset.bytes){await object.body.cancel();throw new Error(`Permanent job failure: Snapshotted asset failed integrity validation: ${asset.id}`);}
      const bytes=new Uint8Array(await object.arrayBuffer());
      if(bytes.length!==asset.bytes||await sha256Hex(bytes)!==asset.digest)throw new Error(`Permanent job failure: Snapshotted asset failed integrity validation: ${asset.id}`);
      return {asset,bytes,optimised:false};
    })));
  }
  const nonPhotoBytes=loaded.filter(item=>!optimisableCampaignPhoto(item.asset)).reduce((total,item)=>total+item.bytes.length,0);
  if(nonPhotoBytes>estateCampaignMaxBytes)throw new Error('Permanent job failure: Selected non-photo assets exceed the 20 MB processing limit; select fewer property or brand files.');
  const originals=loaded.map(item=>item.bytes),profiles=[
    {maximum:2400,quality:82},
    {maximum:1800,quality:76},
    {maximum:1200,quality:68},
  ];
  const rawTotal=loaded.reduce((total,item)=>total+item.bytes.length,0);
  const requiresOptimisation=rawTotal>estateCampaignMaxBytes;
  const candidates=loaded.map((item,index)=>({item,index})).filter(({item})=>optimisableCampaignPhoto(item.asset)&&(requiresOptimisation||item.bytes.length>estateCampaignPhotoOptimiseBytes));
  if(candidates.length&&!env.ESTATE_IMAGES)throw new Error('Permanent job failure: Large campaign photographs require photo optimisation; configure ESTATE_IMAGES or select fewer files.');
  for(const profile of profiles){
    for(const candidate of loaded.map((item,index)=>({item,index})).filter(({item,index})=>requiresOptimisation?optimisableCampaignPhoto(item.asset):candidates.some(value=>value.index===index))){
      const original=originals[candidate.index]!;
      let bytes:Uint8Array;
      try{
        const image=await env.ESTATE_IMAGES!.input(new Blob([original]).stream() as ReadableStream<Uint8Array>)
          .transform({width:profile.maximum,height:profile.maximum,fit:'scale-down'})
          .output({format:'image/jpeg',quality:profile.quality});
        const response=image.response();
        if(!response.ok||image.contentType()!=='image/jpeg')throw new Error('Invalid image output');
        bytes=await boundedBody(response,estateCampaignMaxBytes);
        if(!bytes.length)throw new Error('Empty image output');
      }catch{
        throw new Error(`Permanent job failure: Campaign photograph ${candidate.item.asset.filename} could not be optimised. Replace it with a valid JPEG or PNG.`);
      }
      candidate.item.bytes=bytes;
      candidate.item.optimised=true;
    }
    const total=loaded.reduce((sum,item)=>sum+item.bytes.length,0);
    if(total<=estateCampaignMaxBytes)return loaded.map(item=>({
      id:item.asset.id,filename:item.asset.filename,kind:item.asset.kind,
      contentType:item.optimised?'image/jpeg':item.asset.content_type,
      dataBase64:bytesToBase64(item.bytes),
    }));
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
async function campaignAssetIds(env:Env,organisationId:string,propertyId:string,brand:BrandVersionRow,requested?:string[]):Promise<{assetIds:string[];propertyAssetIds:string[];photoAssetIds:string[]}>{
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
  if(nonOptimisableBytes>estateCampaignMaxBytes)throw new HTTPException(413,{message:'Selected non-photo assets exceed the 20 MB processing limit; select fewer property or brand files'});
  if((bytes>estateCampaignMaxBytes||selected.some(asset=>optimisableCampaignPhoto(asset)&&asset.bytes>estateCampaignPhotoOptimiseBytes))&&!env.ESTATE_IMAGES)throw new HTTPException(413,{message:'Large campaign photographs require photo optimisation. Configure ESTATE_IMAGES or select fewer files.'});
  return{assetIds,propertyAssetIds,photoAssetIds:propertyAssetIds.filter(id=>available.get(id)?.kind==='photo')};
}
/** Candidate photographs for a social video, with video-specific bounds and the active brand assets alongside. */
interface SocialVideoSourceMeta { id:string;filename:string;kind:string;contentType:string;bytes:number;digest:string }
async function socialVideoAssetSelection(env:Env,organisationId:string,propertyId:string,brand:BrandVersionRow,requested?:string[]){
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
function assertSocialVideoNarration(env:Env,narration:{enabled:boolean;voiceId?:string}):{enabled:boolean;voiceId:string|null}{
  if(!narration.enabled)return{enabled:false,voiceId:null};
  if(!env.ELEVENLABS_API_KEY)throw new HTTPException(409,{message:'Narration is not configured for this deployment. Generate a music-only video or contact the agency administrator.'});
  const voiceId=narration.voiceId??undefined;
  if(!voiceId||!socialVideoVoices().voices.some(voice=>voice.id===voiceId))throw new HTTPException(400,{message:'Choose an approved narration voice'});
  return{enabled:true,voiceId};
}
function socialVideoMusicTrack(env:Env,musicId:string):SocialVideoMusicTrack{
  const track=socialVideoMusic(env).tracks.find(entry=>entry.id===musicId);
  if(!track)throw new HTTPException(400,{message:'Choose a track from the approved music catalogue'});
  return track;
}
async function assistantAssetSelection(env:Env,organisationId:string,propertyId:string,requested?:string[]){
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
async function feature(env:Env,organisationId:string) { return Boolean(await env.DB.prepare('SELECT organisation_id FROM estate_settings WHERE organisation_id=? AND enabled=1').bind(organisationId).first()); }
async function enabled(env:Env,p:Principal) { await membership(env,p); if(!p.organisationId||!await feature(env,p.organisationId))throw new HTTPException(404,{message:'Estate agents is not enabled for this agency'}); return p.organisationId; }
function propertyActor(principal:Principal,organisationId:string):CrmPropertyActor{return{organisationId,userId:principal.userId};}
function operationKey(c:Context<AppBindings>):string{
  const key=c.req.header('x-idempotency-key');
  if(!key)throw new HTTPException(400,{message:'An idempotency key is required for property changes.'});
  return z.uuid().parse(key);
}
async function currentProperty(env:Env,actor:CrmPropertyActor,id:string,revision?:number,confirmed=false):Promise<PropertyRow>{
  const property=await crmPropertyGet(env,actor,id);
  if((revision!==undefined&&property.revision!==revision)||(confirmed&&property.facts_status!=='confirmed')||property.status==='archived'){
    throw new HTTPException(409,{message:'The current property facts changed. Refresh and try again.'});
  }
  return property;
}
async function backgroundCanonical<T>(operation:()=>Promise<T>):Promise<T>{
  try{return await operation();}
  catch(error){
    if(error instanceof HTTPException&&error.status>=400&&error.status<500&&![408,429].includes(error.status)){
      throw new Error(`Permanent job failure: ${error.message}`,{cause:error});
    }
    throw error;
  }
}
async function history(env:Env,p:Principal,action:string,target:string,propertyId:string|null,metadata:unknown={}) { await env.DB.prepare('INSERT INTO estate_history VALUES(?,?,?,?,?,?,?,?)').bind(crypto.randomUUID(),p.organisationId,propertyId,p.userId,action,target,JSON.stringify(metadata),now()).run(); }
async function propertyHistory(env:Env,p:Principal,action:string,property:PropertyRow){
  const metadata=JSON.stringify({crmRevision:property.revision});
  await env.DB.prepare(`INSERT INTO estate_history(id,organisation_id,property_id,actor_user_id,action,target_id,metadata_json,created_at)
    SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM estate_history
      WHERE organisation_id=? AND property_id=? AND actor_user_id=? AND action=? AND target_id=? AND metadata_json=?)`)
    .bind(crypto.randomUUID(),property.organisation_id,property.id,p.userId,action,property.id,metadata,now(),property.organisation_id,property.id,p.userId,action,property.id,metadata).run();
}
async function enqueue(env:EstateEnv,id:string) { await env.ESTATE_JOBS.getByName(id).enqueue(id); }
const estateJobQueueHasRoom = (organisation: string) => `(SELECT COUNT(*) FROM estate_jobs pending
  WHERE pending.organisation_id=${organisation} AND pending.status IN ('queued','retry','running')
    AND pending.type<>'property_transcription'
    AND (pending.type<>'campaign_render' OR (CASE WHEN json_valid(pending.snapshot_json) THEN json_extract(pending.snapshot_json,'$.mode') END) IS NOT 'social_video')
  ) < ${String(estateJobQueueLimit)}`;

function estateJobQueueFull(): HTTPException {
  return new HTTPException(429, { message: 'This agency’s Estate Agents job queue is full. Wait for a job to finish and try again.' });
}

async function estateJobQueueAvailable(env: Env, organisationId: string): Promise<boolean> {
  return await env.DB.prepare(`SELECT ${estateJobQueueHasRoom('?')} AS available`).bind(organisationId).first('available') === 1;
}

function ordinaryEstateJobInsert(env: Env, job: {
  id: string; organisationId: string; actor: string; type: Exclude<JobType, 'property_transcription'>; target: string;
  key: string | undefined; snapshot: unknown; timestamp: number;
}): D1PreparedStatement {
  return env.DB.prepare(`INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,idempotency_key,snapshot_json,created_at,updated_at)
    SELECT ?,?,?,?,?,'queued',?,?,?,? WHERE ${estateJobQueueHasRoom('?')}`)
    .bind(job.id, job.organisationId, job.actor, job.type, job.target, job.key ?? null,
      JSON.stringify(job.snapshot), job.timestamp, job.timestamp, job.organisationId);
}

async function writeOrdinaryEstateJob(env: Env, job: D1PreparedStatement, related: D1PreparedStatement[] = []): Promise<void> {
  const [result] = await env.DB.batch([job, ...related]);
  if (!result?.meta.changes) throw estateJobQueueFull();
}

function jobAccessChanged(error:unknown):boolean{return error instanceof Error&&error.message.includes('Estate job access changed');}
function jobAssetUnavailable(error:unknown):boolean{return error instanceof Error&&error.message.includes('Estate job asset unavailable');}
async function jobByIdempotencyKey(env:Env,organisationId:string,type:JobType,key:string|undefined):Promise<JobRow|undefined>{
  if(!key)return;
  return (await env.DB.prepare('SELECT * FROM estate_jobs WHERE organisation_id=? AND type=? AND idempotency_key=?').bind(organisationId,type,key).first<JobRow>())??undefined;
}
function brandVersionLoader(env:Env,organisationId:string){
  return(id:string)=>env.DB.prepare('SELECT * FROM estate_brand_versions WHERE id=? AND organisation_id=?').bind(id,organisationId).first<BrandVersionRow>();
}
function jobResult(job:Pick<JobRow,'id'|'status'>){return{id:job.id,status:job.status};}
function jobResultStatus(job:Pick<JobRow,'status'>):200|202{return job.status==='succeeded'?200:202;}
interface JobTarget<T>{job:Pick<JobRow,'id'|'status'>;target:T;reused:boolean}
interface JobTargetOptions<T>{
  env:Env;
  organisationId:string;
  type:JobType;
  key:string|undefined;
  loadTarget:(targetId:string)=>Promise<T|null>;
  accept:(job:JobRow,target:T)=>boolean|Promise<boolean>;
  conflictMessage:string;
}
async function existingJobTarget<T>(options:JobTargetOptions<T>):Promise<JobTarget<T>|undefined>{
  const job=await jobByIdempotencyKey(options.env,options.organisationId,options.type,options.key);
  if(!job)return;
  const target=await options.loadTarget(job.target_id);
  if(!target||!await options.accept(job,target))throw new HTTPException(409,{message:options.conflictMessage});
  return{job,target,reused:true};
}
async function idempotentWrite(write:()=>Promise<unknown>,env:Env,organisationId:string,type:JobType,key:string|undefined,accept:(job:JobRow)=>boolean|Promise<boolean>,conflictMessage='This idempotency key belongs to another property or campaign'):Promise<JobRow|undefined>{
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
interface WriteJobTargetOptions<T> extends JobTargetOptions<T>{
  jobId:string;
  targetId:string;
  write:()=>Promise<unknown>;
  missingWriteMessage:string;
  verifyJobWritten?:boolean;
}
async function writeAndEnqueueJobTarget<T>(options:WriteJobTargetOptions<T>):Promise<JobTarget<T>>{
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
    .bind(org,ids,c.env.ESTATE_IMAGES?thumbnailSourceMaxBytes:0).all<{id:string;property_id:string}>():{results:[]};
  const coverByProperty=new Map<string,string>();for(const cover of covers.results)if(!coverByProperty.has(cover.property_id))coverByProperty.set(cover.property_id,cover.id);
  return c.json({ properties: filtered.map(property => {
    const cover=coverByProperty.get(property.id);
    return {...propertyView(property),workflow:estateWorkflow(workflows.get(property.id)!),...(cover?{coverPhotoUrl:`/api/estate-agents/properties/${property.id}/assets/${cover}/thumbnail`}:{})};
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
  `).bind(assetId, org, propertyId, thumbnailSourceMaxBytes).first<{ storage_key: string; digest: string }>();
  if (!asset) throw new HTTPException(404, { message: 'Property thumbnail not found' });

  // This named edge cache is only consulted after checking the current agency and source asset.
  const cache = typeof caches === 'undefined' ? undefined : await caches.open(thumbnailCacheName).catch(() => undefined);
  const cachePath = [org, propertyId, assetId, asset.digest].map(encodeURIComponent).join('/');
  const cacheKey = new Request(new URL(`/_estate-thumbnail-cache/${cachePath}`, c.env.APP_ORIGIN));
  const cached = await cache?.match(cacheKey).catch(() => undefined);
  if (cached) return new Response(cached.body, { headers: thumbnailHeaders });

  const original = await c.env.FILES.get(asset.storage_key);
  if (!original) throw new HTTPException(503, { message: 'Property asset could not be restored' });
  if (original.size > thumbnailSourceMaxBytes) {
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
        c.env.DB.prepare('INSERT INTO estate_history VALUES(?,?,?,?,?,?,?,?)').bind(crypto.randomUUID(),org,source.property_id,p.userId,'social_video.revision_created',campaignId,JSON.stringify({sourceCampaignId:sourceId,brandVersionId:brand.id,useActiveBrand:Boolean(input.useActiveBrand)}),ts),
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
      c.env.DB.prepare('INSERT INTO estate_history VALUES(?,?,?,?,?,?,?,?)').bind(crypto.randomUUID(),org,propertyId,p.userId,'social_video.created',campaignId,JSON.stringify({durations:config.durations,musicId:config.music.id,narration:config.narration.enabled}),ts),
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

/**
 * Load narration retained by the immediately preceding campaign version. The
 * runtime still matches the cache key against the exact synthesis identity, so
 * unrelated edits cannot reuse an incompatible recording.
 */
async function inheritedSocialVideoNarration(env:EstateEnv,organisationId:string,targetCampaignId:string,sourceCampaignId:unknown):Promise<SocialVideoNarrationCheckpoint[]>{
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

export class EstateJob extends DurableObject<EstateEnv> {
  // Job objects and organisation coordinators use separate names and roles.
  private durableName():string|undefined{return this.ctx.id?.name;}
  private assertJobObject(operation:string):void{
    const name = this.durableName();
    if(name?.startsWith('social-video-org:') || name?.startsWith(estateJobCoordinatorPrefix))throw new Error(`Coordinator objects never execute job work (${operation})`);
  }
  private async assertCoordinatorObject(operation:string):Promise<void>{
    const name=this.durableName();
    if(name!==undefined&&!name.startsWith('social-video-org:'))throw new Error(`Job objects never accept coordinator operations (${operation})`);
    if(await this.ctx.storage.get('task'))throw new Error(`Coordinator storage must stay separate from job tasks (${operation})`);
  }
  async enqueue(jobId:string):Promise<void>{this.assertJobObject('enqueue');const task=await this.ctx.storage.get<{kind:string;jobId:string}>('task'),current=await this.ctx.storage.get<string>('jobId');if((task&&(task.kind!=='estate'||task.jobId!==jobId))||(current&&current!==jobId))throw new Error('Job identity mismatch');await this.ctx.storage.put('jobId',jobId);await this.ctx.storage.put('task',{kind:'estate',jobId});await this.ctx.storage.setAlarm(Date.now()+1);}
  async enqueueCrm(agencyId:string,jobId:string):Promise<void>{this.assertJobObject('enqueueCrm');const task=await this.ctx.storage.get<{kind:string;agencyId?:string;jobId:string}>('task'),current=await this.ctx.storage.get<string>('jobId');const brochureTask=task?.kind==='dsh_brochure'||task?.kind==='crm_brochure';if((task&&(!brochureTask||task.agencyId!==agencyId||task.jobId!==jobId))||(current&&current!==jobId))throw new Error('Job identity mismatch');await this.ctx.storage.put('jobId',jobId);await this.ctx.storage.put('task',{kind:'dsh_brochure',agencyId,jobId});await this.ctx.storage.setAlarm(Date.now()+1);}

  async acquireEstateJobLease(jobId: string): Promise<EstateJobLease | null> {
    if (!this.durableName()?.startsWith(estateJobCoordinatorPrefix)) throw new Error('An agency job coordinator is required.');
    const lease = {
      jobId, token: crypto.randomUUID(), reclaiming: false,
      deadline: Date.now() + integerLimit(this.env.MAX_RUN_SECONDS, 900, 86400) * 1000,
    };
    return this.ctx.storage.transaction(async tx => {
      if (await tx.get<EstateJobLease>('lease')) return null;
      await tx.put('lease', lease);
      await tx.setAlarm(lease.deadline + estateJobCleanupMilliseconds);
      return lease;
    });
  }

  async releaseEstateJobLease(token: string): Promise<void> {
    if (!this.durableName()?.startsWith(estateJobCoordinatorPrefix)) throw new Error('An agency job coordinator is required.');
    await this.ctx.storage.transaction(async tx => {
      const lease = await tx.get<EstateJobLease>('lease');
      if (lease?.token !== token || lease.reclaiming) return;
      await tx.delete('lease');
      await tx.deleteAlarm();
    });
  }

  private async reclaimEstateJobLease(): Promise<void> {
    const lease = await this.ctx.storage.transaction(async tx => {
      const current = await tx.get<EstateJobLease>('lease');
      if (!current) return null;
      const expiry = current.deadline + estateJobCleanupMilliseconds;
      if (Date.now() < expiry) {
        await tx.setAlarm(expiry);
        return null;
      }
      await tx.put('lease', { ...current, reclaiming: true });
      await tx.setAlarm(Date.now() + estateJobCleanupMilliseconds);
      return current;
    });
    if (!lease) return;
    // Keep the slot fenced throughout teardown, including when the original
    // alarm resumes and tries to release the same lease concurrently.
    await this.env.ESTATE_CONTAINERS.getByName(lease.jobId).cancel();
    await this.ctx.storage.transaction(async tx => {
      if ((await tx.get<EstateJobLease>('lease'))?.token !== lease.token) return;
      await tx.delete('lease');
      await tx.deleteAlarm();
    });
  }

  async alarm(): Promise<void> {
    if (this.durableName()?.startsWith(estateJobCoordinatorPrefix)) {
      await this.reclaimEstateJobLease();
      return;
    }
    if(this.durableName()?.startsWith('social-video-org:')){
      await this.reconcileSocialVideoAdmission();
      return;
    }
    this.assertJobObject('alarm');
    const alarmStartedAt=Date.now();
    const task = await this.ctx.storage.get<{kind:string;agencyId?:string;jobId:string}>('task');
    if(task?.kind==='dsh_brochure'||task?.kind==='crm_brochure'){
      if(!task.agencyId)throw new Error('CRM brochure agency identity is missing');
      // Durable Object storage survives deployments. Upgrade the historical
      // discriminator in place before doing work so queued pre-rename jobs and
      // the hourly reconciler remain recoverable.
      if(task.kind==='crm_brochure')await this.ctx.storage.put('task',{kind:'dsh_brochure',agencyId:task.agencyId,jobId:task.jobId});
      const result=await runCrmBrochureJob(this.env,task.agencyId,task.jobId,alarmStartedAt+crmBrochureAlarmWorkMilliseconds);
      if(result.retryAt!==null)await this.ctx.storage.setAlarm(Math.max(Date.now()+1,result.retryAt));
      return;
    }
    const id = task?.kind==='estate'?task.jobId:await this.ctx.storage.get<string>('jobId');
    if (!id) return;
    const ts = now();
    const queued=await this.env.DB.prepare("SELECT organisation_id,type,target_id,snapshot_json FROM estate_jobs WHERE id=? AND status IN ('queued','retry')")
      .bind(id).first<Pick<JobRow,'organisation_id'|'type'|'target_id'|'snapshot_json'>>();
    if (!queued) return;
    const social = queued.type==='campaign_render'&&json<Record<string,unknown>>(queued.snapshot_json,{}).mode==='social_video';
    if(social){
      const admitted=await this.env.ESTATE_JOBS.getByName(socialVideoCoordinatorName(queued.organisation_id)).svCanStart({jobId:id});
      if(!admitted){
        await this.env.DB.batch([
          this.env.DB.prepare("UPDATE estate_campaigns SET status='failed' WHERE id=? AND organisation_id=? AND status='generating'").bind(queued.target_id,queued.organisation_id),
          this.env.DB.prepare("UPDATE estate_jobs SET status='cancelled',error='Social video admission expired before the job started.',finished_at=?,updated_at=? WHERE id=? AND status IN ('queued','retry')").bind(ts,ts,id),
        ]);
        await cleanupSocialVideoAttempt(this.env,queued.organisation_id,id);
        return;
      }
    }
    const coordinator = social || queued.type === 'property_transcription' ? null
      : this.env.ESTATE_JOBS.getByName(`${estateJobCoordinatorPrefix}${queued.organisation_id}`);
    const lease = coordinator ? await coordinator.acquireEstateJobLease(id) : null;
    if (coordinator && !lease) {
      await this.ctx.storage.setAlarm(Date.now() + estateJobWaitMilliseconds + Math.floor(Math.random() * estateJobWaitMilliseconds));
      return;
    }
    let claimed = false;
    try {
      const job = await this.claimEstateJob(id, ts);
      if (!job) return;
      claimed = true;
      await this.runClaimedEstateJob(job, lease);
    } finally {
      let releaseLease = true;
      if (claimed) {
        try {
          await this.env.ESTATE_CONTAINERS.getByName(id).cancel();
        } catch (error) {
          releaseLease = false;
          console.warn(JSON.stringify({ event: 'estate_job_cleanup_failed', jobId: id, category: error instanceof Error ? error.name : 'Unknown' }));
        }
      }
      if (releaseLease && lease && coordinator) await coordinator.releaseEstateJobLease(lease.token);
    }
  }

  private async claimEstateJob(id: string, ts: number): Promise<JobRow | null> {
    const job = await this.env.DB.prepare(
      `UPDATE estate_jobs SET status='running',attempts=attempts+1,started_at=COALESCE(started_at,?),updated_at=? WHERE id=? AND status IN ('queued','retry') AND ${jobRowAccessGuard('estate_jobs')} RETURNING *`
    ).bind(ts, ts, id).first<JobRow>();
    if (!job) {
      const revoked=await this.env.DB.prepare(`SELECT * FROM estate_jobs WHERE id=? AND status IN ('queued','retry') AND NOT ${jobRowAccessGuard('estate_jobs')}`).bind(id).first<JobRow>();
      if(revoked)await this.env.DB.batch([
        ...(revoked.type==='brand_analysis'?[this.env.DB.prepare("UPDATE estate_brand_versions SET status='failed' WHERE id=? AND organisation_id=? AND status='analysing' AND analysis_job_id=?").bind(revoked.target_id,revoked.organisation_id,revoked.id)]:[]),
        ...(revoked.type==='campaign_render'?[this.env.DB.prepare("UPDATE estate_campaigns SET status='failed' WHERE id=? AND organisation_id=? AND status='generating'").bind(revoked.target_id,revoked.organisation_id)]:[]),
        this.env.DB.prepare("UPDATE estate_jobs SET status='cancelled',error='Cancelled because job access was revoked.',finished_at=?,updated_at=? WHERE id=? AND status IN ('queued','retry')").bind(ts,ts,id),
      ]);
    }
    return job;
  }

  private async runClaimedEstateJob(job: JobRow, lease: EstateJobLease | null): Promise<void> {
    const id = job.id;
    try {
      if (job.type === 'property_transcription') {
        await runEstateTranscription(this.env, job);
        return;
      }
      const snapshot = json<Record<string, unknown>>(job.snapshot_json, {});
      if(job.type==='campaign_render'&&(!snapshot.property||!snapshot.brand)){
        throw new Error('Permanent job failure: Campaign input snapshot is incomplete.');
      }
      if(['property_extraction','property_assistant'].includes(job.type)){
        const revision=Number((snapshot.property as {revision?:number}|undefined)?.revision);
        await backgroundCanonical(()=>currentProperty(this.env,{organisationId:job.organisation_id,userId:job.actor_user_id},job.target_id,revision));
      }else if(job.type==='campaign_render'){
        const campaign=await this.env.DB.prepare('SELECT campaign.property_id,campaign.property_revision,campaign.brand_version_id,brand.revision AS brand_revision,brand.status AS brand_status FROM estate_campaigns campaign JOIN estate_brand_versions brand ON brand.id=campaign.brand_version_id AND brand.organisation_id=campaign.organisation_id WHERE campaign.id=? AND campaign.organisation_id=?')
          .bind(job.target_id,job.organisation_id).first<Pick<CampaignRow,'property_id'|'property_revision'|'brand_version_id'>&{brand_revision:number;brand_status:string}>();
        if(!campaign)throw new Error('Permanent job failure: Campaign was removed.');
        if(!campaignSnapshotMatches(snapshot as CampaignSnapshot,campaign))throw new Error('Permanent job failure: Campaign target no longer matches its immutable input snapshot.');
        await backgroundCanonical(()=>assertCampaignPropertyCurrent(this.env,{organisationId:job.organisation_id,userId:job.actor_user_id},campaign));
      }
      const assets = await this.assets(job, snapshot);
      if (job.type === 'campaign_render' && snapshot.mode === 'social_video') {
        // Video jobs stream sources and uploads through the broker: no base64
        // asset payload, a 12-minute attempt budget, and narration checkpoints
        // from prior attempts of the same job.
        const family = await this.env.DB.prepare("SELECT json_extract(content_json,'$.kind') AS kind, status FROM estate_campaigns WHERE id=? AND organisation_id=?").bind(job.target_id, job.organisation_id).first<{ kind: string | null; status: string }>();
        if (!family || family.kind !== 'social_video' || family.status !== 'generating') throw new Error('Permanent job failure: The social video campaign is no longer generating.');
        const retryCheckpoints:SocialVideoNarrationCheckpoint[] = await this.env.ESTATE_JOBS.getByName(socialVideoCoordinatorName(job.organisation_id)).svCheckpoints({ organisationId: job.organisation_id, jobId: job.id }).catch(() => []);
        const inheritedCheckpoints=await inheritedSocialVideoNarration(this.env,job.organisation_id,job.target_id,snapshot.sourceCampaignId).catch(()=>[]);
        const checkpointKeys=new Set<string>();
        const checkpoints=[...inheritedCheckpoints,...retryCheckpoints].filter(checkpoint=>{
          if(checkpointKeys.has(checkpoint.key))return false;
          checkpointKeys.add(checkpoint.key);
          return true;
        });
        const output = await Promise.resolve(this.env.ESTATE_CONTAINERS.getByName(id).run(id, {
          type: 'campaign-render' as EstateRuntimeInput['type'], organisationId: job.organisation_id,
          payload: { ...snapshot, socialVideo: { ...(snapshot.socialVideo as Record<string, unknown>), checkpoints } },
          assets: [],
        }, socialVideoLimits.deadlineSeconds)) as EstateRuntimeOutput;
        await this.complete(job, output);
        return;
      }
      if(assets.some(asset=>!Number.isSafeInteger(asset.bytes)||asset.bytes<1))throw new Error('Permanent job failure: A snapshotted asset has invalid size metadata.');
      const total = assets.reduce((sum, asset) => sum + asset.bytes, 0);
      if(job.type!=='campaign_render'&&total>estateCampaignMaxBytes)throw new Error('Permanent job failure: Selected assets exceed the 20 MB processing limit; optimise or select fewer files.');
      const runtimeAssets=job.type==='campaign_render'
        ?await campaignRuntimeAssets(this.env,assets)
        :await Promise.all(assets.map(async asset=>{
          const object=await this.env.FILES.get(asset.storage_key);
          if(!object)throw new Error(`Asset unavailable: ${asset.id}`);
          if(typeof object.size==='number'&&object.size!==asset.bytes){await object.body.cancel();throw new Error(`Permanent job failure: Snapshotted asset failed integrity validation: ${asset.id}`);}
          const bytes=new Uint8Array(await object.arrayBuffer());
          if(bytes.length!==asset.bytes||await sha256Hex(bytes)!==asset.digest)throw new Error(`Permanent job failure: Snapshotted asset failed integrity validation: ${asset.id}`);
          return{id:asset.id,filename:asset.filename,kind:asset.kind,contentType:asset.content_type,dataBase64:bytesToBase64(bytes)};
        }));
      const type = job.type.replaceAll('_', '-') as EstateRuntimeInput['type'];
      const remaining = lease ? Math.floor((lease.deadline - Date.now()) / 1000) : 0;
      if (remaining < 1) throw new Error('The estate job execution lease expired before the container started.');
      const output = await Promise.resolve(this.env.ESTATE_CONTAINERS.getByName(id).run(id, {
        type, organisationId: job.organisation_id, payload: snapshot, assets: runtimeAssets,
      }, remaining)) as EstateRuntimeOutput;
      await this.complete(job, output);
    } catch (error) {
      await this.fail(job, error);
    }
  }
  private async assets(job:JobRow,snapshot:Record<string,unknown>):Promise<AssetRow[]>{
    const ids=z.array(z.string()).parse(snapshot.assetIds);if(!ids.length)return[];
    const rows=await assetRowsByIds<AssetRow>(this.env,job.organisation_id,ids,'*','deleted_at IS NULL AND delete_requested_at IS NULL');
    if(rows.length!==new Set(ids).size)throw new Error('Permanent job failure: One or more snapshotted assets are unavailable.');if(['property_extraction','property_assistant'].includes(job.type)&&rows.some(a=>a.kind==='photo'))throw new Error('Permanent job failure: Photographs cannot be used for factual property assistance.');const byId=new Map(rows.map(asset=>[asset.id,asset]));return ids.map(id=>{const asset=byId.get(id)!;return{...asset,content_type:estateContentType(asset.content_type,asset.filename)};});
  }
  private async complete(job:JobRow,output:EstateRuntimeOutput):Promise<void>{
    const ts=now(),guard=`EXISTS(SELECT 1 FROM estate_jobs j JOIN memberships m ON m.organisation_id=j.organisation_id AND m.user_id=j.actor_user_id JOIN estate_settings s ON s.organisation_id=j.organisation_id JOIN organisations o ON o.id=j.organisation_id WHERE j.id=? AND j.status='running' AND m.status='active' AND s.enabled=1 AND o.deleted_at IS NULL)`;
    const live=await this.env.DB.prepare(`SELECT 1 FROM estate_jobs WHERE id=? AND ${guard}`).bind(job.id,job.id).first();if(!live)throw new Error('Permanent job failure: Job access was revoked.');
    let staged:Array<{id:string;key:string;filename:string;kind:string;contentType:string;bytes:number;digest:string}>=[];
    try{
      if(job.type==='brand_analysis'){
        const result=brandResult.parse(output.result);
        if(!isBrandSpecification(result.specification))throw new Error('Permanent job failure: Brand analysis did not satisfy the strict design schema.');
        const canonicalResult={...result,humanSpecification:readableBrandSpecification(result.specification)};
        const files=(output.files??[]).map(file=>file.filename==='brand-specification.md'
          ? {...file,dataBase64:bytesToBase64(new TextEncoder().encode(canonicalResult.humanSpecification))}
          : file);
        staged=await this.stageFiles(job,files,'brand',canonicalResult.specification);
        const owned="EXISTS(SELECT 1 FROM estate_brand_versions target WHERE target.id=? AND target.organisation_id=? AND target.status='analysing' AND target.analysis_job_id=?)";
        const published="EXISTS(SELECT 1 FROM estate_brand_versions target WHERE target.id=? AND target.organisation_id=? AND target.status='draft' AND target.analysis_job_id=?)";
        const savedOutput={...output,result:canonicalResult,files};
        const retired=(await this.env.DB.prepare(`
          SELECT id,storage_key,bytes FROM estate_assets
          WHERE organisation_id=?
            AND brand_version_id=?
            AND is_generated=1
            AND deleted_at IS NULL
            AND (generated_by_job_id IS NULL OR generated_by_job_id<>?)
        `).bind(job.organisation_id,job.target_id,job.id).all<{id:string;storage_key:string;bytes:number}>()).results;
        await this.env.DB.batch([
          this.env.DB.prepare(`
            UPDATE estate_assets SET delete_requested_at=?
            WHERE organisation_id=?
              AND brand_version_id=?
              AND is_generated=1
              AND deleted_at IS NULL
              AND (generated_by_job_id IS NULL OR generated_by_job_id<>?)
              AND ${guard}
              AND ${owned}
          `).bind(ts,job.organisation_id,job.target_id,job.id,job.id,job.target_id,job.organisation_id,job.id),
          ...staged.map(file=>this.env.DB.prepare(`
            INSERT INTO estate_assets(
              id,organisation_id,property_id,brand_version_id,kind,filename,
              content_type,storage_key,bytes,digest,created_by,created_at,
              deleted_at,is_generated,generated_by_job_id
            )
            SELECT ?,?,NULL,?,?,?,?,?,?,?,?,?,NULL,1,?
            WHERE ${guard} AND ${owned}
          `).bind(file.id,job.organisation_id,job.target_id,['image/png','image/jpeg','application/pdf'].includes(file.contentType)?'example':'generated_spec',file.filename,file.contentType,file.key,file.bytes,file.digest,job.actor_user_id,ts,job.id,job.id,job.target_id,job.organisation_id,job.id)),
          this.env.DB.prepare(`UPDATE estate_brand_versions SET status='draft',human_specification=?,specification_json=?,observations_json=?,conflicts_json=?,missing_assets_json=?,revision=revision+1 WHERE id=? AND organisation_id=? AND status='analysing' AND analysis_job_id=? AND ${guard}`).bind(canonicalResult.humanSpecification,JSON.stringify(result.specification),JSON.stringify(result.observations),JSON.stringify(result.conflicts),JSON.stringify(result.missingAssets),job.target_id,job.organisation_id,job.id,job.id),
          this.env.DB.prepare(`UPDATE estate_jobs SET status='succeeded',result_json=?,error=NULL,finished_at=?,updated_at=? WHERE id=? AND status='running' AND ${guard} AND ${published}`).bind(JSON.stringify(savedOutput.result),ts,ts,job.id,job.id,job.target_id,job.organisation_id,job.id),
        ]);
        if(await this.env.DB.prepare("SELECT id FROM estate_jobs WHERE id=? AND status='succeeded'").bind(job.id).first())await Promise.all(retired.map(async file=>{try{await this.env.FILES.delete(file.storage_key);await this.env.DB.prepare('UPDATE estate_assets SET deleted_at=? WHERE id=? AND organisation_id=? AND delete_requested_at=?').bind(ts,file.id,job.organisation_id,ts).run();}catch{/* The scheduled reconciler retries tombstoned asset deletion. */}}));
      }else if(job.type==='property_extraction'){
        const result=extractionResult.parse(output.result),snapshot=json<ExtractionSnapshot>(job.snapshot_json,{}),revision=Number(snapshot.property?.revision);
        const suggestions=await enrichVoiceSuggestions(this.env,job.organisation_id,job.target_id,result.suggestions);
        const invalidSource=await this.env.DB.prepare(`SELECT 1
          FROM json_each(?,'$.assetIds') selected
          JOIN estate_transcripts older ON older.document_asset_id=selected.value
          JOIN estate_assets source ON source.id=older.source_asset_id
          WHERE older.organisation_id=? AND older.property_id=?
          AND (source.deleted_at IS NOT NULL OR source.delete_requested_at IS NOT NULL OR EXISTS(
            SELECT 1 FROM estate_transcripts newer WHERE newer.source_asset_id=older.source_asset_id AND newer.revision>older.revision
          ))
          LIMIT 1`).bind(job.snapshot_json,job.organisation_id,job.target_id).first();
        if(invalidSource)throw new Error('Permanent job failure: A source transcript changed before suggestions were published.');
        const hasFactConflict=result.conflicts.some(conflict=>conflict.field!=='source_evidence');
        await backgroundCanonical(()=>crmPropertySuggest(this.env,{organisationId:job.organisation_id,userId:job.actor_user_id},{
          id:job.target_id,expectedRevision:revision,suggestions,jobId:job.id,conflicted:hasFactConflict,idempotencyKey:`estate-suggest:${job.id}`,
        }));
        await this.env.DB.prepare(`UPDATE estate_jobs SET status='succeeded',result_json=?,error=NULL,finished_at=?,updated_at=? WHERE id=? AND status='running' AND ${guard}`)
          .bind(JSON.stringify({...result,suggestions}),ts,ts,job.id,job.id).run();
      }else if(job.type==='property_assistant'){
        const result=assistantResult.parse(output.result),snapshot=json<ExtractionSnapshot>(job.snapshot_json,{}),revision=Number(snapshot.property?.revision);
        await backgroundCanonical(()=>currentProperty(this.env,{organisationId:job.organisation_id,userId:job.actor_user_id},job.target_id,revision));
        await this.env.DB.batch([
          this.env.DB.prepare(`INSERT INTO estate_property_messages SELECT ?,?,?,?,?,?,?,? WHERE ${guard}`).bind(crypto.randomUUID(),job.organisation_id,job.target_id,job.actor_user_id,'assistant',result.answer,job.id,ts,job.id),
          this.env.DB.prepare(`UPDATE estate_jobs SET status='succeeded',result_json=?,error=NULL,finished_at=?,updated_at=? WHERE id=? AND status='running' AND ${guard} AND EXISTS(SELECT 1 FROM estate_property_messages WHERE job_id=? AND role='assistant')`).bind(JSON.stringify(output.result),ts,ts,job.id,job.id,job.id),
        ]);
      }else if(job.type==='campaign_render'&&json<Record<string,unknown>>(job.snapshot_json,{}).mode==='social_video'){
        // Publication: verify every broker receipt against R2, recheck the campaign
        // and CRM, then commit files, campaign and job in one database batch.
        const videoResult=z.object({content:estateSocialVideoContentSchema,issues:socialVideoIssues}).strict().parse(output.result);
        const uploads=z.array(z.object({id:z.uuid(),key:z.string().min(10).max(500),filename:z.string().min(1).max(180),kind:z.string().min(1).max(50),contentType:z.string().min(1).max(100),bytes:z.number().int().positive(),digest:z.string().length(64)}).strict()).max(20).parse(output.uploads??[]);
        const snapshotVideo=json<{socialVideo?:{durations?:unknown}}>(job.snapshot_json,{}).socialVideo;
        const snapshotDurations=z.array(z.union([z.literal(30),z.literal(60)])).min(1).max(2).parse(snapshotVideo?.durations);
        if(JSON.stringify([...videoResult.content.durations].sort())!==JSON.stringify([...snapshotDurations].sort()))throw new Error('Permanent job failure: The rendered variants do not match the requested durations.');
        const names=new Set(uploads.map(upload=>upload.filename));
        if(names.size!==uploads.length||!exportManifestComplete(uploads.map(upload=>({filename:upload.filename,kind:upload.kind,contentType:upload.contentType})),'social_video',videoResult.content.durations))throw new Error('Permanent job failure: The rendered video manifest is incomplete.');
        const campaign=await this.env.DB.prepare('SELECT campaign.property_id,campaign.property_revision,campaign.brand_version_id,campaign.revision,brand.revision AS brand_revision,brand.status AS brand_status FROM estate_campaigns campaign JOIN estate_brand_versions brand ON brand.id=campaign.brand_version_id AND brand.organisation_id=campaign.organisation_id WHERE campaign.id=? AND campaign.organisation_id=?').bind(job.target_id,job.organisation_id).first<{property_id:string;property_revision:number;brand_version_id:string;revision:number;brand_revision:number;brand_status:string}>();
        if(!campaign)throw new Error('Permanent job failure: Campaign was removed.');
        if(!campaignSnapshotMatches(json<CampaignSnapshot>(job.snapshot_json,{}),campaign))throw new Error('Permanent job failure: Campaign target no longer matches its immutable input snapshot.');
        const published:Array<{id:string;key:string;filename:string;kind:string;contentType:string;bytes:number;digest:string}>=[];
        let publishedBytes=0;
        try{
          for(const upload of uploads){
            if(publishedBytes+upload.bytes>socialVideoLimits.maxRetainedOutputBytes)throw new Error('Permanent job failure: Generated video outputs exceed the retained output allowance.');
            const object=await this.env.FILES.get(upload.key);
            if(!object)throw new Error(`Permanent job failure: A rendered output is missing from storage: ${upload.filename}`);
            if(typeof object.size==='number'&&object.size!==upload.bytes){await object.body.cancel();throw new Error(`Permanent job failure: A rendered output failed integrity validation: ${upload.filename}`);}
            const bytes=new Uint8Array(await object.arrayBuffer());
            if(bytes.length!==upload.bytes||await sha256Hex(bytes)!==upload.digest||!await validGeneratedExport(upload,bytes,'social_video'))throw new Error(`Permanent job failure: A rendered output failed integrity validation: ${upload.filename}`);
            publishedBytes+=upload.bytes;
            published.push({id:upload.id,key:upload.key,filename:upload.filename,kind:upload.kind,contentType:upload.contentType,bytes:upload.bytes,digest:upload.digest});
          }
          await backgroundCanonical(()=>assertCampaignPropertyCurrent(this.env,{organisationId:job.organisation_id,userId:job.actor_user_id},campaign));
          const issues=videoResult.issues;
          const complete=exportManifestComplete(published,'social_video',videoResult.content.durations);
          if(!complete&&!issues.some(issue=>issue.code==='incomplete_exports'))issues.push({code:'incomplete_exports',message:'The complete video set could not be rendered. Edit the affected plan and regenerate.',blocking:true});
          const ready=complete&&!issues.some(issue=>issue.blocking),status=ready?'ready':'draft';
          const currentCampaign="EXISTS(SELECT 1 FROM estate_campaigns target JOIN estate_brand_versions brand ON brand.id=target.brand_version_id AND brand.organisation_id=target.organisation_id WHERE target.id=? AND target.organisation_id=? AND target.status='generating' AND target.revision=? AND target.property_id=? AND target.property_revision=? AND target.brand_version_id=? AND brand.revision=? AND brand.status='active')";
          await this.env.DB.batch([
            ...published.map(file=>this.env.DB.prepare(`INSERT INTO estate_campaign_files(id,organisation_id,campaign_id,kind,filename,content_type,storage_key,bytes,digest,created_at) SELECT ?,?,?,?,?,?,?,?,?,? WHERE ${guard} AND ${currentCampaign}`).bind(file.id,job.organisation_id,job.target_id,file.kind,file.filename,file.contentType,file.key,file.bytes,file.digest,ts,job.id,job.target_id,job.organisation_id,campaign.revision,campaign.property_id,campaign.property_revision,campaign.brand_version_id,campaign.brand_revision)),
            this.env.DB.prepare(`UPDATE estate_campaigns SET status=?,content_json=?,issues_json=?,revision=revision+1,updated_at=? WHERE id=? AND organisation_id=? AND status='generating' AND revision=? AND ${guard} AND ${currentCampaign}`).bind(status,JSON.stringify(videoResult.content),JSON.stringify(issues),ts,job.target_id,job.organisation_id,campaign.revision,job.id,job.target_id,job.organisation_id,campaign.revision,campaign.property_id,campaign.property_revision,campaign.brand_version_id,campaign.brand_revision),
            this.env.DB.prepare(`UPDATE estate_jobs SET status='succeeded',result_json=?,error=NULL,finished_at=?,updated_at=? WHERE id=? AND status='running' AND ${guard} AND EXISTS(SELECT 1 FROM estate_campaigns target WHERE target.id=? AND target.organisation_id=? AND target.status=? AND target.revision=?)`).bind(JSON.stringify({...videoResult,uploads:published.map(file=>({id:file.id,filename:file.filename,kind:file.kind,contentType:file.contentType,bytes:file.bytes,digest:file.digest}))}),ts,ts,job.id,job.id,job.target_id,job.organisation_id,status,campaign.revision+1),
          ]);
          const saved=await this.env.DB.prepare("SELECT id FROM estate_jobs WHERE id=? AND status='succeeded'").bind(job.id).first();
          if(!saved)throw new Error('Permanent job failure: Job target or access changed before results were published.');
          // Publication is already durable. If finalisation is interrupted, the
          // coordinator reservation remains and bounded maintenance retries it.
          await commitSocialVideoAttempt(this.env,job.organisation_id,job.id,publishedBytes);
        }catch(error){
          const saved=await this.env.DB.prepare("SELECT id FROM estate_jobs WHERE id=? AND status='succeeded'").bind(job.id).first();
          if(!saved){
            // Uncommitted objects are deleted; the existing deletion queue catches R2 failures.
            for(const upload of uploads)await deleteEstateStorageObject(this.env,job.organisation_id,upload.key,upload.bytes);
            await cleanupSocialVideoAttempt(this.env,job.organisation_id,job.id);
          }
          throw error;
        }
        staged=[];
      }else{
        const snapshot=json<CampaignSnapshot>(job.snapshot_json,{}),result=campaignResult.parse(output.result),campaign=await this.env.DB.prepare('SELECT campaign.property_id,campaign.property_revision,campaign.brand_version_id,campaign.revision,brand.revision AS brand_revision,brand.status AS brand_status FROM estate_campaigns campaign JOIN estate_brand_versions brand ON brand.id=campaign.brand_version_id AND brand.organisation_id=campaign.organisation_id WHERE campaign.id=? AND campaign.organisation_id=?').bind(job.target_id,job.organisation_id).first<{property_id:string;property_revision:number;brand_version_id:string;revision:number;brand_revision:number;brand_status:string}>();if(!campaign)throw new Error('Permanent job failure: Campaign was removed.');if(!campaignSnapshotMatches(snapshot,campaign))throw new Error('Permanent job failure: Campaign target no longer matches its immutable input snapshot.');staged=await this.stageFiles(job,output.files??[],'campaign',result.content);
        await backgroundCanonical(()=>assertCampaignPropertyCurrent(this.env,{organisationId:job.organisation_id,userId:job.actor_user_id},campaign));
        const complete=exportManifestComplete(staged,'campaign'),issues=[...result.issues];if(!complete&&!issues.some(issue=>issue.code==='incomplete_exports'))issues.push({code:'incomplete_exports',message:'The complete campaign pack could not be rendered. Edit the affected copy or layout and generate it again.',blocking:true});const ready=complete&&!issues.some(issue=>issue.blocking),status=ready?'ready':'draft',savedOutput={...output,result:{...result,issues}};
        const currentCampaign="EXISTS(SELECT 1 FROM estate_campaigns target JOIN estate_brand_versions brand ON brand.id=target.brand_version_id AND brand.organisation_id=target.organisation_id WHERE target.id=? AND target.organisation_id=? AND target.status='generating' AND target.revision=? AND target.property_id=? AND target.property_revision=? AND target.brand_version_id=? AND brand.revision=? AND brand.status='active')";
        await this.env.DB.batch([
          ...staged.map(file=>this.env.DB.prepare(`INSERT INTO estate_campaign_files SELECT ?,?,?,?,?,?,?,?,?,? WHERE ${guard} AND ${currentCampaign}`).bind(file.id,job.organisation_id,job.target_id,file.kind,file.filename,file.contentType,file.key,file.bytes,file.digest,ts,job.id,job.target_id,job.organisation_id,campaign.revision,campaign.property_id,campaign.property_revision,campaign.brand_version_id,campaign.brand_revision)),
          this.env.DB.prepare(`UPDATE estate_campaigns SET status=?,content_json=?,issues_json=?,revision=revision+1,updated_at=? WHERE id=? AND organisation_id=? AND status='generating' AND revision=? AND ${guard} AND ${currentCampaign}`).bind(status,JSON.stringify(result.content),JSON.stringify(issues),ts,job.target_id,job.organisation_id,campaign.revision,job.id,job.target_id,job.organisation_id,campaign.revision,campaign.property_id,campaign.property_revision,campaign.brand_version_id,campaign.brand_revision),
          this.env.DB.prepare(`UPDATE estate_jobs SET status='succeeded',result_json=?,error=NULL,finished_at=?,updated_at=? WHERE id=? AND status='running' AND ${guard} AND EXISTS(SELECT 1 FROM estate_campaigns target JOIN estate_brand_versions brand ON brand.id=target.brand_version_id AND brand.organisation_id=target.organisation_id WHERE target.id=? AND target.organisation_id=? AND target.status=? AND target.revision=? AND target.property_id=? AND target.property_revision=? AND target.brand_version_id=? AND brand.revision=? AND brand.status='active')`).bind(JSON.stringify(savedOutput.result),ts,ts,job.id,job.id,job.target_id,job.organisation_id,status,campaign.revision+1,campaign.property_id,campaign.property_revision,campaign.brand_version_id,campaign.brand_revision),
        ]);
      }
      const saved=await this.env.DB.prepare("SELECT id FROM estate_jobs WHERE id=? AND status='succeeded'").bind(job.id).first();if(!saved)throw new Error('Permanent job failure: Job target or access changed before results were published.');
    }catch(error){const saved=await this.env.DB.prepare("SELECT id FROM estate_jobs WHERE id=? AND status='succeeded'").bind(job.id).first();if(!saved)await this.cleanup(staged,job.organisation_id);throw error;}
  }
  private async stageFiles(job:JobRow,files:NonNullable<EstateRuntimeOutput['files']>,segment:'brand'|'campaign',expectedContent?:unknown){
    let decoded:Array<{file:{filename:string;kind:string;contentType:string;dataBase64:string};bytes:Uint8Array}>;
    try{decoded=files.map(file=>{const filename=safeFilename(file.filename);if(filename!==file.filename)throw new Error('unsafe filename');return{file:{...file,filename},bytes:base64ToBytes(file.dataBase64)};});}catch{throw new Error('Permanent job failure: Generated output manifest is invalid.');}
    if(decoded.reduce((sum,item)=>sum+item.bytes.length,0)>20*1024*1024)throw new Error('Permanent job failure: Generated files exceed the 20 MB processing limit.');
    const names=new Set(decoded.map(item=>item.file.filename));
    const contentFiles=decoded.map(({file,bytes})=>({...file,bytes}));
    if(names.size!==decoded.length
      ||(await Promise.all(decoded.map(({file,bytes})=>validGeneratedExport(file,bytes,segment)))).some(valid=>!valid)
      ||segment==='campaign'&&!campaignExportsMatchContent(contentFiles,expectedContent)
      ||segment==='brand'&&!brandExportsMatchSpecification(contentFiles,expectedContent))throw new Error('Permanent job failure: Generated output manifest is invalid.');
    const staged:Array<{id:string;key:string;filename:string;kind:string;contentType:string;bytes:number;digest:string}>=[];try{for(const {file,bytes} of decoded){if(bytes.length>integerLimit(this.env.MAX_FILE_BYTES,52428800,52428800))throw new Error('Permanent job failure: Generated file is too large.');const fileDigest=await sha256Hex(bytes),id=crypto.randomUUID(),key=`estate/${job.organisation_id}/${segment}/${job.target_id}/${job.id}/${id}-${fileDigest}-${encodeURIComponent(file.filename)}`;await this.env.FILES.put(key,bytes,{httpMetadata:{contentType:file.contentType}});staged.push({id,key,filename:file.filename,kind:file.kind,contentType:file.contentType,bytes:bytes.length,digest:fileDigest});}return staged;}catch(error){await this.cleanup(staged,job.organisation_id);throw error;}
  }
  private async cleanup(files:Array<{key:string;bytes?:number}>,organisationId?:string){
    await Promise.all(files.map(async file=>{try{await this.env.FILES.delete(file.key);}catch(error){if(organisationId&&file.bytes!==undefined){try{await this.env.DB.prepare('INSERT OR IGNORE INTO estate_storage_deletions(storage_key,organisation_id,bytes,created_at) VALUES(?,?,?,?)').bind(file.key,organisationId,file.bytes,now()).run();}catch(queueError){console.warn(JSON.stringify({event:'estate_storage_cleanup_queue_failed',organisationId,category:queueError instanceof Error?queueError.name:'Unknown'}));}}else console.warn(JSON.stringify({event:'estate_storage_cleanup_failed',category:error instanceof Error?error.name:'Unknown'}));}}));
  }
  private async fail(job: JobRow, error: unknown): Promise<void> {
    const message = (error instanceof Error ? error.message : 'Job failed').slice(0, 1000);
    const retry = !message.startsWith('Permanent job failure:') && !message.includes('Agency property storage limit reached') && job.attempts < 3;
    const ts = now();
    if (retry) {
      const pending = await this.env.DB.prepare(
        "UPDATE estate_jobs SET status='retry',error=?,finished_at=NULL,updated_at=? WHERE id=? AND status='running' AND attempts=? RETURNING id"
      ).bind(message, ts, job.id, job.attempts).first();
      if (pending) await this.ctx.storage.setAlarm(Date.now() + Math.min(300_000, 1000 * 2 ** job.attempts));
      return;
    }

    const runningAttempt = "EXISTS(SELECT 1 FROM estate_jobs WHERE id=? AND status='running' AND attempts=?)";
    const statements: D1PreparedStatement[] = [];
    if (job.type === 'brand_analysis') {
      statements.push(this.env.DB.prepare(`UPDATE estate_brand_versions SET status='failed' WHERE id=? AND organisation_id=? AND status='analysing' AND analysis_job_id=? AND ${runningAttempt}`)
        .bind(job.target_id, job.organisation_id, job.id, job.id, job.attempts));
    } else if (job.type === 'campaign_render') {
      statements.push(this.env.DB.prepare(`UPDATE estate_campaigns SET status='failed' WHERE id=? AND organisation_id=? AND status='generating' AND ${runningAttempt}`)
        .bind(job.target_id, job.organisation_id, job.id, job.attempts));
    }
    statements.push(this.env.DB.prepare(
      "UPDATE estate_jobs SET status='failed',error=?,finished_at=?,updated_at=? WHERE id=? AND status='running' AND attempts=?"
    ).bind(message, ts, ts, job.id, job.attempts));
    await this.env.DB.batch(statements);
    // A permanently failed video attempt never gets another try, so its
    // provisional uploads are reclaimed. Retryable attempts keep them for reuse.
    if (job.type === 'campaign_render' && json<Record<string, unknown>>(job.snapshot_json, {}).mode === 'social_video') {
      await cleanupSocialVideoAttempt(this.env,job.organisation_id,job.id);
    }
  }

  // ---- Social video organisation coordination (social-video-org:<organisationId>) ----
  private static readonly coordinationWindowSeconds=24*60*60;
  private static readonly admissionReconcileSeconds=2*60;
  private async reconcileSocialVideoAdmission():Promise<void>{
    await this.assertCoordinatorObject('reconcileSocialVideoAdmission');
    const pending=await this.ctx.storage.get<{jobId:string;organisationId:string;acquiredAt:number}>('sv:pending-admission');
    if(!pending)return;
    const reconcileAt=(pending.acquiredAt+EstateJob.admissionReconcileSeconds)*1000;
    if(Date.now()<reconcileAt){await this.ctx.storage.setAlarm(reconcileAt);return;}
    const committed=await this.env.DB.prepare('SELECT id FROM estate_jobs WHERE id=? AND organisation_id=?').bind(pending.jobId,pending.organisationId).first();
    if(committed){
      await this.ctx.storage.transaction(async txn=>{
        const current=await txn.get<{jobId:string}>('sv:pending-admission');
        if(current?.jobId===pending.jobId)await txn.delete('sv:pending-admission');
      });
      return;
    }
    await this.svAbortAdmission({jobId:pending.jobId});
  }
  /** Admit one generation: acquire the organisation's single lease and enforce the bounded daily request count. */
  async svAdmit(input:{organisationId:string;jobId:string;dailyGenerationLimit:number}):Promise<{ok:true}|{ok:false;reason:'lease-busy'|'daily-limit'}>{
    await this.assertCoordinatorObject('svAdmit');
    const ts=now(),lease=await this.ctx.storage.get<{jobId:string;organisationId:string;acquiredAt:number}>('sv:lease');
    if(lease){
      if(lease.jobId===input.jobId)return{ok:true};
      // A missing row may still be an in-flight D1 commit. Without a shared
      // transactional fence it is unsafe to reap automatically, so fail closed.
      const held=await this.env.DB.prepare("SELECT status FROM estate_jobs WHERE id=? AND organisation_id=?").bind(lease.jobId,lease.organisationId).first<{status:string}>();
      if(!held||['queued','retry','running'].includes(held.status))return{ok:false,reason:'lease-busy'};
    }
    const observedLeaseJobId=lease?.jobId;
    return this.ctx.storage.transaction(async txn=>{
      const currentLease=await txn.get<{jobId:string;organisationId:string;acquiredAt:number}>('sv:lease');
      if(currentLease?.jobId===input.jobId)return{ok:true} as const;
      if(currentLease&&currentLease.jobId!==observedLeaseJobId)return{ok:false,reason:'lease-busy'} as const;
      const history=(await txn.get<Array<{jobId:string;at:number}>>('sv:generations'))??[];
      const recent=history.filter(entry=>entry.at>ts-EstateJob.coordinationWindowSeconds);
      if(recent.length>=input.dailyGenerationLimit)return{ok:false,reason:'daily-limit'} as const;
      const admission={jobId:input.jobId,organisationId:input.organisationId,acquiredAt:ts,phase:'pending' as const};
      await txn.setAlarm((ts+EstateJob.admissionReconcileSeconds)*1000);
      await txn.put('sv:pending-admission',admission);
      await txn.put(`sv:admission:${input.jobId}`,admission);
      await txn.put('sv:lease',admission);
      await txn.put('sv:generations',[...recent.filter(entry=>entry.jobId!==input.jobId),{jobId:input.jobId,at:ts}].slice(-1000));
      // The output allowance stays reserved until the artefacts are committed or their deletion is confirmed.
      await txn.put(`sv:reservation:${input.jobId}`,{bytes:socialVideoLimits.maxRetainedOutputBytes,committed:false});
      return{ok:true} as const;
    });
  }
  /** Roll back an admission only when it never produced a durable job row. */
  async svAbortAdmission(input:{jobId:string}):Promise<boolean>{
    await this.assertCoordinatorObject('svAbortAdmission');
    // A committed job row wins any ambiguous request outcome. This check keeps
    // a concurrent/late rollback from under-counting a real generation.
    const committed=await this.env.DB.prepare('SELECT id FROM estate_jobs WHERE id=?').bind(input.jobId).first();
    return this.ctx.storage.transaction(async txn=>{
      const admission=await txn.get<{phase:'pending'|'started'}>(`sv:admission:${input.jobId}`);
      const pending=await txn.get<{jobId:string}>('sv:pending-admission');
      if(committed||admission?.phase==='started'){
        if(pending?.jobId===input.jobId)await txn.delete('sv:pending-admission');
        return false;
      }
      const lease=await txn.get<{jobId:string}>('sv:lease');
      const reservation=await txn.get(`sv:reservation:${input.jobId}`);
      // No matching pending or legacy admission means another terminal path
      // already won; keep this operation idempotent.
      if(admission?.phase!=='pending'&&!(lease?.jobId===input.jobId&&reservation))return true;
      const history=(await txn.get<Array<{jobId:string;at:number}>>('sv:generations'))??[];
      await txn.put('sv:generations',history.filter(entry=>entry.jobId!==input.jobId));
      await txn.delete([`sv:reservation:${input.jobId}`,`sv:admission:${input.jobId}`]);
      if(lease?.jobId===input.jobId)await txn.delete('sv:lease');
      if(pending?.jobId===input.jobId)await txn.delete('sv:pending-admission');
      return true;
    });
  }
  async svCanStart(input:{jobId:string}):Promise<boolean>{
    await this.assertCoordinatorObject('svCanStart');
    return this.ctx.storage.transaction(async txn=>{
      const [lease,reservation,admission]=await Promise.all([
        txn.get<{jobId:string}>('sv:lease'),
        txn.get(`sv:reservation:${input.jobId}`),
        txn.get<{jobId:string;organisationId:string;acquiredAt:number;phase:'pending'|'started'}>(`sv:admission:${input.jobId}`),
      ]);
      if(lease?.jobId!==input.jobId||!reservation)return false;
      if(admission?.phase==='started')return true;
      // Legacy active admissions have no phase record; claiming them here is
      // safe because the lease and reservation are still paired.
      const claimed={jobId:input.jobId,organisationId:admission?.organisationId??'',acquiredAt:admission?.acquiredAt??now(),phase:'started' as const};
      await txn.put(`sv:admission:${input.jobId}`,claimed);
      const pending=await txn.get<{jobId:string}>('sv:pending-admission');
      if(pending?.jobId===input.jobId)await txn.delete('sv:pending-admission');
      return true;
    });
  }
  /** Release the organisation lease. An uncommitted reservation remains as a cleanup record. */
  async svRelease(input:{jobId:string}):Promise<void>{
    await this.assertCoordinatorObject('svRelease');
    await this.ctx.storage.transaction(async txn=>{
      const lease=await txn.get<{jobId:string}>('sv:lease');
      if(lease?.jobId===input.jobId)await txn.delete('sv:lease');
    });
    console.log(JSON.stringify({event:'social_video_lease_released',jobId:input.jobId}));
  }
  /** Release the reservation after the artefacts were durably published in D1. */
  async svCommit(input:{jobId:string;artefactBytes:number}):Promise<void>{
    await this.assertCoordinatorObject('svCommit');
    // Retry checkpoints and progress are useful only while the same job can run
    // again. Delete them before the reservation so a partial failure remains
    // discoverable by maintenance.
    await Promise.all([
      this.ctx.storage.delete(`sv:progress:${input.jobId}`),
      this.ctx.storage.delete(`sv:checkpoints:${input.jobId}`),
      this.ctx.storage.delete(`sv:admission:${input.jobId}`),
    ]);
    await this.svRelease(input);
    // Delete the recovery marker last. Any earlier failure remains visible to
    // bounded maintenance and can be retried idempotently.
    await this.ctx.storage.delete(`sv:reservation:${input.jobId}`);
  }
  async svNeedsCleanup(input:{jobId:string}):Promise<boolean>{
    await this.assertCoordinatorObject('svNeedsCleanup');
    return Boolean(await this.ctx.storage.get(`sv:reservation:${input.jobId}`));
  }
  /** Confirm that a job's uncommitted provisional objects were deleted; only then is the reservation released. */
  async svConfirmCleanup(input:{jobId:string}):Promise<void>{
    await this.assertCoordinatorObject('svConfirmCleanup');
    const reservation=await this.ctx.storage.get<{bytes:number;committed:boolean}>(`sv:reservation:${input.jobId}`);
    if(reservation&&!reservation.committed){
      // Keep the reservation until terminal per-job metadata is gone so a
      // partial storage failure remains visible to maintenance.
      await Promise.all([
        this.ctx.storage.delete(`sv:progress:${input.jobId}`),
        this.ctx.storage.delete(`sv:checkpoints:${input.jobId}`),
        this.ctx.storage.delete(`sv:admission:${input.jobId}`),
      ]);
    }
    await this.svRelease(input);
    if(reservation&&!reservation.committed)await this.ctx.storage.delete(`sv:reservation:${input.jobId}`);
  }
  /** Reserve narration characters before provider requests; uncertain outcomes are never refunded automatically. */
  async svReserveNarration(input:{organisationId:string;characters:number;limit:number}):Promise<{ok:true;used:number}|{ok:false;used:number}>{
    await this.assertCoordinatorObject('svReserveNarration');
    if(!Number.isSafeInteger(input.characters)||input.characters<1)throw new Error('Narration reservation requires a positive character count');
    const ts=now(),usage=(await this.ctx.storage.get<Array<{chars:number;at:number}>>('sv:narration'))??[];
    const recent=usage.filter(entry=>entry.at>ts-EstateJob.coordinationWindowSeconds);
    const used=recent.reduce((total,entry)=>total+entry.chars,0);
    if(used+input.characters>input.limit)return{ok:false,used};
    await this.ctx.storage.put('sv:narration',[...recent,{chars:input.characters,at:ts}].slice(-2000));
    return{ok:true,used:used+input.characters};
  }
  /** Persist validated progress for an actively running attempt; stale updates are rejected. */
  async svProgress(input:{organisationId:string;jobId:string;attempt:number;stage:string;duration?:number|null}):Promise<void>{
    await this.assertCoordinatorObject('svProgress');
    const stage=new Set(['preparing','planning','narration','rendering','uploading','validating']).has(input.stage);
    if(!stage)throw new Error('Unsupported progress stage');
    const job=await this.env.DB.prepare(`SELECT j.status,j.attempts,json_extract(campaign.content_json,'$.kind') AS family FROM estate_jobs j JOIN estate_campaigns campaign ON campaign.id=j.target_id AND campaign.organisation_id=j.organisation_id WHERE j.id=? AND j.organisation_id=? AND j.type='campaign_render'`).bind(input.jobId,input.organisationId).first<{status:string;attempts:number;family:string|null}>();
    if(!job||job.status!=='running'||job.attempts!==input.attempt||job.family!=='social_video')return;
    await this.ctx.storage.put(`sv:progress:${input.jobId}`,{stage:input.stage,duration:input.duration??null,attempt:input.attempt,updatedAt:now()});
  }
  async svJobProgress(input:{jobId:string}):Promise<{stage:string;duration:number|null;attempt:number;updatedAt:number}|null>{
    await this.assertCoordinatorObject('svJobProgress');
    return (await this.ctx.storage.get<{stage:string;duration:number|null;attempt:number;updatedAt:number}>(`sv:progress:${input.jobId}`))??null;
  }
  /** Narration checkpoints let an infrastructure retry reuse completed synthesis when its identity matches. */
  async svRecordCheckpoint(input:{organisationId:string;jobId:string;key:string;audioReceiptId:string;timing:string}):Promise<void>{
    await this.assertCoordinatorObject('svRecordCheckpoint');
    const existing=(await this.ctx.storage.get<Array<{key:string;audioReceiptId:string;timing:string}>>(`sv:checkpoints:${input.jobId}`))??[];
    if(existing.some(entry=>entry.key===input.key))return;
    await this.ctx.storage.put(`sv:checkpoints:${input.jobId}`,[...existing,{key:input.key,audioReceiptId:input.audioReceiptId,timing:input.timing}].slice(-50));
  }
  async svCheckpoints(input:{organisationId:string;jobId:string}):Promise<Array<{key:string;audioReceiptId:string;timing:string}>>{
    await this.assertCoordinatorObject('svCheckpoints');
    return (await this.ctx.storage.get<Array<{key:string;audioReceiptId:string;timing:string}>>(`sv:checkpoints:${input.jobId}`))??[];
  }
}

function base64ToBytes(value:string):Uint8Array{if(!/^[A-Za-z0-9+/]*={0,2}$/.test(value))throw new Error('Invalid generated file encoding');const raw=atob(value),out=new Uint8Array(raw.length);for(let i=0;i<raw.length;i++)out[i]=raw.charCodeAt(i);return out;}

/** Re-arm durable jobs after deploys or interrupted alarms. */
export async function processEstateJobs(env:Env):Promise<void>{
  const ts=now(),cutoff=ts-Math.max(120,integerLimit(env.MAX_RUN_SECONDS,900,86400)+60);
  const cleanupBatchSize=100,hour=Math.floor(Date.now()/3_600_000);
  const pendingTotal=await env.DB.prepare('SELECT COUNT(*) AS total FROM estate_assets WHERE delete_requested_at IS NOT NULL AND deleted_at IS NULL').first<number>('total')??0;
  const pendingCount=Math.min(pendingTotal,cleanupBatchSize),pendingOffset=pendingTotal>cleanupBatchSize?(hour*cleanupBatchSize)%pendingTotal:0;
  const loadPending=(limit:number,offset:number)=>env.DB.prepare('SELECT id,organisation_id,storage_key,delete_requested_at FROM estate_assets WHERE delete_requested_at IS NOT NULL AND deleted_at IS NULL ORDER BY delete_requested_at,id LIMIT ? OFFSET ?').bind(limit,offset).all<{id:string;organisation_id:string;storage_key:string;delete_requested_at:number}>();
  const firstPending=await loadPending(pendingCount,pendingOffset),wrappedPending=firstPending.results.length<pendingCount?await loadPending(pendingCount-firstPending.results.length,0):{results:[]};
  await Promise.all([...firstPending.results,...wrappedPending.results].map(async asset=>{try{await env.FILES.delete(asset.storage_key);await env.DB.prepare('UPDATE estate_assets SET deleted_at=? WHERE id=? AND organisation_id=? AND delete_requested_at=? AND deleted_at IS NULL').bind(ts,asset.id,asset.organisation_id,asset.delete_requested_at).run();}catch{/* Retry in a rotating batch during later maintenance. */}}));
  const orphanedTotal=await env.DB.prepare('SELECT COUNT(*) AS total FROM estate_storage_deletions').first<number>('total')??0;
  const orphanedCount=Math.min(orphanedTotal,cleanupBatchSize),orphanedOffset=orphanedTotal>cleanupBatchSize?(hour*cleanupBatchSize)%orphanedTotal:0;
  const loadOrphaned=(limit:number,offset:number)=>env.DB.prepare('SELECT storage_key FROM estate_storage_deletions ORDER BY created_at,storage_key LIMIT ? OFFSET ?').bind(limit,offset).all<{storage_key:string}>();
  const firstOrphaned=await loadOrphaned(orphanedCount,orphanedOffset),wrappedOrphaned=firstOrphaned.results.length<orphanedCount?await loadOrphaned(orphanedCount-firstOrphaned.results.length,0):{results:[]};
  await Promise.all([...firstOrphaned.results,...wrappedOrphaned.results].map(async file=>{try{await env.FILES.delete(file.storage_key);await env.DB.prepare('DELETE FROM estate_storage_deletions WHERE storage_key=?').bind(file.storage_key).run();}catch{/* Retry in a rotating batch during later maintenance. */}}));
  await env.DB.batch([
    env.DB.prepare("UPDATE estate_jobs SET status='retry',error='The worker was interrupted and will resume.',updated_at=? WHERE status='running' AND updated_at<? AND attempts<3").bind(ts,cutoff),
    env.DB.prepare("UPDATE estate_campaigns SET status='failed' WHERE status='generating' AND EXISTS(SELECT 1 FROM estate_jobs job WHERE job.target_id=estate_campaigns.id AND job.organisation_id=estate_campaigns.organisation_id AND job.type='campaign_render' AND job.status='running' AND job.updated_at<? AND job.attempts>=3)").bind(cutoff),
    env.DB.prepare("UPDATE estate_brand_versions SET status='failed' WHERE status='analysing' AND EXISTS(SELECT 1 FROM estate_jobs job WHERE job.id=estate_brand_versions.analysis_job_id AND job.target_id=estate_brand_versions.id AND job.organisation_id=estate_brand_versions.organisation_id AND job.type='brand_analysis' AND job.status='running' AND job.updated_at<? AND job.attempts>=3)").bind(cutoff),
    env.DB.prepare("UPDATE estate_jobs SET status='failed',error='The job could not be recovered.',finished_at=?,updated_at=? WHERE status='running' AND updated_at<? AND attempts>=3").bind(ts,ts,cutoff),
  ]);
  // A pending terminal transition remains represented by its reservation.
  // Retry a bounded, rotating batch: failed/cancelled jobs reclaim provisional
  // objects, while succeeded jobs preserve their published campaign artefacts.
  const terminalVideoTotal=await env.DB.prepare(`SELECT COUNT(*) AS total FROM estate_jobs job JOIN estate_campaigns campaign ON campaign.id=job.target_id AND campaign.organisation_id=job.organisation_id WHERE job.type='campaign_render' AND job.status IN ('succeeded','failed','cancelled') AND json_extract(campaign.content_json,'$.kind')='social_video'`).first<number>('total')??0;
  const terminalVideoCount=Math.min(terminalVideoTotal,cleanupBatchSize),terminalVideoOffset=terminalVideoTotal>cleanupBatchSize?(hour*cleanupBatchSize)%terminalVideoTotal:0;
  const loadTerminalVideos=(limit:number,offset:number)=>env.DB.prepare(`SELECT job.id,job.organisation_id,job.status,
    COALESCE((SELECT SUM(file.bytes) FROM estate_campaign_files file WHERE file.campaign_id=job.target_id AND file.organisation_id=job.organisation_id),0) AS artefact_bytes
    FROM estate_jobs job JOIN estate_campaigns campaign ON campaign.id=job.target_id AND campaign.organisation_id=job.organisation_id
    WHERE job.type='campaign_render' AND job.status IN ('succeeded','failed','cancelled') AND json_extract(campaign.content_json,'$.kind')='social_video'
    ORDER BY job.updated_at,job.id LIMIT ? OFFSET ?`).bind(limit,offset).all<{id:string;organisation_id:string;status:string;artefact_bytes:number}>();
  const firstTerminalVideos=await loadTerminalVideos(terminalVideoCount,terminalVideoOffset),wrappedTerminalVideos=firstTerminalVideos.results.length<terminalVideoCount?await loadTerminalVideos(terminalVideoCount-firstTerminalVideos.results.length,0):{results:[]};
  await Promise.allSettled([...firstTerminalVideos.results,...wrappedTerminalVideos.results].map(async job=>{
    const coordinator=env.ESTATE_JOBS.getByName(socialVideoCoordinatorName(job.organisation_id));
    if(!await coordinator.svNeedsCleanup({jobId:job.id}))return;
    if(job.status==='succeeded')await commitSocialVideoAttempt(env,job.organisation_id,job.id,job.artefact_bytes);
    else await cleanupSocialVideoAttempt(env,job.organisation_id,job.id);
  }));
  const jobs=await env.DB.prepare("SELECT id FROM estate_jobs WHERE status IN ('queued','retry') ORDER BY created_at LIMIT 50").all<{id:string}>();
  const failures: unknown[]=[];
  await Promise.all(jobs.results.map(async job=>{
    try{await env.ESTATE_JOBS.getByName(job.id).enqueue(job.id);}
    catch(error){failures.push(error);console.error(JSON.stringify({event:'estate_job_rearm_failed',jobId:job.id,category:error instanceof Error?error.name:'Unknown'}));}
  }));
  if(failures.length)throw new AggregateError(failures,'Some estate jobs could not be re-armed');
}
