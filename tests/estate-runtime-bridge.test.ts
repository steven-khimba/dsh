import { describe,expect,it,vi } from 'vitest';
import { handleEstateRuntimeRequest } from '../apps/gateway/src/estate-runtime-bridge.js';
import { canonicalJsonString, now, sha256Hex } from '../apps/gateway/src/security.js';
import type { WorkspaceRecord } from '../apps/gateway/src/types.js';
import type { PropertyWorkBinding } from '../apps/gateway/src/property-work-scope.js';
import {
  priceRegisterShardKey, propertyPriceRegisterCsvHeader, propertyPriceRegisterManifestKey, propertyPriceRegisterSourceUrl,
} from '../apps/gateway/src/property-price-register-snapshot.js';
import { environment as baseEnvironment } from './helpers.js';

const workspace:WorkspaceRecord={id:'a'.repeat(32),organisation_id:'org-a',user_id:'alice',deleted_at:null};
const sessionId='valuation-session';
const call=(env:any,path:string,method='GET',body?:unknown,binding:PropertyWorkBinding|null=null)=>handleEstateRuntimeRequest(new Request(`http://office.internal${path}`,{method,headers:{'content-type':'application/json','x-office-session-id':sessionId},body:body===undefined?undefined:JSON.stringify(body)}),env,workspace,{sessionId,binding});
const enable=(db:any)=>db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,1,?,?)').run('org-a',now(),'alice');
const brand=(db:any)=>db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(now());

type PropertyRow={id:string;organisation_id:string;category:string|null;marketing_type:'sale'|'letting';is_auction:number;address:string;price:number|null;price_qualifier:string|null;bedrooms:number|null;bathrooms:number|null;status:string;facts_json:string;fact_suggestions_json:string;fact_suggestions_job_id:string|null;facts_status:string;revision:number;created_at:number;updated_at:number};
const stores=new WeakMap<object,Map<string,PropertyRow>>();
function property(env:object,id='p1',factsStatus='unconfirmed',changes:Partial<PropertyRow>={}){
  const row:PropertyRow={id,organisation_id:'org-a',category:null,marketing_type:'sale',is_auction:0,address:'1 Main Street',price:null,price_qualifier:null,bedrooms:null,bathrooms:null,status:factsStatus==='confirmed'?'facts_confirmed':'draft',facts_json:'{"bedrooms":{"value":3}}',fact_suggestions_json:'[]',fact_suggestions_job_id:null,facts_status:factsStatus,revision:2,created_at:now(),updated_at:now(),...changes};
  stores.get(env)!.set(id,row);return row;
}
function attachCrm(env:object){
  const rows=new Map<string,PropertyRow>();stores.set(env,rows);
  (env as {CRM?:Fetcher}).CRM={fetch:async(request:Request)=>{
    const operation=new URL(request.url).pathname.split('/').at(-1),organisationId=request.headers.get('x-crm-agency-id');
    const {input}=await request.json() as {input:{id?:string;query?:string;type?:string;category?:string;status?:string;after?:string;limit?:number}};
    if(operation==='property.marketing.list'){
      const matching=[...rows.values()].filter(row=>row.organisation_id===organisationId
        &&(!input.query||row.address.toLowerCase().includes(input.query.toLowerCase()))
        &&(!input.type||(input.type==='auction'?row.is_auction===1:row.marketing_type===input.type))
        &&(!input.category||row.category===input.category)&&(!input.status||row.status===input.status)
        &&(!input.after||row.id>input.after)).sort((a,b)=>a.id.localeCompare(b.id));
      const limit=input.limit??50,properties=matching.slice(0,limit);
      return Response.json({result:{properties,next:matching.length>limit?properties.at(-1)!.id:null}});
    }
    if(operation==='property.marketing.get'){
      const row=input.id?rows.get(input.id):undefined;
      return row?.organisation_id===organisationId?Response.json({result:row}):Response.json({error:{message:'Property not found'}},{status:404});
    }
    return Response.json({error:{message:'Unsupported CRM operation'}},{status:404});
  }} as Fetcher;
}
async function environment(){const result=await baseEnvironment();attachCrm(result.env);return result;}

