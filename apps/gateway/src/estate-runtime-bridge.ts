import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { estatePropertyCategory, valuationEircodeLookupPath, valuationPriceRegisterPath, valuationPriceRegisterSearchPath } from '@dsh-office/estate-agents/contracts';
import { estateAgentRequestForPrincipal, estateCampaignInputBudget, estatePropertyListType } from './estate-agents.js';
import { crmPropertyGet, crmPropertyList, type CrmPropertyRow } from './crm-property-store.js';
import type { PropertyWorkBinding } from './property-work-scope.js';
import { checkPropertyPriceRegister, lookupEircode, searchPropertyPriceRegister } from './property-price-register.js';
import { boundedJson, canonicalJsonString, gatewayIdentifier, now, sha256Hex, jsonNoStore } from './security.js';
import type { Env, Principal, WorkspaceRecord } from './types.js';

const propertyIdentifier = gatewayIdentifier(128);
const internalIdentifier=z.string().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/u);
const listQuery=z.object({
  q:z.string().trim().max(200).optional(),type:estatePropertyListType.optional(),category:estatePropertyCategory.optional(),
  status:z.enum(['draft','facts_confirmed','campaign_ready','approved','archived']).optional(),
  after:z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u).optional(),
  limit:z.coerce.number().int().min(1).max(200).optional(),
}).strict();
const valuationSearchQuery=z.object({q:z.string().trim().min(3).max(200)}).strict();

interface EstateDto {
  [key:string]:unknown;
  error?:string;
  enabled?:boolean;
  role?:unknown;
  activeBrandId?:string|null;
  id?:string;
  type?:string;
  targetId?:string;
  status?:string;
  attempts?:number;
  properties?:EstateDto[];
  property?:EstateDto;
  assets?:EstateDto[];
  campaigns?:EstateDto[];
  campaign?:EstateDto;
  files?:EstateDto[];
  job?:EstateDto;
}
const actionUrl=(env:Env)=>`${env.APP_ORIGIN.replace(/\/$/u,'')}${env.WORKSPACE_ROUTING==='shared'?'/account':'/'}#properties`;
const principal=(workspace:WorkspaceRecord):Principal=>({userId:workspace.user_id,organisationId:workspace.organisation_id,email:'',name:'',sessionHash:''});
const jsonResponse = jsonNoStore;
interface EstateRuntimeConversation {sessionId:string;binding:PropertyWorkBinding|null}
function decodedPathIdentifier(value:string):string{
  try{return propertyIdentifier.parse(decodeURIComponent(value));}
  catch(error){if(error instanceof z.ZodError)throw error;throw new HTTPException(400,{message:'Property id is invalid.'});}
}
function decodedInternalIdentifier(value:string):string{
  try{return internalIdentifier.parse(decodeURIComponent(value));}
  catch(error){if(error instanceof z.ZodError)throw error;throw new HTTPException(400,{message:'Resource id is invalid.'});}
}

async function routed(env:Env,workspace:WorkspaceRecord,path:string):Promise<{response:Response;body:EstateDto}>{
  const response=await estateAgentRequestForPrincipal(new Request(`https://estate.internal${path}`),env,principal(workspace));
  let body:EstateDto;
  try{
    // The internal route is the single untyped JSON boundary; consumers below use this narrow DTO.
    body=(await response.json()) as unknown as EstateDto;
  }catch{
    body={};
  }
  return{response,body};
}

function errorResult(env:Env,response:Response,body:EstateDto):Response{
  const message=typeof body.error==='string'?body.error:'The Estate Agents operation could not be completed.';
  const code=message.includes('not enabled')?'estate_not_enabled':message.includes('Confirm the current property facts')?'property_facts_required':message.includes('activate the brand')?'active_brand_required':response.status===404?'not_found':'estate_request_failed';
  return jsonResponse({error:message,code,actionUrl:actionUrl(env)},response.status===404&&code==='estate_not_enabled'?409:response.status);
}

async function status(env:Env,workspace:WorkspaceRecord):Promise<{response:Response;body:EstateDto}>{
  return routed(env,workspace,'/status');
}

