import { DurableObject } from 'cloudflare:workers';
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import Ajv2020 from 'ajv/dist/2020.js';
import brandSpecSchema from '../../../runtime/estate/brand-spec.schema.json' with { type: 'json' };
import { estateAssistantMessageSchema, estateCampaignContentSchema, estatePropertyCategory } from '../../../packages/estate-agents/src/contracts.js';
import { audit, membership } from './db.js';
import { brandExportsMatchSpecification, campaignExportsMatchContent, exportManifestComplete, validGeneratedExport } from './estate-exports.js';
import { estateReceipt, replayEstateReceipt, writeEstateReceipt } from './estate-receipts.js';
import { modelConfigured } from './model.js';
import { registerEstateDraftMaterial } from './estate-draft-material.js';
import { enrichVoiceSuggestions, registerEstateVoice, runEstateTranscription } from './estate-voice.js';
import { estateWorkflow, estateWorkflowColumns, estateWorkflowFilters, estateWorkflowJoins, type EstateWorkflowRow } from './estate-workflow.js';
import { boundedBody, hash, now, safeFilename } from './security.js';
import type { AppBindings, Env, Principal } from './types.js';

type EstateEnv = Env;
type JsonObject = Record<string,unknown>;

type AssetKind = 'photo'|'floor_plan'|'ber'|'particulars'|'brand'|'font'|'logo'|'guideline'|'example'|'generated_spec'|'other'|'voice_note'|'transcript';
interface AssetRow { id:string; organisation_id:string; property_id:string|null; brand_version_id:string|null; kind:AssetKind; filename:string; content_type:string; storage_key:string; bytes:number; digest:string; created_by:string; created_at:number; delete_requested_at:number|null; deleted_at:number|null; is_generated:number; generated_by_job_id:string|null }
type JobType = 'brand_analysis'|'property_extraction'|'property_assistant'|'campaign_render'|'property_transcription';
interface JobRow { id:string; organisation_id:string; actor_user_id:string; type:JobType; target_id:string; status:string; attempts:number; snapshot_json:string; result_json:string|null; error:string|null; created_at:number; started_at:number|null; finished_at:number|null; retry_of:string|null }
interface PropertyRow { id:string; organisation_id:string; category:z.infer<typeof estatePropertyCategory>|null; marketing_type:'sale'|'letting'; is_auction:number; address:string; price:number|null; price_qualifier:string|null; bedrooms:number|null; bathrooms:number|null; status:string; facts_json:string; fact_suggestions_json:string; fact_suggestions_job_id:string|null; facts_status:string; revision:number; created_at:number; updated_at:number }
interface PropertyListRow extends PropertyRow, EstateWorkflowRow { cover_photo_id:string|null }
const thumbnailSourceMaxBytes = 20_000_000;
const thumbnailMaxBytes = 512 * 1024;
const thumbnailSources = "asset.kind='photo' AND asset.content_type IN ('image/jpeg','image/png') AND asset.bytes BETWEEN 1 AND ?";
const thumbnailCacheName = 'estate-photo-thumbnails-v1';
const thumbnailHeaders = { 'content-type': 'image/webp', 'cache-control': 'private, no-store' };
interface BrandVersionRow { id:string; organisation_id:string; version:number; revision:number; status:string; source_asset_ids:string; human_specification:string|null; specification_json:string|null; observations_json:string; conflicts_json:string; missing_assets_json:string; created_at:number; activated_at:number|null; analysis_job_id:string|null }
interface CampaignRow { id:string; organisation_id:string; property_id:string; brand_version_id:string; version:number; revision:number; property_revision:number; status:string; content_json:string; issues_json:string; photo_order_json:string; crops_json:string; asset_ids:string; created_at:number; updated_at:number; approved_by:string|null; approved_at:number|null }
interface CampaignJoinedRow extends CampaignRow { current_property_revision:number; brand_status:string; facts_status:string }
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
interface BrandAnalysisSnapshot { assetIds?:string[]; sourceBrandId?:string }
interface ExtractionSnapshot { property?:{revision?:number} }
interface EstateRuntimeInput { type:'brand-analysis'|'property-extraction'|'property-assistant'|'campaign-render'; organisationId:string; payload:unknown; assets:Array<{id:string;filename:string;kind:string;contentType:string;dataBase64:string}> }
interface EstateRuntimeOutput { result:unknown; files?:Array<{filename:string;kind:string;contentType:string;dataBase64:string}> }

const allowedContentTypes = new Set([
  'application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document','image/png','image/jpeg','image/svg+xml',
  'font/ttf','font/otf','font/woff','font/woff2','application/font-sfnt','application/octet-stream',
]);
const estateCampaignMaxFiles=100;
const estateCampaignMaxBytes=20*1024*1024;
const estateCampaignPageDefault=20;
const estateCampaignPageMaximum=50;
const d1AssetQueryChunkSize=90;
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
const mutableProperty = propertyInput.partial().extend({ revision:z.number().int().positive(), status:z.enum(['draft','archived']).optional() }).strict();
function validateListingType(type:z.infer<typeof marketingType>,isAuction:boolean){
  if(isAuction&&type!=='sale')throw new HTTPException(400,{message:'Only properties for sale can be listed for auction.'});
}
const campaignContent = estateCampaignContentSchema;
const brandResult = z.object({ humanSpecification:z.string().min(1).max(100000), specification:z.record(z.string(),z.unknown()), observations:z.array(z.unknown()).max(500).default([]), conflicts:z.array(z.unknown()).max(500).default([]), missingAssets:z.array(z.unknown()).max(500).default([]) }).strict();
const campaignResult = z.object({ content:campaignContent, issues:z.array(z.object({ code:z.string().max(100), message:z.string().max(1000), blocking:z.boolean() }).strict()).max(200).default([]) }).strict();
const extractionResult=z.object({suggestions:z.array(z.object({field:z.string().min(1).max(100),value:z.unknown(),sourceAssetId:z.string().min(1).max(100),page:z.number().int().positive().nullable().optional(),sourceText:z.string().min(1).max(1000),confidence:z.number().min(0).max(1),voiceSource:z.object({sourceAssetId:z.string(),transcriptRevision:z.number().int().positive(),start:z.number().nonnegative(),end:z.number().nonnegative()}).strict().optional()}).strict()).max(500),conflicts:z.array(z.object({field:z.string().max(100),message:z.string().max(1000),sourceAssetIds:z.array(z.string()).max(20)}).strict()).max(200).default([])}).strict();
const assistantResult=z.object({answer:z.string().min(1).max(50000)}).strict();
const validateBrandSpecification = new Ajv2020({ allErrors:true }).compile(brandSpecSchema);
const isBrandSpecification=(value:unknown):value is BrandSpecification=>validateBrandSpecification(value);