it('checks exact declarations in one stored register snapshot and distinguishes gaps from missing data', async () => {
  const path = '/estate-agents/valuations/property-price-register';
  const csv = [
    propertyPriceRegisterCsvHeader,
    '"02/10/2026","17 BÓTHAR RD, NAAS, KILDARE","Kildare","W91X5HR","€475,000.00","Yes","No","Second-Hand Dwelling house /Apartment",""',
    '"02/10/2026","18 BOTHAR ROAD, NAAS","Kildare","","€490,250.50","No","Yes","New Dwelling house /Apartment",""',
    '"02/10/2026","20 BOTHAR ROAD, NAAS","Kildare","","€490,250.50","No","No","Second-Hand Dwelling house /Apartment",""',
  ].join('\r\n');
  const csvBytes = new TextEncoder().encode(csv);
  const snapshotId = 'a'.repeat(64);
  const goodKey = priceRegisterShardKey(snapshotId, '2026', 'Kildare');
  const damagedKey = priceRegisterShardKey(snapshotId, '2025', 'Kildare');
  const shardData = { records: 3, bytes: csvBytes.length, sha256: await sha256Hex(csvBytes) };
  const contents = new Map([
    [propertyPriceRegisterManifestKey, new TextEncoder().encode(JSON.stringify({
      version: 1, snapshotId, records: 6, refreshedAt: '2026-11-20T00:00:00.000Z',
      sourceUrl: propertyPriceRegisterSourceUrl, sourceLastModified: 'Wed, 18 Nov 2026 17:49:10 GMT',
      shards: { '2026/Kildare': { key: goodKey, ...shardData }, '2025/Kildare': { key: damagedKey, ...shardData } },
    }))],
    [goodKey, csvBytes],
    [damagedKey, csvBytes.map(byte => byte ^ 1)],
  ]);
  const get = vi.fn(async (key: string) => {
    const bytes = contents.get(key);
    return bytes ? { size: bytes.length, body: new Response(bytes).body } : null;
  });
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Lookup must not use the public network'));
  try {
    const { env } = await environment();
    env.FILES = { get } as unknown as R2Bucket;
    const candidate = { address: '17 Bothar Road, Naas, Co. Kildare', sale_date: '2026-10-02', price_eur: 475000 };
    const input = {
      county: 'Kildare', valuation_date: '2026-11-20', candidates: [
        candidate, { ...candidate, price_eur: 500000, eircode: 'W91 X5HR' },
        { ...candidate, address: 'Another property, Naas', price_eur: 490250.50 },
        { ...candidate, eircode: 'W91 ABCD' },
        { ...candidate, sale_date: '2025-10-02' },
        { ...candidate, sale_date: '2024-10-02' },
      ],
    };
    const unsigned = new Request(`http://office.internal${path}`, { method: 'POST', body: JSON.stringify(input) });
    expect((await handleEstateRuntimeRequest(unsigned, env, workspace)).status).toBe(403);
    const searchPath = `${path}/search`;
    const unsignedSearch = new Request(`http://office.internal${searchPath}`, { method: 'POST', body: JSON.stringify({ eircode: 'W91 X5HR' }) });
    expect((await handleEstateRuntimeRequest(unsignedSearch, env, workspace)).status).toBe(403);
    expect((await call(env, path, 'POST', { ...input, county: '../Kildare' })).status).toBe(400);
    expect((await call(env, path, 'POST', { ...input, valuation_date: '2026-10-01' })).status).toBe(400);
    expect(get).not.toHaveBeenCalled();

    const response = await call(env, path, 'POST', input);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      source_url: propertyPriceRegisterSourceUrl,
      snapshot: { id: snapshotId, source_updated_on: '2026-11-18', imported_at: '2026-11-20T00:00:00.000Z' },
      checks: [
      { status: 'matched', matched_by: 'address_and_date', shard: '2026/Kildare', sale: {
        row: 2, address: '17 BÓTHAR RD, NAAS, KILDARE', price_eur: 475000, not_full_market_price: true, vat_exclusive: false,
      } },
      { status: 'price_differs', matched_by: 'eircode_and_date', sale: { price_eur: 475000 } },
      { status: 'needs_review', possible_count: 2, possible_sales: [{ row: 3 }, { row: 4 }] },
      { status: 'no_match' },
      { status: 'unavailable' },
      { status: 'outside_snapshot' },
    ] });
    expect(get.mock.calls.flat()).toEqual([propertyPriceRegisterManifestKey, goodKey, damagedKey]);

    contents.delete(propertyPriceRegisterManifestKey);
    const unavailableSearch = await call(env, searchPath, 'POST', { eircode: 'W91 X5HR' });
    expect(await unavailableSearch.json()).toMatchObject({ outcome: 'unavailable', snapshot: null, sales: [] });
    const unavailable = await call(env, path, 'POST', { ...input, candidates: [candidate] });
    expect(await unavailable.json()).toMatchObject({ snapshot: null, checks: [{ status: 'unavailable' }] });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

const actionUrlCases=[
  {routing:'subdomain' as const,expected:'https://office.example.com/#properties'},
  {routing:'shared' as const,expected:'https://office.example.com/account#properties'},
];

describe('estate agents private-workspace bridge',()=>{
  it('searches a bounded agency CRM candidate set without requiring Marketing enablement and reads only the selected property',async()=>{
    const {env}=await environment();
    property(env,'p1','confirmed',{address:'1 Main Street',facts_json:'{"bedrooms":{"value":3}}'});
    property(env,'p2','unconfirmed',{address:'11 Main Street',facts_json:'{"private":"candidate facts"}'});
    property(env,'other','confirmed',{organisation_id:'org-b',address:'1 Main Street, Other Agency',facts_json:'{"secret":true}'});
    for(let index=3;index<=12;index+=1)property(env,`p${index}`,'unconfirmed',{address:`${index} Main Street`});
    const search=await call(env,'/estate-agents/valuations/properties?q=Main%20Street'),listed=await search.json() as any;
    expect(search.status).toBe(200);
    expect(listed).toMatchObject({selectionRequired:true,offFileSupported:true});
    expect(listed.candidates).toHaveLength(8);
    expect(listed.candidates.map((candidate:any)=>candidate.id)).not.toContain('other');
    expect(listed.candidates.every((candidate:any)=>!Object.hasOwn(candidate,'facts'))).toBe(true);
    const selected=await call(env,'/estate-agents/valuations/properties/p1'),detail=await selected.json() as any;
    expect(selected.status).toBe(200);
    expect(detail).toMatchObject({source:'crm',selectionPolicy:'explicit_user_choice',property:{id:'p1',revision:2,sourceRevision:2,facts:{bedrooms:{value:3}}}});
  });

  it('rejects broad, malformed and cross-agency valuation property reads',async()=>{
    const {env}=await environment();property(env,'other','confirmed',{organisation_id:'org-b'});
    expect((await call(env,'/estate-agents/valuations/properties?q=ab')).status).toBe(400);
    expect((await call(env,'/estate-agents/valuations/properties?q=Main%20Street&limit=200')).status).toBe(400);
    expect((await call(env,'/estate-agents/valuations/properties/%2E%2E%2Fother')).status).toBe(400);
    expect((await call(env,'/estate-agents/valuations/properties/%E0%A4%A')).status).toBe(400);
    expect((await call(env,'/estate-agents/valuations/properties/other')).status).toBe(404);
  });

  it('supports exact CRM ids while keeping property-bound conversations within their immutable context',async()=>{
    const {env}=await environment();property(env,'internal.ref:42','confirmed',{address:'Reference Match'});property(env,'p2','confirmed',{address:'Another Property'});
    const exact=await (await call(env,'/estate-agents/valuations/properties?q=internal.ref%3A42')).json() as any;
    expect(exact.candidates[0]).toMatchObject({id:'internal.ref:42',address:'Reference Match'});
    const binding={propertyId:'internal.ref:42',instructionId:null};
    const search=await call(env,'/estate-agents/valuations/properties?q=Another%20Property','GET',undefined,binding);
    expect(search.status).toBe(403);expect(await search.json()).toMatchObject({code:'property_context_bound'});
    const selected=await call(env,'/estate-agents/valuations/properties/internal.ref%3A42','GET',undefined,binding);
    expect(selected.status).toBe(200);expect((await selected.json() as any).property.id).toBe('internal.ref:42');
    const mismatched=await call(env,'/estate-agents/valuations/properties/p2','GET',undefined,binding);
    expect(mismatched.status).toBe(403);expect(await mismatched.json()).toMatchObject({code:'property_context_mismatch'});
  });

  it('records a final-valuation confirmation receipt bound to the review payload digest',async()=>{
    const {env,stub}=await environment();
    const recorded:Array<Record<string,unknown>>=[];
    (stub as any).recordValuationConfirmation=vi.fn(async(record:Record<string,unknown>)=>{recorded.push(record);});
    const reviewPayload={review_confirmed:true,confirmed_by:'Qualified Valuer',selected_method_ids:['income-check']};
    const response=await call(env,'/estate-agents/valuations/confirm','POST',{reviewPayload,summary:'Final valuation confirmed.'});
    expect(response.status).toBe(200);
    const body=await response.json() as any;
    expect(body.receiptId).toBeTruthy();
    expect(body.conversationId).toBe(sessionId);
    expect(body.payloadDigest).toBe(await sha256Hex(new TextEncoder().encode(canonicalJsonString(reviewPayload))));
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({receiptId:body.receiptId,conversationId:sessionId,userId:'alice',payloadDigest:body.payloadDigest});
    const noConversation=await handleEstateRuntimeRequest(new Request('http://office.internal/estate-agents/valuations/confirm',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({reviewPayload})}),env,workspace);
    expect(noConversation.status).toBe(403);
  });

  it('requires an attested active conversation for property operations',async()=>{
    const {env}=await environment();property(env,'p1');
    const request=new Request('http://office.internal/estate-agents/valuations/properties?q=Main%20Street');
    expect((await handleEstateRuntimeRequest(request,env,workspace)).status).toBe(403);
  });

  it.each(actionUrlCases)('returns an actionable Properties link when the plugin is disabled ($routing)',async({routing,expected})=>{
    const {env}=await environment();
    env.WORKSPACE_ROUTING=routing;
    const response=await call(env,'/estate-agents/properties');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({error:'Estate Agents is not enabled for this agency. Enable it in Properties before creating a brochure.',code:'estate_not_enabled',actionUrl:expected});
  });

  it('lists only safe metadata and reveals facts only for the selected authorised property',async()=>{
    const {env,db}=await environment();enable(db);property(env,'p1','unconfirmed',{category:'farm',is_auction:1});
    property(env,'other','unconfirmed',{organisation_id:'org-b',marketing_type:'letting',address:'Other agency',facts_json:'{"secret":true}'});
    const list=await call(env,'/estate-agents/properties?category=farm&type=auction'),listed=await list.json() as any;
    expect(listed.properties).toHaveLength(1);expect(listed.properties[0]).toMatchObject({id:'p1',address:'1 Main Street',category:'farm',isAuction:true});expect(listed.properties[0]).not.toHaveProperty('facts');
    expect((await (await call(env,'/estate-agents/properties?category=commercial')).json() as any).properties).toEqual([]);
    const selected=await call(env,'/estate-agents/properties/p1'),detail=await selected.json() as any;
    expect(detail.property.facts).toEqual({bedrooms:{value:3}});expect(detail).not.toHaveProperty('messages');expect(detail).not.toHaveProperty('history');
    expect((await call(env,'/estate-agents/properties/other')).status).toBe(404);
  });

  it('round-trips canonical CRM property identifiers from the list to property detail',async()=>{
    const {env,db}=await environment(),propertyId='crm.property:42-sale_listing';enable(db);property(env,propertyId);
    const list=await (await call(env,'/estate-agents/properties')).json() as any;
    expect(list.properties[0].id).toBe(propertyId);
    const response=await call(env,`/estate-agents/properties/${encodeURIComponent(list.properties[0].id)}`);
    expect(response.status).toBe(200);
    expect((await response.json() as any).property.id).toBe(propertyId);
  });

  it('rejects traversal-shaped property identifiers and keeps campaign and job ids strict',async()=>{
    const {env,db}=await environment();enable(db);
    expect((await call(env,'/estate-agents/properties/%2E%2E%2Fother')).status).toBe(400);
    expect((await call(env,'/estate-agents/campaigns/campaign%3A1')).status).toBe(400);
    expect((await call(env,'/estate-agents/jobs/job%2E1')).status).toBe(400);
    expect((await call(env,'/estate-agents/properties/%')).status).toBe(400);
    expect((await call(env,'/estate-agents/campaigns/%')).status).toBe(400);
    expect((await call(env,'/estate-agents/jobs/%')).status).toBe(400);
  });

  it('passes pagination through the private bridge without exposing full property facts',async()=>{
    const {env,db}=await environment();enable(db);
    for(const id of ['p:1','p:2','p:3'])property(env,id);
    const first=await (await call(env,'/estate-agents/properties?limit=2')).json() as any;
    expect(first.properties.map((row:any)=>row.id)).toEqual(['p:1','p:2']);expect(first.next).toBe('p:2');
    const second=await (await call(env,`/estate-agents/properties?limit=2&after=${encodeURIComponent(first.next)}`)).json() as any;
    expect(second.properties.map((row:any)=>row.id)).toEqual(['p:3']);expect(second.next).toBeNull();
    expect(second.properties[0]).not.toHaveProperty('facts');
    expect((await call(env,'/estate-agents/properties?limit=201')).status).toBe(400);
    expect((await call(env,'/estate-agents/properties?after=../escape')).status).toBe(400);
  });

  it('reports the active-brand and confirmed-facts gates without changing either',async()=>{
    const {env,db}=await environment();enable(db);const row=property(env);
    const blocked=await (await call(env,'/estate-agents/properties/p1/readiness')).json() as any;
    expect(blocked.readiness).toMatchObject({ready:false,activeBrandId:null,factsConfirmed:false});expect(blocked.readiness.blockers).toHaveLength(2);
    brand(db);row.facts_status='confirmed';row.status='facts_confirmed';
    const ready=await (await call(env,'/estate-agents/properties/p1/readiness')).json() as any;
    expect(ready.readiness).toMatchObject({ready:true,activeBrandId:'b1',factsConfirmed:true,blockers:[]});
    expect(db.raw.prepare("SELECT status FROM estate_brand_versions WHERE id='b1'").get()).toEqual({status:'active'});
  });

  it.each(actionUrlCases)('directs campaign creation to the property page and exposes no approval or activation operation ($routing)',async({routing,expected})=>{
    const {env,db}=await environment();enable(db);property(env,'p1','confirmed');brand(db);
    env.WORKSPACE_ROUTING=routing;
    const enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    const response=await call(env,'/estate-agents/properties/p1/campaigns','POST',{revision:2,idempotencyKey:'brochure-request-1'});
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({code:'property_page_required',actionUrl:expected});
    expect(enqueue).not.toHaveBeenCalled();
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_campaigns WHERE property_id='p1'").get()).toEqual({count:0});
    expect((await call(env,'/estate-agents/campaigns/c1/approve','POST',{revision:1})).status).toBe(403);
    expect((await call(env,'/estate-agents/brand/b1/activate','POST',{revision:1})).status).toBe(403);
  });

  it('reports the combined property and brand budget for the existing property',async()=>{
    const {env,db}=await environment();enable(db);property(env,'p1','confirmed');brand(db);
    const selected=crypto.randomUUID(),omitted=crypto.randomUUID(),brandAsset=crypto.randomUUID(),mib=1024*1024;
    const insert=db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES(?,'org-a',?,?,?,'asset.jpg','image/jpeg',?,?,'fixture','alice',?)");
    insert.run(selected,'p1',null,'photo',selected,11*mib,now());
    insert.run(omitted,'p1',null,'photo',omitted,11*mib,now());
    insert.run(brandAsset,null,'b1','logo',brandAsset,mib,now());
    db.raw.prepare("UPDATE estate_brand_versions SET source_asset_ids=? WHERE id='b1'").run(JSON.stringify([brandAsset]));

    const detail=await call(env,'/estate-agents/properties/p1');
    expect(await detail.json()).toMatchObject({readiness:{ready:true,inputBudget:{
      maxFiles:100,maxBytes:20*mib,requiredBrandFiles:1,requiredBrandBytes:mib,allPropertyFiles:2,allPropertyBytes:22*mib,selectionRequired:true,
    }}});
  });

  it('returns campaign previews after a job succeeds and withholds final downloads before approval',async()=>{
    const {env,db}=await environment();enable(db);property(env,'p1','confirmed');brand(db);const ts=now();
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,content_json,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,2,'ready','{\"headline\":\"Home\"}','alice',?,'alice',?)").run(ts,ts);
    db.raw.prepare("INSERT INTO estate_campaign_files VALUES('preview','org-a','c1','preview','brochure-preview.pdf','application/pdf','preview-key',10,'digest',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaign_files VALUES('final','org-a','c1','brochure','brochure.docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document','final-key',10,'digest2',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,attempts,snapshot_json,result_json,created_at,finished_at,updated_at) VALUES('j1','org-a','alice','campaign_render','c1','succeeded',1,'{}','{}',?,?,?)").run(ts,ts,ts);
    const response=await call(env,'/estate-agents/jobs/j1'),result=await response.json() as any;
    expect(result.job).toMatchObject({id:'j1',status:'succeeded',campaignId:'c1'});expect(result.campaign.content).toEqual({headline:'Home'});
    expect(result.campaign.files.find((file:any)=>file.id==='preview').previewUrl).toBe('https://office.example.com/api/estate-agents/campaigns/c1/preview/preview');
    expect(result.campaign.files.find((file:any)=>file.id==='final')).not.toHaveProperty('downloadUrl');expect(result.campaign.approvalRequired).toBe(true);
    db.raw.prepare("UPDATE estate_campaigns SET status='approved',approved_by='alice',approved_at=? WHERE id='c1'").run(ts);
    const approved=await (await call(env,'/estate-agents/campaigns/c1')).json() as any;
    expect(approved.campaign.files.find((file:any)=>file.id==='final').downloadUrl).toBe('https://office.example.com/api/estate-agents/campaigns/c1/download/final');
  });

  it('rechecks current organisation membership for every internal request',async()=>{
    const {env,db}=await environment();enable(db);db.raw.prepare("UPDATE memberships SET status='removed' WHERE organisation_id='org-a' AND user_id='alice'").run();
    const response=await call(env,'/estate-agents/status');expect(response.status).toBe(403);expect(await response.json()).toMatchObject({code:'estate_request_failed',actionUrl:'https://office.example.com/#properties'});
  });

  it('routes only the named valuation learning operations using the workspace agency',async()=>{
    const {env,db}=await environment();enable(db);
    const learning='/estate-agents/valuations/learning';
    const initial=await call(env,learning);
    expect(initial.status).toBe(200);
    const state=await initial.json() as {revision:number};
    const input={operationId:'feedback-bridge-1',expectedRevision:state.revision,reportId:'report-bridge-1',propertyType:'commercial',section:'presentation',category:'presentation',summary:'Use shorter captions.',proposedRule:'Use concise photograph captions.',explicitReview:true};
    const saved=await call(env,`${learning}/feedback`,'POST',input);
    expect(saved.status).toBe(200);
    const proposal=await saved.json() as {feedbackId:string;revision:number;memory:unknown};
    expect(proposal.memory).toMatchObject({rules:[]});
    expect((await call(env,`${learning}/review`)).status).toBe(403);
    for(const action of ['start_trial','activate_rule','disable_rule','pause','resume','rollback','erase']){
      const fields=action==='rollback'?{version:1}:action.endsWith('_rule')||action==='start_trial'?{ruleId:proposal.feedbackId}:{};
      expect((await call(env,`${learning}/control`,'POST',{operationId:`control-${action}`,expectedRevision:proposal.revision,action,...fields})).status).toBe(403);
    }
    expect((await call(env,`${learning}/control`,'POST',{operationId:'control-report-exclusion',expectedRevision:proposal.revision,action:'exclude_report',reportId:input.reportId})).status).toBe(200);
    expect((await (await call(env,learning)).json() as {revision:number}).revision).toBeGreaterThan(state.revision);
    expect(db.raw.prepare("SELECT valuation_learning_json FROM estate_settings WHERE organisation_id='org-b'").get()).toBeUndefined();
    expect((await call(env,`${learning}/feedback`,'POST',{...input,organisationId:'org-b'})).status).toBe(400);
    expect((await call(env,`${learning}/replace`,'POST',input)).status).toBe(403);
    expect((await call(env,learning,'PUT',input)).status).toBe(403);
  });

  it('rechecks enablement and membership before returning shared valuation memory',async()=>{
    const {env,db}=await environment();
    const path='/estate-agents/valuations/learning';
    expect((await call(env,path)).status).toBe(409);
    enable(db);
    expect((await call(env,path)).status).toBe(200);
    db.raw.prepare("UPDATE memberships SET status='removed' WHERE organisation_id='org-a' AND user_id='alice'").run();
    expect((await call(env,path)).status).toBe(403);
  });
});