async function requireEnabled(env:Env,workspace:WorkspaceRecord):Promise<{body:EstateDto}|{blocked:Response}>{
  const current=await status(env,workspace);
  if(!current.response.ok)return{blocked:errorResult(env,current.response,current.body)};
  if(!current.body.enabled)return{blocked:jsonResponse({error:'Estate Agents is not enabled for this agency. Enable it in Properties before creating a brochure.',code:'estate_not_enabled',actionUrl:actionUrl(env)},409)};
  return{body:current.body};
}

const publicProperty=(property:EstateDto,includeFacts=false)=>({
  id:property.id,address:property.address,category:property.category,marketingType:property.marketingType,isAuction:property.isAuction,price:property.price,priceQualifier:property.priceQualifier,
  bedrooms:property.bedrooms,bathrooms:property.bathrooms,status:property.status,factsStatus:property.factsStatus,revision:property.revision,updatedAt:property.updatedAt,
  ...(includeFacts?{facts:property.facts}:{}),
});

function valuationProperty(property:CrmPropertyRow,includeFacts=false){
  let facts:Record<string,unknown>={};
  if(includeFacts){try{const parsed=JSON.parse(property.facts_json) as unknown;if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed))facts=parsed as Record<string,unknown>;}catch{/* CRM facts remain unavailable rather than being guessed. */}}
  return{
    id:property.id,address:property.address,category:property.category,marketingType:property.marketing_type,isAuction:property.is_auction===1,
    price:property.price,priceQualifier:property.price_qualifier,bedrooms:property.bedrooms,bathrooms:property.bathrooms,
    status:property.status,factsStatus:property.facts_status,revision:property.revision,sourceRevision:property.revision,updatedAt:property.updated_at,
    ...(includeFacts?{facts}:{}),
  };
}

function publicFile(env:Env,campaignStatus:unknown,file:EstateDto){
  const absolute=(value:unknown)=>typeof value==='string'&&value.startsWith('/api/estate-agents/')?`${env.APP_ORIGIN.replace(/\/$/u,'')}${value}`:undefined;
  const previewUrl=absolute(file.previewUrl),downloadUrl=campaignStatus==='approved'?absolute(file.downloadUrl):undefined;
  return{id:file.id,kind:file.kind,filename:file.filename,contentType:file.contentType,bytes:file.bytes,...(previewUrl?{previewUrl}:{}),...(downloadUrl?{downloadUrl}:{})};
}

const campaignSummary=(campaign:EstateDto)=>({id:campaign.id,version:campaign.version,revision:campaign.revision,status:campaign.status,propertyRevision:campaign.propertyRevision,brandVersionId:campaign.brandVersionId,createdAt:campaign.createdAt,updatedAt:campaign.updatedAt,approvedAt:campaign.approvedAt});

function selectedCampaign(env:Env,campaign:EstateDto){return{
  ...campaignSummary(campaign),content:campaign.content,issues:campaign.issues,
  files:campaign.files?.map(file=>publicFile(env,campaign.status,file))??[],
  actionUrl:actionUrl(env),approvalRequired:campaign.status!=='approved',
};}

async function propertyDetail(env:Env,workspace:WorkspaceRecord,propertyId:string):Promise<{response:Response;body:EstateDto}>{
  return routed(env,workspace,`/properties/${encodeURIComponent(propertyIdentifier.parse(propertyId))}`);
}