function json<T>(value:string|T|null|undefined,fallback:T):T { if(value===null||value===undefined||value==='')return fallback;if(typeof value!=='string')return value;try{return JSON.parse(value) as T;}catch{return fallback;} }
function readableBrandSpecification(specification:BrandSpecification):string{
  const inline=(value:unknown)=>String(value??'').replace(/\s+/g,' ').trim(),asset=(value:unknown)=>inline(value)||'not supplied',lines=[`# ${inline(specification.agencyName)} brand specification`,'',`Schema version: ${specification.schemaVersion}`,`Confidence: ${specification.confidence}`,'','## Colours',...Object.entries(specification.colours).map(([name,value])=>`- ${name}: ${inline(value)}`),'','## Typography',`- Heading: ${inline(specification.typography.heading.family)}; weight ${specification.typography.heading.weight}; fallbacks ${specification.typography.heading.fallbacks.map(inline).join(', ')}`,`- Body: ${inline(specification.typography.body.family)}; weight ${specification.typography.body.weight}; fallbacks ${specification.typography.body.fallbacks.map(inline).join(', ')}`,'','## Logos',`- Primary asset: ${asset(specification.logos.primaryAssetId)}`,`- Dark-background asset: ${asset(specification.logos.darkAssetId)}`,`- Placement: ${specification.logos.placement}`,`- Minimum width: ${specification.logos.minimumWidthPx}px`,`- Clear-space ratio: ${specification.logos.clearSpaceRatio}`,'','## Spacing and grid',`- Base spacing unit: ${specification.spacing.unitPx}px`,`- Page margins (top, right, bottom, left): ${specification.spacing.pageMarginsMm.join(', ')}mm`,`- Grid: ${specification.spacing.gridColumns} columns; ${specification.spacing.gutterMm}mm gutter`,'','## Layouts'];
  const labels:Record<string,string>={brochure:'Brochure',windowCard:'Window card',socialSquare:'Social square',socialPortrait:'Social portrait'};for(const [channel,set] of Object.entries(specification.layouts)) {lines.push('',`### ${channel[0]!.toUpperCase()}${channel.slice(1)}`);for(const [name,layout] of Object.entries(set))lines.push(`- ${labels[name]??name}: ${layout.width} × ${layout.height}${layout.unit}; ${layout.orientation}; hero ratio ${layout.heroRatio}${layout.template ? `; template ${layout.template}` : '; template standard'}`);}
  lines.push('','## Imagery',`- Crop: ${specification.imagery.crop}`,`- Corner radius: ${specification.imagery.cornerRadiusPx}px`,`- Overlay opacity: ${specification.imagery.overlayOpacity}`,'','## Content',`- Tone: ${inline(specification.content.tone)}`,`- Feature style: ${specification.content.featureStyle}`,`- Prohibited claims: ${specification.content.prohibitedClaims.length?specification.content.prohibitedClaims.map(inline).join('; '):'none'}`,'','## Footer',`- Show licence number: ${specification.footer.showLicenceNumber?'yes':'no'}`,`- Alignment: ${specification.footer.alignment}`,`- Contact lines: ${specification.footer.contactLines.length?specification.footer.contactLines.map(inline).join(' | '):'none'}`,'','## BER',`- Placement: ${specification.ber.placement}`,`- Minimum width: ${specification.ber.minimumWidthMm}mm`,`- Background: ${specification.ber.background}`,'','## Evidence');
  if(!specification.evidence.length)lines.push('- No source-backed rules recorded.');else for(const item of specification.evidence)lines.push(`- [${item.status}] Asset ${asset(item.assetId)} — ${inline(item.rule)}: ${inline(item.detail)}`);
  lines.push('','## Review warnings',...(specification.warnings.length?specification.warnings.map((warning:unknown)=>`- ${inline(warning)}`):['- None']));return lines.join('\n');
}
function propertyView(row:PropertyRow,factConflicts:unknown[]=[]){return{id:row.id,address:row.address,category:row.category,marketingType:row.marketing_type,isAuction:row.is_auction===1,price:row.price,priceQualifier:row.price_qualifier,bedrooms:row.bedrooms,bathrooms:row.bathrooms,status:row.status,facts:json<JsonObject>(row.facts_json,{}),factSuggestions:json<unknown[]>(row.fact_suggestions_json,[]),factConflicts,factsStatus:row.facts_status,revision:row.revision,createdAt:row.created_at,updatedAt:row.updated_at};}
function assetView(row:AssetRow) { return { id:row.id,propertyId:row.property_id,brandVersionId:row.brand_version_id,kind:row.kind,filename:row.filename,contentType:row.content_type,bytes:row.bytes,digest:row.digest,createdAt:row.created_at,...(row.property_id?{downloadUrl:`/api/estate-agents/properties/${row.property_id}/assets/${row.id}`}:{}) }; }
function jobView(row:JobRow){return{id:row.id,type:row.type,targetId:row.target_id,status:row.status,attempts:row.attempts,error:row.error,result:json<unknown>(row.result_json,null),createdAt:row.created_at,startedAt:row.started_at,finishedAt:row.finished_at};}
function runtimeContentType(asset:AssetRow):string{if(!['application/octet-stream','application/font-sfnt'].includes(asset.content_type))return asset.content_type;const ext=asset.filename.toLowerCase().split('.').pop();return ext==='ttf'?'font/ttf':ext==='otf'?'font/otf':ext==='woff'?'font/woff':ext==='woff2'?'font/woff2':asset.content_type;}
function brandView(row:BrandVersionRow) { const specification=json<unknown>(row.specification_json,null);return { id:row.id,version:row.version,revision:row.revision,status:row.status,sourceAssetIds:json<string[]>(row.source_asset_ids,[]),humanSpecification:isBrandSpecification(specification)?readableBrandSpecification(specification):row.human_specification,specification,observations:json<unknown[]>(row.observations_json,[]),conflicts:json<unknown[]>(row.conflicts_json,[]),missingAssets:json<unknown[]>(row.missing_assets_json,[]),createdAt:row.created_at,activatedAt:row.activated_at }; }
function campaignView(row:CampaignRow) { const state=row as Partial<CampaignJoinedRow>,stale=state.current_property_revision!==undefined&&(state.current_property_revision!==row.property_revision||state.facts_status!=='confirmed'||state.brand_status!=='active');return { id:row.id,propertyId:row.property_id,brandVersionId:row.brand_version_id,version:row.version,revision:row.revision,propertyRevision:row.property_revision,status:row.status,content:json<JsonObject>(row.content_json,{}),issues:json<unknown[]>(row.issues_json,[]),photoOrder:json<string[]>(row.photo_order_json,[]),crops:json<JsonObject>(row.crops_json,{}),assetIds:json<string[]>(row.asset_ids,[]),stale,approvalEligible:row.status==='ready'&&!stale&&state.current_property_revision!==undefined,createdAt:row.created_at,updatedAt:row.updated_at,approvedBy:row.approved_by,approvedAt:row.approved_at }; }
function campaignFileView(campaign:CampaignRow,file:CampaignFileRow){const previewUrl=`/api/estate-agents/campaigns/${campaign.id}/preview/${file.id}`,downloadUrl=`/api/estate-agents/campaigns/${campaign.id}/download/${file.id}`,socialPreview=file.kind==='social'&&['image/png','image/jpeg'].includes(file.content_type);return{id:file.id,kind:file.kind,filename:file.filename,contentType:file.content_type,bytes:file.bytes,digest:file.digest,...(file.kind==='preview'?{previewUrl}:socialPreview?{previewUrl,downloadUrl}:{downloadUrl})};}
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
  const propertyAssets=(await env.DB.prepare("SELECT id,bytes,kind FROM estate_assets WHERE organisation_id=? AND property_id=? AND kind NOT IN ('voice_note','transcript') AND deleted_at IS NULL AND delete_requested_at IS NULL AND is_generated=0 ORDER BY created_at").bind(organisationId,propertyId).all<{id:string;bytes:number;kind:AssetKind}>()).results;
  const sourceIds=[...new Set(json<string[]>(brand.source_asset_ids,[]))];
  const brandAssets=await assetRowsByIds<{id:string;bytes:number}>(env,organisationId,sourceIds,'id,bytes','brand_version_id IS NOT NULL AND deleted_at IS NULL AND delete_requested_at IS NULL AND is_generated=0');
  if(brandAssets.length!==sourceIds.length)throw new HTTPException(409,{message:'An approved primary logo, font or other brand asset is unavailable. Restore the brand assets or activate a new brand version.'});
  return{propertyAssets,sourceIds,brandAssets};
}
export async function estateCampaignInputBudget(env:Env,organisationId:string,propertyId:string,brandId:string){
  const brand=await env.DB.prepare("SELECT * FROM estate_brand_versions WHERE id=? AND organisation_id=? AND status='active'").bind(brandId,organisationId).first<BrandVersionRow>();
  if(!brand)throw new HTTPException(409,{message:'An agency administrator must activate the brand specification first'});
  const inventory=await campaignAssetInventory(env,organisationId,propertyId,brand),requiredBrandFiles=inventory.sourceIds.length,requiredBrandBytes=inventory.brandAssets.reduce((total,asset)=>total+asset.bytes,0),allPropertyFiles=inventory.propertyAssets.length,allPropertyBytes=inventory.propertyAssets.reduce((total,asset)=>total+asset.bytes,0);
  if(requiredBrandFiles>estateCampaignMaxFiles||requiredBrandBytes>estateCampaignMaxBytes)throw new HTTPException(413,{message:'Required active-brand assets exceed the campaign processing limit; activate a smaller brand asset set'});
  return{maxFiles:estateCampaignMaxFiles,maxBytes:estateCampaignMaxBytes,requiredBrandFiles,requiredBrandBytes,allPropertyFiles,allPropertyBytes,selectionRequired:requiredBrandFiles+allPropertyFiles>estateCampaignMaxFiles||requiredBrandBytes+allPropertyBytes>estateCampaignMaxBytes};
}
async function campaignAssetIds(env:Env,organisationId:string,propertyId:string,brand:BrandVersionRow,requested?:string[]):Promise<{assetIds:string[];propertyAssetIds:string[];photoAssetIds:string[]}>{
  const {propertyAssets,sourceIds,brandAssets}=await campaignAssetInventory(env,organisationId,propertyId,brand);
  const propertyAssetIds=requested===undefined?propertyAssets.map(asset=>asset.id):[...new Set(requested)];
  if(requested&&propertyAssetIds.length!==requested.length)throw new HTTPException(400,{message:'Choose each available property asset only once'});
  const available=new Map(propertyAssets.map(asset=>[asset.id,asset]));
  if(propertyAssetIds.some(id=>!available.has(id)))throw new HTTPException(400,{message:'Choose only available assets from this property'});
  const assetIds=[...propertyAssetIds,...sourceIds];
  if(assetIds.length>estateCampaignMaxFiles)throw new HTTPException(413,{message:'Choose fewer property assets; campaigns can process at most 100 property and brand files together'});
  const bytes=propertyAssetIds.reduce((total,id)=>total+available.get(id)!.bytes,0)+brandAssets.reduce((total,asset)=>total+asset.bytes,0);
  if(bytes>estateCampaignMaxBytes)throw new HTTPException(413,{message:'Selected property and required brand assets exceed the 20 MB processing limit; optimise or select fewer property files'});
  return{assetIds,propertyAssetIds,photoAssetIds:propertyAssetIds.filter(id=>available.get(id)?.kind==='photo')};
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
async function digest(bytes:Uint8Array) { const raw=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));return [...raw].map(v=>v.toString(16).padStart(2,'0')).join(''); }
async function history(env:Env,p:Principal,action:string,target:string,propertyId:string|null,metadata:unknown={}) { await env.DB.prepare('INSERT INTO estate_history VALUES(?,?,?,?,?,?,?,?)').bind(crypto.randomUUID(),p.organisationId,propertyId,p.userId,action,target,JSON.stringify(metadata),now()).run(); }
async function enqueue(env:EstateEnv,id:string) { await env.ESTATE_JOBS.getByName(id).enqueue(id); }
function jobAccessChanged(error:unknown):boolean{return error instanceof Error&&error.message.includes('Estate job access changed');}
function jobAssetUnavailable(error:unknown):boolean{return error instanceof Error&&error.message.includes('Estate job asset unavailable');}
async function idempotentWrite(write:()=>Promise<unknown>,env:Env,organisationId:string,type:JobType,key:string|undefined,accept:(job:JobRow)=>boolean|Promise<boolean>):Promise<JobRow|undefined>{try{await write();return;}catch(error){if(key){const prior=await env.DB.prepare('SELECT * FROM estate_jobs WHERE organisation_id=? AND type=? AND idempotency_key=?').bind(organisationId,type,key).first<JobRow>();if(prior){if(!await accept(prior))throw new HTTPException(409,{message:'This idempotency key belongs to another property or campaign'});return prior;}}if(jobAccessChanged(error))throw new HTTPException(409,{message:'Estate Agents access changed before the job was queued. Refresh and try again.'});if(jobAssetUnavailable(error))throw new HTTPException(409,{message:'A selected asset is no longer available. Refresh and choose the current files.'});throw error;}}

export const estateAgents = new Hono<AppBindings>();