async function readiness(env:Env,workspace:WorkspaceRecord,propertyId:string,statusBody?:EstateDto):Promise<Response>{
  let current=statusBody;
  if(!current){const enabled=await requireEnabled(env,workspace);if('blocked'in enabled)return enabled.blocked;current=enabled.body;}
  const detail=await propertyDetail(env,workspace,propertyId);
  if(!detail.response.ok)return errorResult(env,detail.response,detail.body);
  const property=detail.body.property??{},blockers:string[]=[];
  if(!current.activeBrandId)blockers.push('An agency owner or administrator must activate an approved brand specification.');
  if(property.factsStatus!=='confirmed')blockers.push('Confirm the current property facts and resolve any contradictions.');
  let inputBudget;
  if(current.activeBrandId){
    try{inputBudget=await estateCampaignInputBudget(env,workspace.organisation_id,propertyId,current.activeBrandId);}
    catch(error){
      if(!(error instanceof HTTPException))throw error;
      blockers.push(error.message);
    }
  }
  return jsonResponse({
    property:publicProperty(property,true),
    readiness:{ready:blockers.length===0,activeBrandId:current.activeBrandId??null,factsConfirmed:property.factsStatus==='confirmed',blockers,inputBudget,actionUrl:actionUrl(env)},
    assets:detail.body.assets?.map(asset=>({id:asset.id,kind:asset.kind,filename:asset.filename,contentType:asset.contentType,bytes:asset.bytes}))??[],
    campaigns:detail.body.campaigns?.map(campaignSummary)??[],
  });
}

async function campaign(env:Env,workspace:WorkspaceRecord,campaignId:string):Promise<Response>{
  const id=internalIdentifier.parse(campaignId),enabled=await requireEnabled(env,workspace);if('blocked'in enabled)return enabled.blocked;
  const detail=await routed(env,workspace,`/campaigns/${encodeURIComponent(id)}`);if(!detail.response.ok)return errorResult(env,detail.response,detail.body);
  if(!detail.body.campaign)return jsonResponse({error:'Campaign not found',code:'not_found',actionUrl:actionUrl(env)},404);
  return jsonResponse({campaign:selectedCampaign(env,detail.body.campaign)});
}

const registerLookups = new Map<string, (input: unknown, files: R2Bucket, signal: AbortSignal, db: D1Database) => Promise<unknown>>([
  [valuationPriceRegisterPath, checkPropertyPriceRegister],
  [valuationPriceRegisterSearchPath, searchPropertyPriceRegister],
  [valuationEircodeLookupPath, lookupEircode],
]);

export function isValuationRegisterPath(path: string): boolean {
  return registerLookups.has(path);
}

async function handleEstateRuntimeRequestUnsafe(request:Request,env:Env,workspace:WorkspaceRecord,conversation?:EstateRuntimeConversation):Promise<Response>{
  const url=new URL(request.url),path=url.pathname,deepLink=actionUrl(env);
  const lookup=registerLookups.get(path);
  if(lookup&&request.method==='POST'){
    if(!conversation||request.headers.get('x-office-session-id')!==conversation.sessionId)return jsonResponse({error:'Register tools require the active private conversation.',code:'active_conversation_required'},403);
    const query=await boundedJson(request, 8 * 1024);
    return jsonResponse(await lookup(query, env.FILES, request.signal, env.DB));
  }
  // Learning is an explicit, bounded exception to the read-only brochure bridge.
  // The routed handler derives agency membership and roles from this workspace,
  // never from the model's request body. No generic mutation forwarding is added.
  const learningPath='/estate-agents/valuations/learning';
  if((path===learningPath||path===`${learningPath}/`)&&request.method==='GET'){
    return estateAgentRequestForPrincipal(new Request('https://estate.internal/valuations/learning'),env,principal(workspace));
  }
  if(['/feedback','/outcome','/control'].some(suffix=>path===`${learningPath}${suffix}`)&&request.method==='POST'){
    return estateAgentRequestForPrincipal(new Request(`https://estate.internal${path.slice('/estate-agents'.length)}`,{
      method:'POST',headers:{'content-type':'application/json'},body:request.body,duplex:'half',
    } as RequestInit),env,principal(workspace));
  }
  // Final-valuation confirmation: the valuer confirms in chat (tool-side
  // question card); this endpoint binds that confirmation to the exact
  // professional-review payload digest and stores a receipt in the private
  // workspace. The estate broker re-verifies it before rendering a final report.
  if (path==='/estate-agents/valuations/confirm'&&request.method==='POST'){
    if(!conversation||request.headers.get('x-office-session-id')!==conversation.sessionId)return jsonResponse({error:'Valuation confirmation requires the active private conversation.',code:'active_conversation_required'},403);
    const confirmInput=z.object({
      reviewPayload:z.record(z.string(),z.unknown()),
      summary:z.string().trim().min(1).max(1000).optional(),
    }).strict().parse(await boundedJson(request, 64 * 1024));
    const payloadDigest=await sha256Hex(new TextEncoder().encode(canonicalJsonString(confirmInput.reviewPayload)));
    const receiptId=crypto.randomUUID();
    const createdAt=now();
    const stub=env.WORKSPACES.getByName(workspace.id);
    await stub.initialise(workspace.id);
    await stub.recordValuationConfirmation({
      receiptId, conversationId: conversation.sessionId, userId: workspace.user_id,
      payloadDigest, summary: confirmInput.summary ?? '', createdAt, expiresAt: createdAt + 90 * 86400,
    });
    return jsonResponse({receiptId, conversationId: conversation.sessionId,
      confirmedAt: new Date(createdAt * 1000).toISOString().slice(0, 10), payloadDigest});
  }
  const valuationPropertiesPath='/estate-agents/valuations/properties';
  if(path===valuationPropertiesPath&&request.method==='GET'){
    if(!conversation||request.headers.get('x-office-session-id')!==conversation.sessionId)return jsonResponse({error:'Valuation property search requires the active private conversation.',code:'active_conversation_required'},403);
    if(conversation.binding)return jsonResponse({error:'This conversation is already bound to a property. Use its trusted CRM context.',code:'property_context_bound'},403);
    const query=valuationSearchQuery.parse(Object.fromEntries(url.searchParams));
    const actor={organisationId:workspace.organisation_id,userId:workspace.user_id};
    const exactId=propertyIdentifier.safeParse(query.q);
    const [page,exact]=await Promise.allSettled([
      crmPropertyList(env,actor,{query:query.q,limit:8}),
      exactId.success?crmPropertyGet(env,actor,exactId.data):Promise.resolve(undefined),
    ]);
    if(page.status==='rejected')throw page.reason instanceof Error?page.reason:new Error('CRM property search failed.');
    if(exact.status==='rejected'&&(!(exact.reason instanceof HTTPException)||exact.reason.status!==404)){
      throw exact.reason instanceof Error?exact.reason:new Error('CRM property read failed.');
    }
    const candidates=page.value.properties;
    if(exact.status==='fulfilled'&&exact.value&&!candidates.some(property=>property.id===exact.value!.id))candidates.unshift(exact.value);
    return jsonResponse({candidates:candidates.slice(0,8).map(property=>valuationProperty(property)),truncated:Boolean(page.value.next)||candidates.length>8,selectionRequired:true,offFileSupported:true});
  }
  const valuationPropertyMatch=/^\/estate-agents\/valuations\/properties\/([^/]+)$/.exec(path);
  if(valuationPropertyMatch&&request.method==='GET'){
    if(!conversation||request.headers.get('x-office-session-id')!==conversation.sessionId)return jsonResponse({error:'Valuation property reads require the active private conversation.',code:'active_conversation_required'},403);
    const propertyId=decodedPathIdentifier(valuationPropertyMatch[1]!);
    if(conversation.binding&&conversation.binding.propertyId!==propertyId)return jsonResponse({error:'This valuation property does not match the conversation’s immutable property context.',code:'property_context_mismatch'},403);
    const property=await crmPropertyGet(env,{organisationId:workspace.organisation_id,userId:workspace.user_id},propertyId,{includeArchiveState:true});
    return jsonResponse({property:valuationProperty(property,true),source:'crm',selectionPolicy:'explicit_user_choice'});
  }
  if(path==='/estate-agents/status'&&request.method==='GET'){
    const current=await status(env,workspace);if(!current.response.ok)return errorResult(env,current.response,current.body);
    return jsonResponse({enabled:Boolean(current.body.enabled),role:current.body.role,activeBrandId:current.body.activeBrandId??null,ready:Boolean(current.body.enabled&&current.body.activeBrandId),actionUrl:deepLink});
  }
  if(path==='/estate-agents/properties'&&request.method==='GET'){
    const enabled=await requireEnabled(env,workspace);if('blocked'in enabled)return enabled.blocked;
    const query=listQuery.parse(Object.fromEntries([...url.searchParams].filter(([key])=>['q','type','category','status','after','limit'].includes(key))));
    const params=new URLSearchParams();for(const[key,value]of Object.entries(query))if(value)params.set(key,String(value));
    const result=await routed(env,workspace,`/properties${params.size?`?${params}`:''}`);if(!result.response.ok)return errorResult(env,result.response,result.body);
    return jsonResponse({properties:(result.body.properties??[]).map(item=>publicProperty(item)),next:result.body.next??null,actionUrl:deepLink});
  }
  const propertyMatch=/^\/estate-agents\/properties\/([^/]+)(?:\/(readiness|campaigns))?$/.exec(path);
  if(propertyMatch&&request.method==='GET'&&propertyMatch[2]!=='campaigns'){
    const enabled=await requireEnabled(env,workspace);if('blocked'in enabled)return enabled.blocked;
    return readiness(env,workspace,decodedPathIdentifier(propertyMatch[1]!),enabled.body);
  }
  if(propertyMatch&&propertyMatch[2]==='campaigns'&&request.method==='POST'){
    return jsonResponse({error:'Open the property in Properties to create its brochure.',code:'property_page_required',actionUrl:deepLink},403);
  }
  const campaignMatch=/^\/estate-agents\/campaigns\/([^/]+)$/.exec(path);
  if(campaignMatch&&request.method==='GET')return campaign(env,workspace,decodedInternalIdentifier(campaignMatch[1]!));
  const jobMatch=/^\/estate-agents\/jobs\/([^/]+)$/.exec(path);
  if(jobMatch&&request.method==='GET'){
    const enabled=await requireEnabled(env,workspace);if('blocked'in enabled)return enabled.blocked;
    const id=decodedInternalIdentifier(jobMatch[1]!),result=await routed(env,workspace,`/jobs/${encodeURIComponent(id)}`);if(!result.response.ok)return errorResult(env,result.response,result.body);
    const job=result.body.job;if(!job||job.type!=='campaign_render'||typeof job.targetId!=='string')return jsonResponse({error:'Campaign job not found',code:'not_found',actionUrl:deepLink},404);
    const base={id:job.id,status:job.status,attempts:job.attempts,error:job.error??null,campaignId:job.targetId};
    if(job.status!=='succeeded')return jsonResponse({job:base,actionUrl:deepLink});
    const campaignResponse=await campaign(env,workspace,job.targetId),campaignBody=(await campaignResponse.json()) as unknown as EstateDto;
    if(!campaignResponse.ok)return jsonResponse({job:base,...campaignBody},campaignResponse.status);
    return jsonResponse({job:base,campaign:campaignBody.campaign,actionUrl:deepLink});
  }
  return jsonResponse({error:'This Estate Agents operation is not available from a private workspace.',code:'operation_not_permitted',actionUrl:deepLink},403);
}

/** Minimal, authenticated Estate Agents surface available only through office.internal. */
export async function handleEstateRuntimeRequest(request:Request,env:Env,workspace:WorkspaceRecord,conversation?:EstateRuntimeConversation):Promise<Response>{
  try{return await handleEstateRuntimeRequestUnsafe(request,env,workspace,conversation);}
  catch(error){
    if(error instanceof HTTPException)return jsonResponse({error:error.message,code:'invalid_request',actionUrl:actionUrl(env)},error.status);
    if(error instanceof z.ZodError||error instanceof SyntaxError)return jsonResponse({error:'Invalid Estate Agents request.',code:'invalid_request',actionUrl:actionUrl(env)},400);
    console.error(JSON.stringify({event:'estate_runtime_bridge_failed',category:error instanceof Error?error.name:'Unknown'}));
    return jsonResponse({error:'The Estate Agents operation could not be completed.',code:'estate_request_failed',actionUrl:actionUrl(env)},500);
  }
}