/** Invoke the existing Estate Agents routes for an already-authenticated workspace principal. */
export async function estateAgentRequestForPrincipal(request:Request,env:Env,principal:Principal):Promise<Response>{
  const internal=new Hono<AppBindings>();
  internal.onError((error,c)=>{const status=error instanceof HTTPException?error.status:error instanceof z.ZodError?400:500,message=error instanceof HTTPException?error.message:error instanceof z.ZodError?'Invalid request':'The operation could not be completed. Please retry.';return c.json({error:message},status);});
  internal.use('*',async(c,next)=>{c.set('principal',principal);await next();});
  internal.route('/',estateAgents);
  return internal.fetch(request,env);
}
estateAgents.use('*',async(c,next)=>{if(!['GET','HEAD'].includes(c.req.method)&&(c.req.header('content-type')??'').startsWith('application/json'))await boundedBody(c.req.raw.clone(),256*1024);await next();});
async function uploadSignature(request: Request): Promise<Uint8Array> {
  const reader = request.clone().body?.getReader();
  const signature = new Uint8Array(4096);
  if (!reader) return signature.subarray(0, 0);
  let offset = 0;
  try {
    while (offset < signature.length) {
      const { done, value } = await reader.read();
      if (done) break;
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
estateAgents.use('*',async(c,next)=>{if(c.req.method==='POST'&&c.req.path.endsWith('/assets')){const raw=(c.req.header('content-type')??'application/octet-stream').split(';')[0]!.toLowerCase(),filename=decodeURIComponent(c.req.header('x-filename')??'').toLowerCase(),extension=filename.split('.').pop()??'',kind=c.req.header('x-asset-kind')??'';if(raw==='application/octet-stream'&&(kind!=='font'||!['ttf','otf','woff','woff2'].includes(extension)))throw new HTTPException(415,{message:'Unknown binary files are not supported'});const expected:Record<string,string[]>= {pdf:['application/pdf'],docx:['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],png:['image/png'],jpg:['image/jpeg'],jpeg:['image/jpeg'],svg:['image/svg+xml'],ttf:['font/ttf','application/octet-stream','application/font-sfnt'],otf:['font/otf','application/octet-stream','application/font-sfnt'],woff:['font/woff','application/octet-stream'],woff2:['font/woff2','application/octet-stream']};if(!expected[extension]?.includes(raw))throw new HTTPException(415,{message:'The filename and file type do not match a supported format'});const bytes=await uploadSignature(c.req.raw),ascii=new TextDecoder().decode(bytes.subarray(0,4096)).trimStart(),magic=extension==='pdf'?ascii.startsWith('%PDF-'):extension==='docx'?bytes[0]===0x50&&bytes[1]===0x4b:extension==='png'?bytes[0]===0x89&&bytes[1]===0x50&&bytes[2]===0x4e&&bytes[3]===0x47:['jpg','jpeg'].includes(extension)?bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff:extension==='svg'?/^(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(ascii):extension==='ttf'?String.fromCharCode(...bytes.subarray(0,4))==='\x00\x01\x00\x00'||String.fromCharCode(...bytes.subarray(0,4))==='true':extension==='otf'?String.fromCharCode(...bytes.subarray(0,4))==='OTTO':extension==='woff'?String.fromCharCode(...bytes.subarray(0,4))==='wOFF':extension==='woff2'?String.fromCharCode(...bytes.subarray(0,4))==='wOF2':false;if(!magic)throw new HTTPException(415,{message:'The file contents do not match the declared format'});}await next();});

estateAgents.get('/status',async c=>{ const p=c.get('principal');const role=await membership(c.env,p);const active=await c.env.DB.prepare("SELECT id FROM estate_brand_versions WHERE organisation_id=? AND status='active'").bind(p.organisationId).first<{id:string}>();return c.json({enabled:await feature(c.env,p.organisationId!),role,activeBrandId:active?.id??null,visionConfigured:Boolean(c.env.OPENROUTER_API_KEY),copyConfigured:modelConfigured(c.env),runtimeConfigured:Boolean(c.env.ESTATE_JOBS&&c.env.ESTATE_CONTAINERS)}); });
estateAgents.post('/enable',async c=>{ const p=c.get('principal');await membership(c.env,p,['owner','admin']);if(!c.env.OPENROUTER_API_KEY||!modelConfigured(c.env)||!c.env.ESTATE_JOBS||!c.env.ESTATE_CONTAINERS)throw new HTTPException(503,{message:'Configure visual analysis, copy generation and the estate runtime before enabling this plugin'});await c.env.DB.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,1,?,?) ON CONFLICT(organisation_id) DO UPDATE SET enabled=1,enabled_at=excluded.enabled_at,enabled_by=excluded.enabled_by').bind(p.organisationId,now(),p.userId).run();await audit(c.env,'estate.enabled','success',p,'estate-agents');return c.json({enabled:true}); });
estateAgents.post('/disable',async c=>{const p=c.get('principal');await membership(c.env,p,['owner','admin']);const org=p.organisationId!,ts=now(),running=await c.env.DB.prepare("SELECT id FROM estate_jobs WHERE organisation_id=? AND status IN ('queued','retry','running')").bind(org).all<{id:string}>();await c.env.DB.batch([c.env.DB.prepare('UPDATE estate_settings SET enabled=0 WHERE organisation_id=?').bind(org),c.env.DB.prepare("UPDATE estate_brand_versions SET status='failed' WHERE organisation_id=? AND status='analysing' AND EXISTS(SELECT 1 FROM estate_jobs job WHERE job.id=estate_brand_versions.analysis_job_id AND job.organisation_id=? AND job.type='brand_analysis' AND job.status IN ('queued','retry','running'))").bind(org,org),c.env.DB.prepare("UPDATE estate_campaigns SET status='failed' WHERE organisation_id=? AND status='generating' AND EXISTS(SELECT 1 FROM estate_jobs job WHERE job.target_id=estate_campaigns.id AND job.organisation_id=? AND job.type='campaign_render' AND job.status IN ('queued','retry','running'))").bind(org,org),c.env.DB.prepare("UPDATE estate_jobs SET status='cancelled',error='Cancelled because Estate Agents was disabled.',finished_at=?,updated_at=? WHERE organisation_id=? AND status IN ('queued','retry','running')").bind(ts,ts,org)]);await Promise.allSettled(running.results.map(job=>c.env.ESTATE_CONTAINERS.getByName(job.id).cancel()));await audit(c.env,'estate.disabled','success',p,'estate-agents');return c.json({enabled:false,preserved:true});});

estateAgents.get('/properties', async c => {
  const org = await enabled(c.env, c.get('principal'));
  const type = c.req.query('type'), category = c.req.query('category'), status = c.req.query('status'), query = (c.req.query('q') ?? '').trim();
  if (type && !estatePropertyListType.safeParse(type).success) throw new HTTPException(400, { message: 'Invalid listing type' });
  if (category && !estatePropertyCategory.safeParse(category).success) throw new HTTPException(400, { message: 'Invalid property category' });
  const workflowFilter = c.req.query('workflow');
  const workflowCondition = workflowFilter ? estateWorkflowFilters.get(workflowFilter) : undefined;
  if (workflowFilter && !workflowCondition) throw new HTTPException(400, { message: 'Invalid workflow filter' });
  const conditions = ['property.organisation_id=?'];
  const values = [org];
  if (type === 'auction') conditions.push('property.is_auction=1');
  else if (type) { conditions.push('property.marketing_type=?'); values.push(type); }
  if (category) { conditions.push('property.category=?'); values.push(category); }
  if (status) { conditions.push('property.status=?'); values.push(status); }
  if (query) {
    conditions.push("property.address LIKE ? ESCAPE '\\'");
    values.push(`%${query.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`);
  }
  const rows = await c.env.DB.prepare(`
    SELECT * FROM (SELECT property.*, ${estateWorkflowColumns}, (
      SELECT asset.id FROM estate_assets asset
      WHERE asset.organisation_id=property.organisation_id AND asset.property_id=property.id
        AND ${thumbnailSources} AND asset.deleted_at IS NULL AND asset.delete_requested_at IS NULL
      ORDER BY asset.created_at, asset.id LIMIT 1
    ) AS cover_photo_id
    FROM estate_properties property ${estateWorkflowJoins} WHERE ${conditions.join(' AND ')})
    ${workflowCondition ? `WHERE ${workflowCondition}` : ''}
    ORDER BY updated_at DESC,id LIMIT 200
  `).bind(c.env.ESTATE_IMAGES ? thumbnailSourceMaxBytes : 0, ...values).all<PropertyListRow>();
  return c.json({ properties: rows.results.map(row => ({
    ...propertyView(row), workflow: estateWorkflow(row),
    ...(row.cover_photo_id ? { coverPhotoUrl: `/api/estate-agents/properties/${row.id}/assets/${row.cover_photo_id}/thumbnail` } : {}),
  })) });
});
estateAgents.post('/properties',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),input=propertyInput.parse(await c.req.json()),id=crypto.randomUUID(),ts=now();
  const load=(resourceId:string)=>c.env.DB.prepare('SELECT * FROM estate_properties WHERE id=? AND organisation_id=?').bind(resourceId,org).first<PropertyRow>();
  const receipt=await estateReceipt(c.req.raw,p,'property.create',input),replay=await replayEstateReceipt(c.env,receipt,load);
  if(replay)return c.json({property:propertyView(replay)},201);
  const isAuction=input.isAuction??false;
  validateListingType(input.marketingType,isAuction);
  const write=c.env.DB.prepare(`INSERT INTO estate_properties(id,organisation_id,category,marketing_type,is_auction,address,price,price_qualifier,bedrooms,bathrooms,facts_json,created_by,created_at,updated_by,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`).bind(id,org,input.category??null,input.marketingType,Number(isAuction),input.address,input.price??null,input.priceQualifier??null,input.bedrooms??null,input.bathrooms??null,JSON.stringify(input.facts),p.userId,ts,p.userId,ts);
  const {row,replayed}=await writeEstateReceipt(c.env,receipt,id,write,load);
  if(!row)throw new Error('Property insert did not return a row');
  if(!replayed)await history(c.env,p,'property.created',id,id);
  return c.json({property:propertyView(row)},201);
});
estateAgents.get('/properties/:id',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),id=c.req.param('id');
  const campaignLimit=z.coerce.number().int().min(1).max(estateCampaignPageMaximum).parse(c.req.query('campaignLimit')??estateCampaignPageDefault);
  const campaignBeforeVersion=c.req.query('campaignBeforeVersion')===undefined?undefined:z.coerce.number().int().positive().parse(c.req.query('campaignBeforeVersion'));
  const row=await c.env.DB.prepare(`SELECT property.*,${estateWorkflowColumns} FROM estate_properties property ${estateWorkflowJoins} WHERE property.id=? AND property.organisation_id=?`).bind(id,org).first<PropertyRow & EstateWorkflowRow>();
  if(!row)throw new HTTPException(404,{message:'Property not found'});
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
      AND (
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
      )
    ORDER BY job.created_at DESC,job.rowid DESC
    LIMIT 100
  `).bind(org,id,org,id).all<JobRow>();
  const campaignConditions=['campaign.organisation_id=?','campaign.property_id=?'],campaignBindings:Array<string|number>=[org,id];
  if(campaignBeforeVersion!==undefined){campaignConditions.push('campaign.version<?');campaignBindings.push(campaignBeforeVersion);}
  const campaignRows=await c.env.DB.prepare(`SELECT campaign.*,property.revision AS current_property_revision,property.facts_status,brand.status AS brand_status FROM estate_campaigns campaign JOIN estate_properties property ON property.id=campaign.property_id AND property.organisation_id=campaign.organisation_id JOIN estate_brand_versions brand ON brand.id=campaign.brand_version_id AND brand.organisation_id=campaign.organisation_id WHERE ${campaignConditions.join(' AND ')} ORDER BY campaign.version DESC LIMIT ?`).bind(...campaignBindings,campaignLimit+1).all<CampaignJoinedRow>();
  const campaignHasMore=campaignRows.results.length>campaignLimit,campaigns=campaignRows.results.slice(0,campaignLimit),campaignIds=campaigns.map(campaign=>campaign.id);
  const campaignFiles:Promise<{results:CampaignFileRow[]}>=campaignIds.length
    ?c.env.DB.prepare(`SELECT f.id,f.campaign_id,f.kind,f.filename,f.content_type,f.bytes,f.digest FROM estate_campaign_files f WHERE f.organisation_id=? AND f.campaign_id IN (${campaignIds.map(()=>'?').join(',')}) ORDER BY f.created_at`).bind(org,...campaignIds).all<CampaignFileRow>()
    :Promise.resolve({results:[]});
  const [assets,files,events,messages,jobs,suggestionJob]=await Promise.all([
    c.env.DB.prepare('SELECT * FROM estate_assets WHERE organisation_id=? AND property_id=? AND deleted_at IS NULL AND delete_requested_at IS NULL ORDER BY created_at').bind(org,id).all<AssetRow>(),
    campaignFiles,
    c.env.DB.prepare('SELECT action,target_id AS targetId,metadata_json,created_at AS createdAt,actor_user_id AS actorUserId FROM estate_history WHERE organisation_id=? AND property_id=? ORDER BY created_at DESC LIMIT 200').bind(org,id).all<HistoryQueryRow>(),
    c.env.DB.prepare('SELECT id,user_id,role,content,job_id,created_at FROM estate_property_messages WHERE organisation_id=? AND property_id=? ORDER BY created_at DESC LIMIT 100').bind(org,id).all<PropertyMessageRow>(),
    recoverableJobs(),
    row.fact_suggestions_job_id?c.env.DB.prepare("SELECT result_json FROM estate_jobs WHERE id=? AND organisation_id=? AND type='property_extraction' AND status='succeeded'").bind(row.fact_suggestions_job_id,org).first<{result_json:string|null}>():null,
  ]);
  const filesByCampaign=new Map<string,CampaignFileRow[]>();for(const file of files.results){const current=filesByCampaign.get(file.campaign_id)??[];current.push(file);filesByCampaign.set(file.campaign_id,current);}
  const campaignViews=campaigns.map(campaign=>({...campaignView(campaign),files:(filesByCampaign.get(campaign.id)??[]).map(file=>campaignFileView(campaign,file))}));
  const factConflicts=extractionResult.safeParse(json<unknown>(suggestionJob?.result_json,null));
  return c.json({property:{...propertyView(row,factConflicts.success?factConflicts.data.conflicts:[]),workflow:estateWorkflow(row)},assets:assets.results.map(assetView),campaigns:campaignViews,campaignPage:{limit:campaignLimit,hasMore:campaignHasMore,nextCursor:campaignHasMore?campaigns.at(-1)!.version:null},jobs:jobs.results.map(jobView),messages:[...messages.results].reverse(),history:events.results.map(event=>({action:event.action,targetId:event.targetId,metadata:json(event.metadata_json,{}),createdAt:event.createdAt,actorUserId:event.actorUserId}))});
});
estateAgents.patch('/properties/:id',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),input=mutableProperty.parse(await c.req.json()),id=c.req.param('id'),ts=now();
  const load=(resourceId:string)=>c.env.DB.prepare('SELECT * FROM estate_properties WHERE id=? AND organisation_id=?').bind(resourceId,org).first<PropertyRow>();
  const receipt=await estateReceipt(c.req.raw,p,`property.update:${id}`,input),replay=await replayEstateReceipt(c.env,receipt,load);
  if(replay)return c.json({property:propertyView(replay)});
  const current=await load(id);if(!current)throw new HTTPException(404,{message:'Property not found'});
  const values={category:input.category===undefined?current.category:input.category,marketingType:input.marketingType??current.marketing_type,isAuction:input.isAuction??(current.is_auction===1),address:input.address??current.address,price:input.price===undefined?current.price:input.price,priceQualifier:input.priceQualifier===undefined?current.price_qualifier:input.priceQualifier,bedrooms:input.bedrooms===undefined?current.bedrooms:input.bedrooms,bathrooms:input.bathrooms===undefined?current.bathrooms:input.bathrooms,facts:input.facts??json(current.facts_json,{})};
  validateListingType(values.marketingType,values.isAuction);
  const factsJson=JSON.stringify(values.facts),factsChanged=factsJson!==current.facts_json,confirmedFieldsChanged=values.category!==current.category||values.marketingType!==current.marketing_type||Number(values.isAuction)!==current.is_auction||values.address!==current.address||values.price!==current.price||values.priceQualifier!==current.price_qualifier||values.bedrooms!==current.bedrooms||values.bathrooms!==current.bathrooms,factsInvalidated=factsChanged||confirmedFieldsChanged,status=input.status??(factsInvalidated?'draft':current.status);
  const write=c.env.DB.prepare(`UPDATE estate_properties SET category=?,marketing_type=?,is_auction=?,address=?,price=?,price_qualifier=?,bedrooms=?,bathrooms=?,facts_json=?,fact_suggestions_json=?,fact_suggestions_job_id=?,facts_status=?,status=?,revision=revision+1,updated_by=?,updated_at=? WHERE id=? AND organisation_id=? AND revision=? RETURNING *`).bind(values.category,values.marketingType,Number(values.isAuction),values.address,values.price,values.priceQualifier,values.bedrooms,values.bathrooms,factsJson,factsInvalidated?'[]':current.fact_suggestions_json,factsInvalidated?null:current.fact_suggestions_job_id,factsInvalidated?'unconfirmed':current.facts_status,status,p.userId,ts,id,org,input.revision);
  const {row,replayed}=await writeEstateReceipt(c.env,receipt,id,write,load);
  if(!row)throw new HTTPException(409,{message:'This property changed. Refresh and try again.'});if(!replayed)await history(c.env,p,'property.updated',id,id,{revision:row.revision});return c.json({property:propertyView(row)});
});
estateAgents.post('/properties/:id/facts/confirm',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),id=c.req.param('id');
  const input=z.object({revision:z.number().int().positive(),facts:factsValue}).strict().parse(await c.req.json());
  const load=(resourceId:string)=>c.env.DB.prepare('SELECT * FROM estate_properties WHERE id=? AND organisation_id=?').bind(resourceId,org).first<PropertyRow>();
  const receipt=await estateReceipt(c.req.raw,p,`property.confirm:${id}`,input),replay=await replayEstateReceipt(c.env,receipt,load);
  if(replay)return c.json({property:propertyView(replay)});
  const write=c.env.DB.prepare("UPDATE estate_properties SET facts_json=?,facts_status='confirmed',status='facts_confirmed',revision=revision+1,updated_by=?,updated_at=? WHERE id=? AND organisation_id=? AND revision=? RETURNING *").bind(JSON.stringify(input.facts),p.userId,now(),id,org,input.revision);
  const {row,replayed}=await writeEstateReceipt(c.env,receipt,id,write,load);
  if(!row)throw new HTTPException(409,{message:'This property changed. Refresh and try again.'});
  if(!replayed)await history(c.env,p,'property.facts_confirmed',id,id,{revision:row.revision});
  return c.json({property:propertyView(row)});
});

async function upload(c:Context<AppBindings>,owner:'property'|'brand'){
  const p=c.get('principal'),env=c.env,org=await enabled(env,p);
  const filename=safeFilename(decodeURIComponent(c.req.header('x-filename')??''));
  const contentType=(c.req.header('content-type')??'application/octet-stream').split(';')[0]!.trim().toLowerCase();
  if(!allowedContentTypes.has(contentType))throw new HTTPException(415,{message:'Use PDF, DOCX, PNG, JPEG, SVG or a standard font file'});
  const kind=(c.req.header('x-asset-kind')??(owner==='brand'?'brand':'other')) as AssetKind;
  const valid:AssetKind[]=owner==='brand'?['brand','font','logo','guideline','example','other']:['photo','floor_plan','ber','particulars','other'];
  if(!valid.includes(kind))throw new HTTPException(400,{message:'Invalid asset kind'});
  const bytes=await boundedBody(c.req.raw,Number(env.MAX_FILE_BYTES));
  if(!bytes.length)throw new HTTPException(400,{message:'The file is empty'});
  const sha=await digest(bytes);
  const load=(id:string)=>env.DB.prepare('SELECT * FROM estate_assets WHERE id=? AND organisation_id=? AND deleted_at IS NULL AND delete_requested_at IS NULL').bind(id,org).first<AssetRow>();
  const receipt=owner==='property'
    ? await estateReceipt(c.req.raw,p,`property.upload:${c.req.param('id')}`,{filename,contentType,kind,sha})
    : undefined;
  const replay=await replayEstateReceipt(env,receipt,load);
  if(replay)return c.json({asset:assetView(replay)},201);
  let propertyId:string|null=null,brandId:string|null=null;
  if(owner==='property'){
    propertyId=c.req.param('id');
    if(!await env.DB.prepare('SELECT id FROM estate_properties WHERE id=? AND organisation_id=?').bind(propertyId,org).first())throw new HTTPException(404,{message:'Property not found'});
  }else{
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
  const org = await enabled(c.env, c.get('principal'));
  const images = c.env.ESTATE_IMAGES;
  if (!images) throw new HTTPException(503, { message: 'Property thumbnails are unavailable' });
  const propertyId = c.req.param('id'), assetId = c.req.param('assetId');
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
    const thumbnail = await images.input(original.body)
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
      headers: { 'content-type': 'image/webp', 'cache-control': 'max-age=3600' },
    })).catch(() => undefined);
    return new Response(bytes, { headers: thumbnailHeaders });
  } catch {
    throw new HTTPException(503, { message: 'Property thumbnail could not be generated' });
  }
});
estateAgents.get('/properties/:id/assets/:assetId',async c=>{const p=c.get('principal'),org=await enabled(c.env,p);const row=await c.env.DB.prepare('SELECT * FROM estate_assets WHERE id=? AND organisation_id=? AND property_id=? AND deleted_at IS NULL AND delete_requested_at IS NULL').bind(c.req.param('assetId'),org,c.req.param('id')).first<AssetRow>();if(!row)throw new HTTPException(404,{message:'Property asset not found'});const object=await c.env.FILES.get(row.storage_key);if(!object)throw new HTTPException(503,{message:'Property asset could not be restored'});return new Response(object.body,{headers:{'content-type':row.content_type,'content-length':String(row.bytes),'content-disposition':`attachment; filename*=UTF-8''${encodeURIComponent(row.filename)}`,'x-content-type-options':'nosniff','cache-control':'private, no-store'}});});
estateAgents.delete('/properties/:id/assets/:assetId',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),assetId=c.req.param('assetId'),propertyId=c.req.param('id'),ts=now();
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
estateAgents.get('/brand/assets/:assetId',async c=>{const p=c.get('principal'),org=await enabled(c.env,p);const row=await c.env.DB.prepare('SELECT * FROM estate_assets WHERE id=? AND organisation_id=? AND brand_version_id IS NOT NULL AND deleted_at IS NULL AND delete_requested_at IS NULL').bind(c.req.param('assetId'),org).first<AssetRow>();if(!row)throw new HTTPException(404,{message:'Brand asset not found'});const object=await c.env.FILES.get(row.storage_key);if(!object)throw new HTTPException(503,{message:'Brand asset could not be restored'});return new Response(object.body,{headers:{'content-type':row.content_type,'content-length':String(row.bytes),'content-disposition':`attachment; filename*=UTF-8''${encodeURIComponent(row.filename)}`,'x-content-type-options':'nosniff','cache-control':'private, no-store'}});});
estateAgents.get('/brand/:brandId/previews/:assetId',async c=>{const p=c.get('principal'),org=await enabled(c.env,p);const row=await c.env.DB.prepare("SELECT * FROM estate_assets WHERE id=? AND organisation_id=? AND brand_version_id=? AND is_generated=1 AND kind='example' AND deleted_at IS NULL AND delete_requested_at IS NULL AND content_type IN ('image/png','image/jpeg','application/pdf')").bind(c.req.param('assetId'),org,c.req.param('brandId')).first<AssetRow>();if(!row)throw new HTTPException(404,{message:'Brand preview not found'});const object=await c.env.FILES.get(row.storage_key);if(!object)throw new HTTPException(503,{message:'Brand preview could not be restored'});return new Response(object.body,{headers:{'content-type':row.content_type,'content-length':String(row.bytes),'content-disposition':`inline; filename*=UTF-8''${encodeURIComponent(row.filename)}`,'x-content-type-options':'nosniff','cache-control':'private, no-store'}});});
estateAgents.post('/properties/:id/extract', async c => {
  const p = c.get('principal'), org = await enabled(c.env, p), propertyId = c.req.param('id');
  const input = z.object({
    revision: z.number().int().positive(),
    assetIds: z.array(z.uuid()).max(100).optional(),
    idempotencyKey: z.string().min(8).max(200).optional(),
  }).strict().parse(await c.req.json());
  const fingerprint = await hash(JSON.stringify(['property.extract', propertyId, input]));
  const matches = (job: JobRow) => job.actor_user_id === p.userId && job.target_id === propertyId
    && json<{ fingerprint?: string }>(job.snapshot_json, {}).fingerprint === fingerprint;
  const reply = (job: JobRow) => c.json({ job: { id: job.id, status: job.status, result: json<unknown>(job.result_json, null) } }, job.status === 'succeeded' ? 200 : 202);
  if (input.idempotencyKey) {
    const prior = await c.env.DB.prepare("SELECT * FROM estate_jobs WHERE organisation_id=? AND type='property_extraction' AND idempotency_key=?")
      .bind(org, input.idempotencyKey).first<JobRow>();
    if (prior) {
      if (!matches(prior)) throw new HTTPException(409, { message: 'This retry belongs to a different document check.' });
      return reply(prior);
    }
  }
  const property = await c.env.DB.prepare('SELECT * FROM estate_properties WHERE id=? AND organisation_id=? AND revision=?')
    .bind(propertyId, org, input.revision).first<PropertyRow>();
  if (!property) throw new HTTPException(409, { message: 'This property changed. Refresh and try again.' });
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
  const raced = await idempotentWrite(() => c.env.DB.prepare(`
    INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,idempotency_key,snapshot_json,created_at,updated_at)
    VALUES(?,?,?,?,?,'queued',?,?,?,?)
  `).bind(jobId, org, p.userId, 'property_extraction', propertyId, input.idempotencyKey ?? null, JSON.stringify(snapshot), ts, ts).run(),
    c.env, org, 'property_extraction', input.idempotencyKey, matches);
  if (raced) return reply(raced);
  await enqueue(c.env, jobId);
  return c.json({ job: { id: jobId, status: 'queued' } }, 202);
});
estateAgents.post('/properties/:id/assistant',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),propertyId=c.req.param('id'),input=z.object({message:estateAssistantMessageSchema,threadId:z.string().max(100).optional(),assetIds:z.array(z.uuid()).max(estateCampaignMaxFiles).optional(),idempotencyKey:z.string().min(8).max(200).optional()}).strict().parse(await c.req.json());
  if(input.idempotencyKey){const prior=await c.env.DB.prepare('SELECT * FROM estate_jobs WHERE organisation_id=? AND type=? AND idempotency_key=?').bind(org,'property_assistant',input.idempotencyKey).first<JobRow>();if(prior){if(prior.target_id!==propertyId)throw new HTTPException(409,{message:'This idempotency key belongs to another property'});const message=await c.env.DB.prepare("SELECT id,role,content,job_id AS jobId,created_at AS createdAt FROM estate_property_messages WHERE job_id=? AND role='user'").bind(prior.id).first();const priorSnapshot=json<Record<string,unknown>>(prior.snapshot_json,{});return c.json({message,sourceSelection:priorSnapshot.sourceSelection,job:{id:prior.id,status:prior.status,result:json(prior.result_json,null)}},prior.status==='succeeded'?200:202);}}
  const property=await c.env.DB.prepare('SELECT * FROM estate_properties WHERE id=? AND organisation_id=?').bind(propertyId,org).first<PropertyRow>();if(!property)throw new HTTPException(404,{message:'Property not found'});
  const [messages,selection]=await Promise.all([c.env.DB.prepare('SELECT role,content FROM estate_property_messages WHERE organisation_id=? AND property_id=? ORDER BY created_at DESC LIMIT 20').bind(org,propertyId).all(),assistantAssetSelection(c.env,org,propertyId,input.assetIds)]),jobId=crypto.randomUUID(),messageId=crypto.randomUUID(),ts=now(),snapshot={property:propertyView(property),assetIds:selection.assets.map(asset=>asset.id),sourceSelection:selection.sourceSelection,message:input.message,history:[...messages.results].reverse(),threadId:input.threadId??propertyId},raced=await idempotentWrite(()=>c.env.DB.batch([c.env.DB.prepare('INSERT INTO estate_property_messages VALUES(?,?,?,?,?,?,?,?)').bind(messageId,org,propertyId,p.userId,'user',input.message,jobId,ts),c.env.DB.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,idempotency_key,snapshot_json,created_at,updated_at) VALUES(?,?,?,?,?,'queued',?,?,?,?)").bind(jobId,org,p.userId,'property_assistant',propertyId,input.idempotencyKey??null,JSON.stringify(snapshot),ts,ts)]),c.env,org,'property_assistant',input.idempotencyKey,prior=>prior.target_id===propertyId);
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
      AND (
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
      )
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
  const current=(asset:AssetRow,version:BrandVersionRow)=>asset.brand_version_id===version.id
    && asset.is_generated===1
    && version.analysis_job_id!==null
    && asset.generated_by_job_id===version.analysis_job_id;
  const visibleGenerated=assets.results.filter(asset=>versionRows.some(version=>current(asset,version)));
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
  const p=c.get('principal'),org=await enabled(c.env,p),input=z.object({assetIds:z.array(z.uuid()).min(1).max(100),idempotencyKey:z.string().min(8).max(200).optional()}).strict().parse(await c.req.json());
  const assetIds=[...new Set(input.assetIds)].sort(),accepts=(job:JobRow)=>JSON.stringify([...json<BrandAnalysisSnapshot>(job.snapshot_json,{}).assetIds??[]].sort())===JSON.stringify(assetIds);
  const assets=await assetRowsByIds<AssetRow>(c.env,org,assetIds,'*','brand_version_id IS NOT NULL AND deleted_at IS NULL AND delete_requested_at IS NULL AND is_generated=0');
  if(assets.length!==assetIds.length)throw new HTTPException(400,{message:'One or more brand source assets are unavailable'});
  if(assets.reduce((sum,asset)=>sum+asset.bytes,0)>estateCampaignMaxBytes)throw new HTTPException(413,{message:'Selected brand assets exceed the 20 MB processing limit; optimise or select fewer files'});
  const existing=input.idempotencyKey?await c.env.DB.prepare('SELECT * FROM estate_jobs WHERE organisation_id=? AND type=? AND idempotency_key=?').bind(org,'brand_analysis',input.idempotencyKey).first<JobRow>():null;
  if(existing){if(!accepts(existing))throw new HTTPException(409,{message:'This idempotency key belongs to another brand analysis'});const current=await c.env.DB.prepare('SELECT * FROM estate_brand_versions WHERE id=? AND organisation_id=?').bind(existing.target_id,org).first<BrandVersionRow>();return c.json({version:brandView(current!),job:{id:existing.id,status:existing.status}},existing.status==='succeeded'?200:202);}
  const versionId=crypto.randomUUID(),jobId=crypto.randomUUID(),ts=now(),snapshot={versionId,assetIds};
  const raced=await idempotentWrite(()=>c.env.DB.batch([c.env.DB.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,idempotency_key,snapshot_json,created_at,updated_at) VALUES(?,?,?,?,?,'queued',?,?,?,?)").bind(jobId,org,p.userId,'brand_analysis',versionId,input.idempotencyKey??null,JSON.stringify(snapshot),ts,ts),c.env.DB.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,source_asset_ids,created_by,created_at,analysis_job_id) VALUES(?,?,(SELECT COALESCE(MAX(version),0)+1 FROM estate_brand_versions WHERE organisation_id=?),'analysing',?,?,?,?)").bind(versionId,org,org,JSON.stringify(assetIds),p.userId,ts,jobId)]),c.env,org,'brand_analysis',input.idempotencyKey,accepts);
  if(raced){const version=await c.env.DB.prepare('SELECT * FROM estate_brand_versions WHERE id=? AND organisation_id=?').bind(raced.target_id,org).first<BrandVersionRow>();return c.json({version:brandView(version!),job:{id:raced.id,status:raced.status}},raced.status==='succeeded'?200:202);}
  await enqueue(c.env,jobId);const version=await c.env.DB.prepare('SELECT * FROM estate_brand_versions WHERE id=?').bind(versionId).first<BrandVersionRow>();return c.json({version:brandView(version!),job:{id:jobId,status:'queued'}},202);
});
estateAgents.patch('/brand/:id',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),sourceBrandId=c.req.param('id');await membership(c.env,p,['owner','admin']);const input=z.object({revision:z.number().int().positive(),humanSpecification:z.string().min(1).max(100000),specification:z.record(z.string(),z.unknown()),idempotencyKey:z.string().min(8).max(200).optional()}).strict().parse(await c.req.json());if(!validateBrandSpecification(input.specification))throw new HTTPException(400,{message:'The design specification does not match the supported schema'});
  const accepts=(prior:JobRow)=>json<BrandAnalysisSnapshot>(prior.snapshot_json,{}).sourceBrandId===sourceBrandId;
  if(input.idempotencyKey){const prior=await c.env.DB.prepare('SELECT * FROM estate_jobs WHERE organisation_id=? AND type=? AND idempotency_key=?').bind(org,'brand_analysis',input.idempotencyKey).first<JobRow>();if(prior){if(!accepts(prior))throw new HTTPException(409,{message:'This idempotency key belongs to another brand revision'});const version=await c.env.DB.prepare('SELECT * FROM estate_brand_versions WHERE id=? AND organisation_id=?').bind(prior.target_id,org).first<BrandVersionRow>();return c.json({version:brandView(version!),job:{id:prior.id,status:prior.status}},prior.status==='succeeded'?200:202);}}
  const current=await c.env.DB.prepare('SELECT * FROM estate_brand_versions WHERE id=? AND organisation_id=?').bind(sourceBrandId,org).first<BrandVersionRow>();if(!current||current.revision!==input.revision)throw new HTTPException(409,{message:'This brand proposal changed. Refresh and try again.'});let versionId=current.id;const jobId=crypto.randomUUID(),ts=now(),assets=json<string[]>(current.source_asset_ids,[]),snapshot={versionId,sourceBrandId,assetIds:assets,providedSpecification:input.specification,previewOnly:true},statements:D1PreparedStatement[]=[];
  if(['draft','failed'].includes(current.status)){
    statements.push(c.env.DB.prepare(`INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,idempotency_key,snapshot_json,created_at,updated_at)
      SELECT ?,?,?, 'brand_analysis',target.id,'queued',?,?,?,? FROM estate_brand_versions target
      WHERE target.id=? AND target.organisation_id=? AND target.revision=? AND target.status IN ('draft','failed')
      AND NOT EXISTS(SELECT 1 FROM estate_jobs active WHERE active.organisation_id=target.organisation_id AND active.type='brand_analysis' AND active.target_id=target.id AND active.status IN ('queued','retry','running'))`)
      .bind(jobId,org,p.userId,input.idempotencyKey??null,JSON.stringify(snapshot),ts,ts,versionId,org,input.revision));
    statements.push(c.env.DB.prepare("UPDATE estate_brand_versions SET status='analysing',human_specification=?,specification_json=?,analysis_job_id=?,revision=revision+1 WHERE id=? AND organisation_id=? AND revision=? AND status IN ('draft','failed') AND EXISTS(SELECT 1 FROM estate_jobs WHERE id=? AND target_id=estate_brand_versions.id)").bind(input.humanSpecification,JSON.stringify(input.specification),jobId,versionId,org,input.revision,jobId));
  }else{
    versionId=crypto.randomUUID();snapshot.versionId=versionId;
    statements.push(c.env.DB.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,idempotency_key,snapshot_json,created_at,updated_at) VALUES(?,?,?,?,?,'queued',?,?,?,?)").bind(jobId,org,p.userId,'brand_analysis',versionId,input.idempotencyKey??null,JSON.stringify(snapshot),ts,ts));
    statements.push(c.env.DB.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,source_asset_ids,human_specification,specification_json,created_by,created_at,analysis_job_id) VALUES(?,?,(SELECT COALESCE(MAX(version),0)+1 FROM estate_brand_versions WHERE organisation_id=?),'analysing',?,?,?,?,?,?)").bind(versionId,org,org,current.source_asset_ids,input.humanSpecification,JSON.stringify(input.specification),p.userId,ts,jobId));
  }
  const raced=await idempotentWrite(()=>c.env.DB.batch(statements),c.env,org,'brand_analysis',input.idempotencyKey,accepts);if(raced){const version=await c.env.DB.prepare('SELECT * FROM estate_brand_versions WHERE id=? AND organisation_id=?').bind(raced.target_id,org).first<BrandVersionRow>();return c.json({version:brandView(version!),job:{id:raced.id,status:raced.status}},raced.status==='succeeded'?200:202);}const queued=await c.env.DB.prepare('SELECT * FROM estate_jobs WHERE id=? AND organisation_id=?').bind(jobId,org).first<JobRow>();if(!queued){const winner=input.idempotencyKey?await c.env.DB.prepare('SELECT * FROM estate_jobs WHERE organisation_id=? AND type=? AND idempotency_key=?').bind(org,'brand_analysis',input.idempotencyKey).first<JobRow>():null;if(winner&&accepts(winner)){const version=await c.env.DB.prepare('SELECT * FROM estate_brand_versions WHERE id=? AND organisation_id=?').bind(winner.target_id,org).first<BrandVersionRow>();return c.json({version:brandView(version!),job:{id:winner.id,status:winner.status}},winner.status==='succeeded'?200:202);}throw new HTTPException(409,{message:'This brand proposal changed. Refresh and try again.'});}await enqueue(c.env,jobId);const version=await c.env.DB.prepare('SELECT * FROM estate_brand_versions WHERE id=?').bind(versionId).first<BrandVersionRow>();return c.json({version:brandView(version!),job:{id:jobId,status:'queued'}},202);
});
estateAgents.post('/brand/:id/activate',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p);
  await membership(c.env,p,['owner','admin']);
  const {revision}=z.object({revision:z.number().int().positive()}).strict().parse(await c.req.json());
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
  const p=c.get('principal'),org=await enabled(c.env,p),input=z.object({revision:z.number().int().positive(),assetIds:estateCampaignAssetIds,idempotencyKey:z.string().min(8).max(200).optional()}).strict().parse(await c.req.json()),propertyId=c.req.param('id');
  const fingerprint=await hash(JSON.stringify(['campaign.create',propertyId,input]));
  const matches=(job:JobRow)=>job.actor_user_id===p.userId&&json<{fingerprint?:string}>(job.snapshot_json,{}).fingerprint===fingerprint;
  const existing=input.idempotencyKey?await c.env.DB.prepare('SELECT * FROM estate_jobs WHERE organisation_id=? AND type=? AND idempotency_key=?').bind(org,'campaign_render',input.idempotencyKey).first<JobRow>():null;if(existing){const campaign=await c.env.DB.prepare('SELECT * FROM estate_campaigns WHERE id=? AND organisation_id=?').bind(existing.target_id,org).first<CampaignRow>();if(!matches(existing)||!campaign||campaign.property_id!==propertyId)throw new HTTPException(409,{message:'This idempotency key belongs to another property'});return c.json({campaign:campaignView(campaign!),job:{id:existing.id,status:existing.status}},existing.status==='succeeded'?200:202);}
  const prop=await c.env.DB.prepare("SELECT * FROM estate_properties WHERE id=? AND organisation_id=? AND revision=? AND facts_status='confirmed'").bind(propertyId,org,input.revision).first<PropertyRow>();if(!prop)throw new HTTPException(409,{message:'Confirm the current property facts before generating a campaign'});
  const brand=await c.env.DB.prepare("SELECT * FROM estate_brand_versions WHERE organisation_id=? AND status='active'").bind(org).first<BrandVersionRow>();if(!brand)throw new HTTPException(409,{message:'An agency administrator must activate the brand specification first'});
  const selection=await campaignAssetIds(c.env,org,propertyId,brand,input.assetIds),campaignId=crypto.randomUUID(),jobId=crypto.randomUUID(),ts=now(),snapshot={fingerprint,property:propertyView(prop),brand:brandView(brand),assetIds:selection.assetIds};
  const raced=await idempotentWrite(()=>c.env.DB.batch([c.env.DB.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,asset_ids,created_by,created_at,updated_by,updated_at) VALUES(?,?,?,?,(SELECT COALESCE(MAX(version),0)+1 FROM estate_campaigns WHERE property_id=?),?,'generating',?,?,?,?,?)").bind(campaignId,org,propertyId,brand.id,propertyId,prop.revision,JSON.stringify(selection.propertyAssetIds),p.userId,ts,p.userId,ts),c.env.DB.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,idempotency_key,snapshot_json,created_at,updated_at) VALUES(?,?,?,?,?,'queued',?,?,?,?)").bind(jobId,org,p.userId,'campaign_render',campaignId,input.idempotencyKey??null,JSON.stringify(snapshot),ts,ts)]),c.env,org,'campaign_render',input.idempotencyKey,async prior=>matches(prior)&&(await c.env.DB.prepare('SELECT property_id FROM estate_campaigns WHERE id=? AND organisation_id=?').bind(prior.target_id,org).first<{property_id:string}>())?.property_id===propertyId);if(raced){const campaign=await c.env.DB.prepare('SELECT * FROM estate_campaigns WHERE id=? AND organisation_id=?').bind(raced.target_id,org).first<CampaignRow>();return c.json({campaign:campaignView(campaign!),job:{id:raced.id,status:raced.status}},raced.status==='succeeded'?200:202);}await enqueue(c.env,jobId);const campaign=await c.env.DB.prepare('SELECT * FROM estate_campaigns WHERE id=?').bind(campaignId).first<CampaignRow>();return c.json({campaign:campaignView(campaign!),job:{id:jobId,status:'queued'}},202);
});
estateAgents.get('/campaigns/:id',async c=>{const p=c.get('principal'),org=await enabled(c.env,p),id=c.req.param('id'),campaign=await c.env.DB.prepare('SELECT campaign.*,property.revision AS current_property_revision,property.facts_status,brand.status AS brand_status FROM estate_campaigns campaign JOIN estate_properties property ON property.id=campaign.property_id AND property.organisation_id=campaign.organisation_id JOIN estate_brand_versions brand ON brand.id=campaign.brand_version_id AND brand.organisation_id=campaign.organisation_id WHERE campaign.id=? AND campaign.organisation_id=?').bind(id,org).first<CampaignJoinedRow>();if(!campaign)throw new HTTPException(404,{message:'Campaign not found'});const files=await c.env.DB.prepare('SELECT id,campaign_id,kind,filename,content_type,bytes,digest FROM estate_campaign_files WHERE campaign_id=? AND organisation_id=? ORDER BY created_at').bind(id,org).all<CampaignFileRow>();return c.json({campaign:{...campaignView(campaign),files:files.results.map(file=>campaignFileView(campaign,file))}});});
estateAgents.get('/jobs/:id',async c=>{const p=c.get('principal'),org=await enabled(c.env,p);const row=await c.env.DB.prepare('SELECT id,type,target_id,status,attempts,error,result_json,created_at,started_at,finished_at FROM estate_jobs WHERE id=? AND organisation_id=?').bind(c.req.param('id'),org).first<JobRow>();if(!row)throw new HTTPException(404,{message:'Job not found'});return c.json({job:jobView(row)});});
estateAgents.post('/jobs/:id/cancel',async c=>{const p=c.get('principal'),org=await enabled(c.env,p),id=c.req.param('id'),ts=now(),row=await c.env.DB.prepare("SELECT id,type,target_id FROM estate_jobs WHERE id=? AND organisation_id=? AND status IN ('queued','retry','running')").bind(id,org).first<JobTargetRow>();if(!row)return c.json({cancelled:false});await c.env.DB.batch([...(row.type==='brand_analysis'?[c.env.DB.prepare("UPDATE estate_brand_versions SET status='failed' WHERE id=? AND organisation_id=? AND status='analysing' AND analysis_job_id=? AND EXISTS(SELECT 1 FROM estate_jobs WHERE id=? AND organisation_id=? AND status IN ('queued','retry','running'))").bind(row.target_id,org,id,id,org)]:[]),...(row.type==='campaign_render'?[c.env.DB.prepare("UPDATE estate_campaigns SET status='failed' WHERE id=? AND organisation_id=? AND status='generating' AND EXISTS(SELECT 1 FROM estate_jobs WHERE id=? AND organisation_id=? AND target_id=estate_campaigns.id AND status IN ('queued','retry','running'))").bind(row.target_id,org,id,org)]:[]),c.env.DB.prepare("UPDATE estate_jobs SET status='cancelled',error='Cancelled by user.',finished_at=?,updated_at=? WHERE id=? AND organisation_id=? AND status IN ('queued','retry','running')").bind(ts,ts,id,org)]);const cancelled=await c.env.DB.prepare("SELECT id FROM estate_jobs WHERE id=? AND organisation_id=? AND status='cancelled' AND updated_at=?").bind(id,org,ts).first();if(cancelled)await Promise.allSettled([c.env.ESTATE_CONTAINERS.getByName(id).cancel()]);return c.json({cancelled:Boolean(cancelled)});});
estateAgents.post('/jobs/:id/retry',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),id=c.req.param('id');
  const existing=await c.env.DB.prepare('SELECT * FROM estate_jobs WHERE organisation_id=? AND retry_of=?').bind(org,id).first<JobRow>();
  if(existing)return c.json({job:{id:existing.id,status:existing.status,retryOf:id}},existing.status==='succeeded'?200:202);
  const prior=await c.env.DB.prepare("SELECT * FROM estate_jobs WHERE id=? AND organisation_id=? AND status='failed'").bind(id,org).first<JobRow>();
  if(!prior)throw new HTTPException(409,{message:'Only a failed job can be retried'});
  const newId=crypto.randomUUID(),ts=now();
  const retryTargets: Partial<Record<JobType,string>> = {
    brand_analysis: "EXISTS(SELECT 1 FROM estate_brand_versions target WHERE target.id=estate_jobs.target_id AND target.organisation_id=estate_jobs.organisation_id AND target.status='failed' AND target.analysis_job_id=estate_jobs.id)",
    campaign_render: `EXISTS(
      SELECT 1 FROM estate_campaigns target
      JOIN estate_properties property ON property.id=target.property_id AND property.organisation_id=target.organisation_id
      JOIN estate_brand_versions brand ON brand.id=target.brand_version_id AND brand.organisation_id=target.organisation_id
      WHERE target.id=estate_jobs.target_id AND target.organisation_id=estate_jobs.organisation_id AND target.status='failed'
        AND property.revision=target.property_revision AND property.facts_status='confirmed' AND property.status<>'archived'
        AND brand.status='active'
    )`,
    property_extraction: `EXISTS(
      SELECT 1 FROM estate_properties target WHERE target.id=estate_jobs.target_id AND target.organisation_id=estate_jobs.organisation_id
        AND target.revision=json_extract(estate_jobs.snapshot_json,'$.property.revision') AND target.status<>'archived'
    )`,
  };
  const targetGuard=retryTargets[prior.type]??'1=1';
  try{
    await c.env.DB.batch([
      c.env.DB.prepare(`INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at,retry_of)
        SELECT ?,organisation_id,?,type,target_id,'queued',snapshot_json,?,?,id FROM estate_jobs
        WHERE id=? AND organisation_id=? AND status='failed' AND ${targetGuard}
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
  if(!queued)throw new HTTPException(409,{message:'The inputs for this job changed. Start a new check or preview with the current details.'});
  if(queued.id===newId)await enqueue(c.env,newId);
  return c.json({job:{...queued,retryOf:id}},queued.status==='succeeded'?200:202);
});
estateAgents.patch('/campaigns/:id',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),input=z.object({revision:z.number().int().positive(),content:campaignContent.optional(),photoOrder:estatePhotoOrder.optional(),crops:estateCrops.optional(),assetIds:estateCampaignAssetIds,useActiveBrand:z.boolean().optional(),idempotencyKey:z.string().min(8).max(200).optional()}).strict().parse(await c.req.json()),sourceId=c.req.param('id');
  const fingerprint=await hash(JSON.stringify(['campaign.update',sourceId,input]));
  const matches=(job:JobRow)=>job.actor_user_id===p.userId&&json<{fingerprint?:string}>(job.snapshot_json,{}).fingerprint===fingerprint;
  if(input.idempotencyKey){const prior=await c.env.DB.prepare('SELECT * FROM estate_jobs WHERE organisation_id=? AND type=? AND idempotency_key=?').bind(org,'campaign_render',input.idempotencyKey).first<JobRow>();if(prior){const campaign=await c.env.DB.prepare('SELECT * FROM estate_campaigns WHERE id=? AND organisation_id=?').bind(prior.target_id,org).first<CampaignRow>();if(!matches(prior)||!campaign||campaign.property_id!==(await c.env.DB.prepare('SELECT property_id FROM estate_campaigns WHERE id=? AND organisation_id=?').bind(sourceId,org).first<{property_id:string}>())?.property_id)throw new HTTPException(409,{message:'This idempotency key belongs to another campaign'});return c.json({campaign:campaignView(campaign!),job:{id:prior.id,status:prior.status}},prior.status==='succeeded'?200:202);}}
  const source=await c.env.DB.prepare("SELECT c.*,p.revision AS current_property_revision,b.status AS brand_status FROM estate_campaigns c JOIN estate_properties p ON p.id=c.property_id JOIN estate_brand_versions b ON b.id=c.brand_version_id WHERE c.id=? AND c.organisation_id=?").bind(sourceId,org).first<CampaignJoinedRow>();if(!source)throw new HTTPException(404,{message:'Campaign not found'});if(source.revision!==input.revision||(!input.useActiveBrand&&source.brand_status!=='active'))throw new HTTPException(409,{message:'This campaign or its brand changed. Refresh and try again.'});
  const [property,brand]=await Promise.all([c.env.DB.prepare("SELECT * FROM estate_properties WHERE id=? AND organisation_id=? AND revision=? AND facts_status='confirmed'").bind(source.property_id,org,source.current_property_revision).first<PropertyRow>(),input.useActiveBrand?c.env.DB.prepare("SELECT * FROM estate_brand_versions WHERE organisation_id=? AND status='active'").bind(org).first<BrandVersionRow>():c.env.DB.prepare("SELECT * FROM estate_brand_versions WHERE id=? AND organisation_id=? AND status='active'").bind(source.brand_version_id,org).first<BrandVersionRow>()]);if(!property||!brand)throw new HTTPException(409,{message:'The current property facts or active brand changed. Refresh and try again.'});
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
  const raced=await idempotentWrite(()=>c.env.DB.batch([c.env.DB.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,content_json,photo_order_json,crops_json,asset_ids,created_by,created_at,updated_by,updated_at) VALUES(?,?,?,?,(SELECT COALESCE(MAX(version),0)+1 FROM estate_campaigns WHERE property_id=?),?,'generating',?,?,?,?,?,?,?,?)").bind(campaignId,org,source.property_id,brand.id,source.property_id,source.current_property_revision,JSON.stringify(content??{}),JSON.stringify(photoOrder),JSON.stringify(crops),JSON.stringify(selection.propertyAssetIds),p.userId,ts,p.userId,ts),c.env.DB.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,idempotency_key,snapshot_json,created_at,updated_at) VALUES(?,?,?,?,?,'queued',?,?,?,?)").bind(jobId,org,p.userId,'campaign_render',campaignId,input.idempotencyKey??null,JSON.stringify(snapshot),ts,ts)]),c.env,org,'campaign_render',input.idempotencyKey,async prior=>matches(prior)&&(await c.env.DB.prepare('SELECT property_id FROM estate_campaigns WHERE id=? AND organisation_id=?').bind(prior.target_id,org).first<{property_id:string}>())?.property_id===source.property_id);if(raced){const campaign=await c.env.DB.prepare('SELECT * FROM estate_campaigns WHERE id=? AND organisation_id=?').bind(raced.target_id,org).first<CampaignRow>();return c.json({campaign:campaignView(campaign!),job:{id:raced.id,status:raced.status}},raced.status==='succeeded'?200:202);}await enqueue(c.env,jobId);await history(c.env,p,'campaign.revision_created',campaignId,source.property_id,{sourceCampaignId:sourceId,brandVersionId:brand.id,useActiveBrand:Boolean(input.useActiveBrand)});const campaign=await c.env.DB.prepare('SELECT * FROM estate_campaigns WHERE id=?').bind(campaignId).first<CampaignRow>();return c.json({campaign:campaignView(campaign!),job:{id:jobId,status:'queued'}},202);
});
estateAgents.post('/campaigns/:id/approve',async c=>{
  const p=c.get('principal'),org=await enabled(c.env,p),{revision}=z.object({revision:z.number().int().positive()}).strict().parse(await c.req.json()),id=c.req.param('id'),ts=now();
  const current=await c.env.DB.prepare("SELECT c.*,p.revision AS current_property_revision,p.facts_status,b.status AS brand_status FROM estate_campaigns c JOIN estate_properties p ON p.id=c.property_id JOIN estate_brand_versions b ON b.id=c.brand_version_id WHERE c.id=? AND c.organisation_id=?").bind(id,org).first<CampaignJoinedRow>();
  if(!current)throw new HTTPException(404,{message:'Campaign not found'});
  if(current.status==='approved'&&current.revision===revision+1&&current.approved_by===p.userId)return c.json({campaign:campaignView(current)});
  if(current.revision!==revision||current.status!=='ready'||current.current_property_revision!==current.property_revision||current.facts_status!=='confirmed'||current.brand_status!=='active')throw new HTTPException(409,{message:'Regenerate or refresh this campaign before approval'});
  const issues=json<Array<{blocking?:boolean}>>(current.issues_json,[]);if(issues.some(i=>i.blocking))throw new HTTPException(409,{message:'Resolve the blocking campaign issues before approval'});
  const files=await c.env.DB.prepare('SELECT filename,kind,content_type AS contentType FROM estate_campaign_files WHERE campaign_id=? AND organisation_id=?').bind(id,org).all<{filename:string;kind:string;contentType:string}>();
  if(!exportManifestComplete(files.results,'campaign'))throw new HTTPException(409,{message:'The complete campaign pack must finish rendering before approval'});
  const approvalId=crypto.randomUUID();
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO estate_campaign_approvals(id,organisation_id,campaign_id,campaign_revision,property_revision,brand_version_id,approved_by,approved_at)
      SELECT ?,?,?,?,?,?,?,? FROM estate_campaigns c
      WHERE c.id=? AND c.organisation_id=? AND c.revision=? AND c.status='ready'
      AND NOT EXISTS(SELECT 1 FROM estate_campaigns newer WHERE newer.property_id=c.property_id AND newer.organisation_id=c.organisation_id AND newer.version>c.version)
      AND EXISTS(SELECT 1 FROM estate_properties property WHERE property.id=c.property_id AND property.organisation_id=? AND property.revision=c.property_revision AND property.facts_status='confirmed')
      AND EXISTS(SELECT 1 FROM estate_brand_versions brand WHERE brand.id=c.brand_version_id AND brand.organisation_id=? AND brand.status='active')`)
      .bind(approvalId,org,id,revision,current.property_revision,current.brand_version_id,p.userId,ts,id,org,revision,org,org),
    c.env.DB.prepare(`UPDATE estate_campaigns SET status='approved',revision=revision+1,approved_by=?,approved_at=?,updated_by=?,updated_at=?
      WHERE id=? AND organisation_id=? AND revision=? AND status='ready'
      AND EXISTS(SELECT 1 FROM estate_campaign_approvals approval WHERE approval.id=? AND approval.campaign_id=estate_campaigns.id)`)
      .bind(p.userId,ts,p.userId,ts,id,org,revision,approvalId),
    c.env.DB.prepare("UPDATE estate_properties SET status='approved',updated_by=?,updated_at=? WHERE id=? AND organisation_id=? AND revision=? AND EXISTS(SELECT 1 FROM estate_campaign_approvals WHERE id=?)").bind(p.userId,ts,current.property_id,org,current.property_revision,approvalId),
  ]);
  const [approved,approval]=await Promise.all([c.env.DB.prepare("SELECT * FROM estate_campaigns WHERE id=? AND organisation_id=? AND status='approved' AND revision=? AND approved_by=? AND approved_at=?").bind(id,org,revision+1,p.userId,ts).first<CampaignRow>(),c.env.DB.prepare('SELECT id FROM estate_campaign_approvals WHERE id=? AND campaign_id=?').bind(approvalId,id).first()]);
  if(!approved||!approval)throw new HTTPException(409,{message:'The campaign changed before approval. Refresh and try again.'});
  await history(c.env,p,'campaign.approved',id,current.property_id,{revision,brandVersionId:current.brand_version_id});return c.json({campaign:campaignView(approved)});
});
estateAgents.get('/campaigns/:id/preview/:fileId',async c=>{const p=c.get('principal'),org=await enabled(c.env,p);const row=await c.env.DB.prepare("SELECT f.* FROM estate_campaign_files f JOIN estate_campaigns c ON c.id=f.campaign_id WHERE f.id=? AND f.campaign_id=? AND f.organisation_id=? AND ((f.kind='preview' AND f.content_type IN ('image/png','image/jpeg','application/pdf')) OR (f.kind='social' AND f.content_type IN ('image/png','image/jpeg')))").bind(c.req.param('fileId'),c.req.param('id'),org).first<CampaignFileRow>();if(!row)throw new HTTPException(404,{message:'Campaign preview not found'});const object=await c.env.FILES.get(row.storage_key);if(!object)throw new HTTPException(503,{message:'Campaign preview could not be restored'});return new Response(object.body,{headers:{'content-type':row.content_type,'content-length':String(row.bytes),'content-disposition':`inline; filename*=UTF-8''${encodeURIComponent(row.filename)}`,'x-content-type-options':'nosniff','cache-control':'private, no-store'}});});
estateAgents.get('/campaigns/:id/download/:fileId',async c=>{const p=c.get('principal'),org=await enabled(c.env,p);const row=await c.env.DB.prepare("SELECT f.* FROM estate_campaign_files f JOIN estate_campaigns c ON c.id=f.campaign_id WHERE f.id=? AND f.campaign_id=? AND f.organisation_id=? AND c.status='approved' AND f.kind<>'preview'").bind(c.req.param('fileId'),c.req.param('id'),org).first<CampaignFileRow>();if(!row)throw new HTTPException(404,{message:'Approved campaign file not found'});const object=await c.env.FILES.get(row.storage_key);if(!object)throw new HTTPException(503,{message:'Campaign file could not be restored'});return new Response(object.body,{headers:{'content-type':row.content_type,'content-length':String(row.bytes),'content-disposition':`attachment; filename*=UTF-8''${encodeURIComponent(row.filename)}`,'x-content-type-options':'nosniff','cache-control':'private, no-store'}});});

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

export class EstateJob extends DurableObject<EstateEnv> {
  async enqueue(jobId:string):Promise<void>{const current=await this.ctx.storage.get<string>('jobId');if(current&&current!==jobId)throw new Error('Job identity mismatch');await this.ctx.storage.put('jobId',jobId);await this.ctx.storage.setAlarm(Date.now()+1);}
  async alarm(): Promise<void> {
    const id = await this.ctx.storage.get<string>('jobId');
    if (!id) return;
    const ts = now();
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
      return;
    }

    try {
      if (job.type === 'property_transcription') {
        await runEstateTranscription(this.env, job);
        return;
      }
      const snapshot = json<Record<string, unknown>>(job.snapshot_json, {});
      if(job.type==='campaign_render'&&(!snapshot.property||!snapshot.brand)){
        throw new Error('Permanent job failure: Campaign input snapshot is incomplete.');
      }
      const assets = await this.assets(job, snapshot);
      const total = assets.reduce((sum, asset) => sum + asset.bytes, 0);
      if (total > 20 * 1024 * 1024) throw new Error('Permanent job failure: Selected assets exceed the 20 MB processing limit; optimise or select fewer files.');
      const runtimeAssets = await Promise.all(assets.map(async asset => {
        const object = await this.env.FILES.get(asset.storage_key);
        if (!object) throw new Error(`Asset unavailable: ${asset.id}`);
        const bytes = new Uint8Array(await object.arrayBuffer());
        return { id: asset.id, filename: asset.filename, kind: asset.kind, contentType: asset.content_type, dataBase64: bytesToBase64(bytes) };
      }));
      const type = job.type.replaceAll('_', '-') as EstateRuntimeInput['type'];
      const output = await Promise.resolve(this.env.ESTATE_CONTAINERS.getByName(id).run(id, {
        type, organisationId: job.organisation_id, payload: snapshot, assets: runtimeAssets,
      })) as EstateRuntimeOutput;
      await this.complete(job, output);
    } catch (error) {
      await this.fail(job, error);
    } finally {
      // Cleanup can fail after publication. The committed result is still valid.
      try {
        await this.env.ESTATE_CONTAINERS.getByName(id).cancel();
      } catch (error) {
        console.warn(JSON.stringify({ event: 'estate_job_cleanup_failed', jobId: id, category: error instanceof Error ? error.name : 'Unknown' }));
      }
    }
  }
  private async assets(job:JobRow,snapshot:Record<string,unknown>):Promise<AssetRow[]>{
    const ids=z.array(z.string()).parse(snapshot.assetIds);if(!ids.length)return[];
    const rows=await assetRowsByIds<AssetRow>(this.env,job.organisation_id,ids,'*','deleted_at IS NULL AND delete_requested_at IS NULL');
    if(rows.length!==new Set(ids).size)throw new Error('Permanent job failure: One or more snapshotted assets are unavailable.');if(['property_extraction','property_assistant'].includes(job.type)&&rows.some(a=>a.kind==='photo'))throw new Error('Permanent job failure: Photographs cannot be used for factual property assistance.');const byId=new Map(rows.map(asset=>[asset.id,asset]));return ids.map(id=>{const asset=byId.get(id)!;return{...asset,content_type:runtimeContentType(asset)};});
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
        const currentSources=`NOT EXISTS(
          SELECT 1 FROM json_each(?,'$.assetIds') selected
          JOIN estate_transcripts older ON older.document_asset_id=selected.value
          JOIN estate_assets source ON source.id=older.source_asset_id
          WHERE older.organisation_id=estate_properties.organisation_id AND older.property_id=estate_properties.id
          AND (source.deleted_at IS NOT NULL OR source.delete_requested_at IS NOT NULL OR EXISTS(
            SELECT 1 FROM estate_transcripts newer WHERE newer.source_asset_id=older.source_asset_id AND newer.revision>older.revision
          ))
        )`;
        const hasFactConflict=result.conflicts.some(conflict=>conflict.field!=='source_evidence');
        await this.env.DB.batch([this.env.DB.prepare(`UPDATE estate_properties SET fact_suggestions_json=?,fact_suggestions_job_id=?,facts_status=CASE WHEN ? THEN 'conflicted' ELSE facts_status END,revision=revision+1,updated_at=? WHERE id=? AND organisation_id=? AND revision=? AND ${guard} AND ${currentSources}`).bind(JSON.stringify(suggestions),job.id,hasFactConflict?1:0,ts,job.target_id,job.organisation_id,revision,job.id,job.snapshot_json),this.env.DB.prepare(`UPDATE estate_jobs SET status='succeeded',result_json=?,error=NULL,finished_at=?,updated_at=? WHERE id=? AND status='running' AND ${guard} AND EXISTS(SELECT 1 FROM estate_properties WHERE id=? AND organisation_id=? AND revision=? AND fact_suggestions_job_id=?)`).bind(JSON.stringify({...result,suggestions}),ts,ts,job.id,job.id,job.target_id,job.organisation_id,revision+1,job.id)]);
      }else if(job.type==='property_assistant'){
        const result=assistantResult.parse(output.result),snapshot=json<ExtractionSnapshot>(job.snapshot_json,{}),revision=Number(snapshot.property?.revision);
        await this.env.DB.batch([
          this.env.DB.prepare(`INSERT INTO estate_property_messages SELECT ?,?,?,?,?,?,?,? WHERE ${guard} AND EXISTS(SELECT 1 FROM estate_properties WHERE id=? AND organisation_id=? AND revision=?)`).bind(crypto.randomUUID(),job.organisation_id,job.target_id,job.actor_user_id,'assistant',result.answer,job.id,ts,job.id,job.target_id,job.organisation_id,revision),
          this.env.DB.prepare(`UPDATE estate_jobs SET status='succeeded',result_json=?,error=NULL,finished_at=?,updated_at=? WHERE id=? AND status='running' AND ${guard} AND EXISTS(SELECT 1 FROM estate_property_messages WHERE job_id=? AND role='assistant')`).bind(JSON.stringify(output.result),ts,ts,job.id,job.id,job.id),
        ]);
      }else{
        const result=campaignResult.parse(output.result),campaign=await this.env.DB.prepare('SELECT property_id,property_revision,revision FROM estate_campaigns WHERE id=? AND organisation_id=?').bind(job.target_id,job.organisation_id).first<{property_id:string;property_revision:number;revision:number}>();if(!campaign)throw new Error('Permanent job failure: Campaign was removed.');staged=await this.stageFiles(job,output.files??[],'campaign',result.content);
        const complete=exportManifestComplete(staged,'campaign'),issues=[...result.issues];if(!complete&&!issues.some(issue=>issue.code==='incomplete_exports'))issues.push({code:'incomplete_exports',message:'The complete campaign pack could not be rendered. Edit the affected copy or layout and generate it again.',blocking:true});const ready=complete&&!issues.some(issue=>issue.blocking),status=ready?'ready':'draft',propertyStatus=ready?'campaign_ready':'facts_confirmed',savedOutput={...output,result:{...result,issues}};
        const currentCampaign="EXISTS(SELECT 1 FROM estate_campaigns target JOIN estate_properties property ON property.id=target.property_id AND property.organisation_id=target.organisation_id JOIN estate_brand_versions brand ON brand.id=target.brand_version_id AND brand.organisation_id=target.organisation_id WHERE target.id=? AND target.organisation_id=? AND target.status='generating' AND target.revision=? AND property.revision=target.property_revision AND property.facts_status='confirmed' AND brand.status='active')";
        await this.env.DB.batch([
          ...staged.map(file=>this.env.DB.prepare(`INSERT INTO estate_campaign_files SELECT ?,?,?,?,?,?,?,?,?,? WHERE ${guard} AND ${currentCampaign}`).bind(file.id,job.organisation_id,job.target_id,file.kind,file.filename,file.contentType,file.key,file.bytes,file.digest,ts,job.id,job.target_id,job.organisation_id,campaign.revision)),
          this.env.DB.prepare(`UPDATE estate_campaigns SET status=?,content_json=?,issues_json=?,revision=revision+1,updated_at=? WHERE id=? AND organisation_id=? AND status='generating' AND revision=? AND ${guard} AND ${currentCampaign}`).bind(status,JSON.stringify(result.content),JSON.stringify(issues),ts,job.target_id,job.organisation_id,campaign.revision,job.id,job.target_id,job.organisation_id,campaign.revision),
          this.env.DB.prepare(`UPDATE estate_properties SET status=?,updated_at=? WHERE id=? AND organisation_id=? AND revision=? AND ${guard} AND EXISTS(SELECT 1 FROM estate_campaigns target JOIN estate_brand_versions brand ON brand.id=target.brand_version_id AND brand.organisation_id=target.organisation_id WHERE target.id=? AND target.organisation_id=? AND target.status=? AND target.revision=? AND brand.status='active')`).bind(propertyStatus,ts,campaign.property_id,job.organisation_id,campaign.property_revision,job.id,job.target_id,job.organisation_id,status,campaign.revision+1),
          this.env.DB.prepare(`UPDATE estate_jobs SET status='succeeded',result_json=?,error=NULL,finished_at=?,updated_at=? WHERE id=? AND status='running' AND ${guard} AND EXISTS(SELECT 1 FROM estate_campaigns target JOIN estate_properties property ON property.id=target.property_id AND property.organisation_id=target.organisation_id JOIN estate_brand_versions brand ON brand.id=target.brand_version_id AND brand.organisation_id=target.organisation_id WHERE target.id=? AND target.organisation_id=? AND target.status=? AND target.revision=? AND property.revision=target.property_revision AND property.facts_status='confirmed' AND brand.status='active')`).bind(JSON.stringify(savedOutput.result),ts,ts,job.id,job.id,job.target_id,job.organisation_id,status,campaign.revision+1),
        ]);
      }
      const saved=await this.env.DB.prepare("SELECT id FROM estate_jobs WHERE id=? AND status='succeeded'").bind(job.id).first();if(!saved)throw new Error('Permanent job failure: Job target or access changed before results were published.');
    }catch(error){const saved=await this.env.DB.prepare("SELECT id FROM estate_jobs WHERE id=? AND status='succeeded'").bind(job.id).first();if(!saved)await this.cleanup(staged,job.organisation_id);throw error;}
  }
  private successStatement(job:JobRow,output:EstateRuntimeOutput,ts:number,guard:string){return this.env.DB.prepare(`UPDATE estate_jobs SET status='succeeded',result_json=?,error=NULL,finished_at=?,updated_at=? WHERE id=? AND status='running' AND ${guard}`).bind(JSON.stringify(output.result),ts,ts,job.id,job.id);}
  private async stageFiles(job:JobRow,files:NonNullable<EstateRuntimeOutput['files']>,segment:'brand'|'campaign',expectedContent?:unknown){
    let decoded:Array<{file:{filename:string;kind:string;contentType:string;dataBase64:string};bytes:Uint8Array}>;
    try{decoded=files.map(file=>{const filename=safeFilename(file.filename);if(filename!==file.filename)throw new Error('unsafe filename');return{file:{...file,filename},bytes:base64ToBytes(file.dataBase64)};});}catch{throw new Error('Permanent job failure: Generated output manifest is invalid.');}
    if(decoded.reduce((sum,item)=>sum+item.bytes.length,0)>20*1024*1024)throw new Error('Permanent job failure: Generated files exceed the 20 MB processing limit.');
    const names=new Set(decoded.map(item=>item.file.filename));
    const contentFiles=decoded.map(({file,bytes})=>({...file,bytes}));
    if(names.size!==decoded.length
      ||decoded.some(({file,bytes})=>!validGeneratedExport(file,bytes,segment))
      ||segment==='campaign'&&!campaignExportsMatchContent(contentFiles,expectedContent)
      ||segment==='brand'&&!brandExportsMatchSpecification(contentFiles,expectedContent))throw new Error('Permanent job failure: Generated output manifest is invalid.');
    const staged:Array<{id:string;key:string;filename:string;kind:string;contentType:string;bytes:number;digest:string}>=[];try{for(const {file,bytes} of decoded){if(bytes.length>Number(this.env.MAX_FILE_BYTES))throw new Error('Permanent job failure: Generated file is too large.');const fileDigest=await digest(bytes),id=crypto.randomUUID(),key=`estate/${job.organisation_id}/${segment}/${job.target_id}/${job.id}/${id}-${fileDigest}-${encodeURIComponent(file.filename)}`;await this.env.FILES.put(key,bytes,{httpMetadata:{contentType:file.contentType}});staged.push({id,key,filename:file.filename,kind:file.kind,contentType:file.contentType,bytes:bytes.length,digest:fileDigest});}return staged;}catch(error){await this.cleanup(staged,job.organisation_id);throw error;}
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
  }
}

function bytesToBase64(bytes:Uint8Array):string{let out='';for(let i=0;i<bytes.length;i+=32768)out+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(out);}
function base64ToBytes(value:string):Uint8Array{if(!/^[A-Za-z0-9+/]*={0,2}$/.test(value))throw new Error('Invalid generated file encoding');const raw=atob(value),out=new Uint8Array(raw.length);for(let i=0;i<raw.length;i++)out[i]=raw.charCodeAt(i);return out;}

/** Re-arm durable jobs after deploys or interrupted alarms. */
export async function processEstateJobs(env:Env):Promise<void>{
  const ts=now(),cutoff=ts-Math.max(120,Number(env.MAX_RUN_SECONDS||900)+60);
  const pendingAssets=await env.DB.prepare('SELECT id,organisation_id,storage_key,delete_requested_at FROM estate_assets WHERE delete_requested_at IS NOT NULL AND deleted_at IS NULL ORDER BY delete_requested_at LIMIT 100').all<{id:string;organisation_id:string;storage_key:string;delete_requested_at:number}>();
  await Promise.all(pendingAssets.results.map(async asset=>{try{await env.FILES.delete(asset.storage_key);await env.DB.prepare('UPDATE estate_assets SET deleted_at=? WHERE id=? AND organisation_id=? AND delete_requested_at=? AND deleted_at IS NULL').bind(ts,asset.id,asset.organisation_id,asset.delete_requested_at).run();}catch{/* Retry on the next scheduled reconciliation. */}}));
  const orphaned=await env.DB.prepare('SELECT storage_key FROM estate_storage_deletions ORDER BY created_at LIMIT 100').all<{storage_key:string}>();
  await Promise.all(orphaned.results.map(async file=>{try{await env.FILES.delete(file.storage_key);await env.DB.prepare('DELETE FROM estate_storage_deletions WHERE storage_key=?').bind(file.storage_key).run();}catch{/* Retry on the next scheduled reconciliation. */}}));
  await env.DB.batch([
    env.DB.prepare("UPDATE estate_jobs SET status='retry',error='The worker was interrupted and will resume.',updated_at=? WHERE status='running' AND updated_at<? AND attempts<3").bind(ts,cutoff),
    env.DB.prepare("UPDATE estate_campaigns SET status='failed' WHERE status='generating' AND EXISTS(SELECT 1 FROM estate_jobs job WHERE job.target_id=estate_campaigns.id AND job.organisation_id=estate_campaigns.organisation_id AND job.type='campaign_render' AND job.status='running' AND job.updated_at<? AND job.attempts>=3)").bind(cutoff),
    env.DB.prepare("UPDATE estate_brand_versions SET status='failed' WHERE status='analysing' AND EXISTS(SELECT 1 FROM estate_jobs job WHERE job.id=estate_brand_versions.analysis_job_id AND job.target_id=estate_brand_versions.id AND job.organisation_id=estate_brand_versions.organisation_id AND job.type='brand_analysis' AND job.status='running' AND job.updated_at<? AND job.attempts>=3)").bind(cutoff),
    env.DB.prepare("UPDATE estate_jobs SET status='failed',error='The job could not be recovered.',finished_at=?,updated_at=? WHERE status='running' AND updated_at<? AND attempts>=3").bind(ts,ts,cutoff),
  ]);
  const jobs=await env.DB.prepare("SELECT id FROM estate_jobs WHERE status IN ('queued','retry') ORDER BY created_at LIMIT 50").all<{id:string}>();
  await Promise.all(jobs.results.map(job=>env.ESTATE_JOBS.getByName(job.id).enqueue(job.id)));
}
