import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { EstateJob, estateCampaignInputBudget, processEstateJobs } from '../apps/gateway/src/estate-agents.js';
import { accountRequest as baseAccountRequest, environment as baseEnvironment, withSerialTransactions } from './helpers.js';
import { hash, now, sha256Hex } from '../apps/gateway/src/security.js';
import type { Env } from '../apps/gateway/src/types.js';

const estateCoordinators = new WeakMap<object, Map<string, EstateJob>>();

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function estateJob(context: DurableObjectState, env: Env): EstateJob {
  const coordinators = estateCoordinators.get(env) ?? new Map<string, EstateJob>();
  estateCoordinators.set(env, coordinators);
  const jobEnv = new Proxy(env, { get(target, property) {
    if (property !== 'ESTATE_JOBS') return Reflect.get(target, property);
    return { getByName(name: string) {
      if (!name.startsWith('estate-job-agency:')) return target.ESTATE_JOBS.getByName(name);
      let coordinator = coordinators.get(name);
      if (!coordinator) {
        const values = new Map<string, unknown>();
        const storage = withSerialTransactions({
          get: (key: string) => Promise.resolve(values.get(key)),
          put: (key: string, value: unknown) => Promise.resolve(void values.set(key, value)),
          delete: (key: string) => Promise.resolve(values.delete(key)),
          setAlarm: vi.fn(), deleteAlarm: vi.fn(),
        });
        coordinator = new EstateJob({ id: { name }, storage } as unknown as DurableObjectState, env);
        coordinators.set(name, coordinator);
      }
      return coordinator;
    } };
  } });
  return new EstateJob(context, jobEnv);
}

type CanonicalProperty = {
  id:string; organisation_id:string; category:string|null; marketing_type:'sale'|'letting'; is_auction:number;
  address:string; price:number|null; price_qualifier:string|null; bedrooms:number|null; bathrooms:number|null;
  status:string; facts_json:string; fact_suggestions_json:string; fact_suggestions_job_id:string|null;
  facts_status:string; revision:number; created_at:number; updated_at:number;
};
type PropertySeed = Partial<CanonicalProperty> & Pick<CanonicalProperty,'id'|'address'>;
const crmStores=new WeakMap<object,Map<string,CanonicalProperty>>();

function propertyStore(env:object){const store=crmStores.get(env);if(!store)throw new Error('CRM fixture is not attached');return store;}
function seedProperty(env:object,seed:PropertySeed){
  const ts=now(),row:CanonicalProperty={id:seed.id,organisation_id:seed.organisation_id??'org-a',category:seed.category??null,marketing_type:seed.marketing_type??'sale',is_auction:seed.is_auction??0,address:seed.address,price:seed.price??null,price_qualifier:seed.price_qualifier??null,bedrooms:seed.bedrooms??null,bathrooms:seed.bathrooms??null,status:seed.status??'draft',facts_json:seed.facts_json??'{}',fact_suggestions_json:seed.fact_suggestions_json??'[]',fact_suggestions_job_id:seed.fact_suggestions_job_id??null,facts_status:seed.facts_status??'unconfirmed',revision:seed.revision??1,created_at:seed.created_at??ts,updated_at:seed.updated_at??ts};
  propertyStore(env).set(row.id,row);return row;
}
function mutateProperty(env:object,id:string,changes:Partial<CanonicalProperty>){const store=propertyStore(env),row=store.get(id);if(!row)throw new Error(`Missing CRM property ${id}`);const updated={...row,...changes};store.set(id,updated);return updated;}

function attachPropertyCrm(env:object){
  const rows=new Map<string,CanonicalProperty>(),receipts=new Map<string,{fingerprint:string;row:CanonicalProperty}>();crmStores.set(env,rows);
  (env as {CRM?:Fetcher}).CRM={fetch:async(request:Request)=>{
    const operation=new URL(request.url).pathname.split('/').at(-1)!,organisationId=request.headers.get('x-crm-agency-id')!;
    const body=await request.json() as {input:Record<string,unknown>;idempotencyKey?:string};
    const reply=(value:unknown,status=200)=>Response.json(status<400?{result:value}:{error:value},{status});
    const owned=(id:unknown)=>{const row=rows.get(String(id));return row?.organisation_id===organisationId?row:undefined;};
    if(operation==='property.marketing.list'){
      const {type,category,status,after}=body.input,query=String(body.input.query??'').toLowerCase(),limit=Number(body.input.limit??50);
      const matching=[...rows.values()].filter(row=>row.organisation_id===organisationId&&row.address.toLowerCase().includes(query)
        &&(!type||(type==='auction'?row.is_auction===1:row.marketing_type===type))&&(!category||row.category===category)
        &&(!status||row.status===status)&&(!after||row.id>String(after))).sort((a,b)=>a.id.localeCompare(b.id));
      const properties=matching.slice(0,limit);return reply({properties,next:matching.length>limit?properties.at(-1)!.id:null});
    }
    if(operation==='property.marketing.get'){const row=owned(body.input.id);return row?reply(row):reply({message:'Property not found'},404);}
    const key=`${organisationId}:${operation}:${body.idempotencyKey}`,fingerprint=JSON.stringify(body.input),prior=receipts.get(key);
    if(prior)return prior.fingerprint===fingerprint?reply(prior.row):reply({message:'This idempotency key belongs to another operation'},409);
    if(operation==='property.marketing.create'){
      const input=body.input,ts=now(),row=seedProperty(env,{id:crypto.randomUUID(),organisation_id:organisationId,address:String(input.address),category:(input.category??null) as string|null,marketing_type:input.marketingType as 'sale'|'letting',is_auction:Number(input.isAuction??false),price:(input.price??null) as number|null,price_qualifier:(input.priceQualifier??null) as string|null,bedrooms:(input.bedrooms??null) as number|null,bathrooms:(input.bathrooms??null) as number|null,facts_json:JSON.stringify(input.facts??{}),created_at:ts,updated_at:ts});receipts.set(key,{fingerprint,row});return reply(row);
    }
    const row=owned(body.input.id);if(!row)return reply({message:'Property not found'},404);
    if(row.revision!==body.input.expectedRevision)return reply({message:'Property revision changed'},409);
    if(operation==='property.marketing.update'){
      const changes=body.input.changes as Record<string,unknown>,material=['address','category','marketingType','isAuction','price','priceQualifier','bedrooms','bathrooms','facts'].some(field=>field in changes),updated=mutateProperty(env,row.id,{address:(changes.address??row.address) as string,category:changes.category===undefined?row.category:changes.category as string|null,marketing_type:(changes.marketingType??row.marketing_type) as 'sale'|'letting',is_auction:changes.isAuction===undefined?row.is_auction:Number(changes.isAuction),price:changes.price===undefined?row.price:changes.price as number|null,price_qualifier:changes.priceQualifier===undefined?row.price_qualifier:changes.priceQualifier as string|null,bedrooms:changes.bedrooms===undefined?row.bedrooms:changes.bedrooms as number|null,bathrooms:changes.bathrooms===undefined?row.bathrooms:changes.bathrooms as number|null,facts_json:changes.facts===undefined?row.facts_json:JSON.stringify(changes.facts),status:(changes.status??(material?'draft':row.status)) as string,facts_status:material?'unconfirmed':row.facts_status,revision:row.revision+1,updated_at:now()});receipts.set(key,{fingerprint,row:updated});return reply(updated);
    }
    if(operation==='property.marketing.confirm'){const updated=mutateProperty(env,row.id,{facts_json:JSON.stringify(body.input.facts??{}),facts_status:'confirmed',status:'facts_confirmed',revision:row.revision+1,updated_at:now()});receipts.set(key,{fingerprint,row:updated});return reply(updated);}
    if(operation==='property.marketing.suggest'){const updated=mutateProperty(env,row.id,{fact_suggestions_json:JSON.stringify(body.input.suggestions??[]),fact_suggestions_job_id:String(body.input.jobId),facts_status:body.input.conflicted?'conflicted':row.facts_status,updated_at:now()});receipts.set(key,{fingerprint,row:updated});return reply(updated);}
    return reply({message:'Unsupported CRM operation'},404);
  }} as Fetcher;
}
async function environment(){const result=await baseEnvironment();attachPropertyCrm(result.env);return result;}
function accountRequest(path:string,method='GET',body?:unknown,user='alice'){
  const request=baseAccountRequest(path,method,body,user);
  const canonicalMutation=(method==='POST'&&path==='/api/estate-agents/properties')
    ||(method==='PATCH'&&/^\/api\/estate-agents\/properties\/[^/]+$/u.test(path))
    ||(method==='POST'&&/^\/api\/estate-agents\/properties\/[^/]+\/facts\/confirm$/u.test(path));
  if(canonicalMutation)request.headers.set('x-idempotency-key',crypto.randomUUID());
  return request;
}

async function enableDirect(db:{raw:any},org='org-a',user='alice') {
  db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,1,?,?)').run(org,now(),user);
}
function brandSpec(){const layout=(width:number,height:number,unit:'mm'|'px',orientation:'portrait'|'landscape'|'square')=>({width,height,unit,orientation,heroRatio:.5}),set={brochure:layout(210,297,'mm','portrait'),windowCard:layout(420,297,'mm','landscape'),socialSquare:layout(1080,1080,'px','square'),socialPortrait:layout(1080,1350,'px','portrait')};return{schemaVersion:1,agencyName:'Test Agency',confidence:.8,colours:{primary:'#112233',secondary:'#445566',accent:'#778899',background:'#FFFFFF',text:'#111111',muted:'#CCCCCC'},typography:{heading:{family:'Arial',fallbacks:['sans-serif'],weight:700},body:{family:'Arial',fallbacks:['sans-serif'],weight:400}},logos:{primaryAssetId:null,minimumWidthPx:100,clearSpaceRatio:.2,placement:'top-left'},spacing:{unitPx:8,pageMarginsMm:[10,10,10,10],gridColumns:12,gutterMm:5},layouts:{sales:set,lettings:set},imagery:{crop:'centre',cornerRadiusPx:0,overlayOpacity:.2},content:{tone:'Clear and factual',featureStyle:'bullets',prohibitedClaims:[]},footer:{showLicenceNumber:true,alignment:'left',contactLines:[]},ber:{placement:'footer',minimumWidthMm:20,background:'#FFFFFF'},evidence:[],warnings:[]};}
const onePixelPng='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
function brandPreviewFiles(){return['brand-brochure-preview.png','brand-window-preview.png','brand-social-square.png','brand-social-portrait.png','brand-lettings-brochure-preview.png','brand-lettings-window-preview.png'].map(filename=>({filename,kind:'brand-preview',contentType:'image/png',dataBase64:onePixelPng}));}
const campaignExports=[
  ['property-brochure.pdf','brochure','application/pdf'],
  ['property-brochure.docx','brochure','application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['window-card.pdf','window-card','application/pdf'],
  ['social-square.png','social','image/png'],
  ['social-portrait.png','social','image/png'],
  ['listing-copy.json','listing-copy','application/json'],
  ['social-captions.txt','social-copy','text/plain'],
  ['approval-email.txt','approval-email','text/plain'],
] as const;

describe('estate agency workspace',()=>{
  it('is feature-gated and reports whether its dedicated providers are configured',async()=>{
    const {env}=await environment();
    const response=await app.fetch(accountRequest('/api/estate-agents/status'),env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({enabled:false,role:'owner',visionConfigured:false,copyConfigured:true,runtimeConfigured:false});
    expect((await app.fetch(accountRequest('/api/estate-agents/enable','POST',{}),env)).status).toBe(503);
  });

  it('creates shared agency properties and enforces optimistic revisions',async()=>{
    const {env,db}=await environment();await enableDirect(db);
    const created=await app.fetch(accountRequest('/api/estate-agents/properties','POST',{address:'1 Main Street, Dublin',marketingType:'sale',price:425000,facts:{}}),env);
    expect(created.status).toBe(201);const {property}=await created.json() as any;
    expect(property).toMatchObject({address:'1 Main Street, Dublin',marketingType:'sale',revision:1,factsStatus:'unconfirmed'});
    const detail=await app.fetch(accountRequest(`/api/estate-agents/properties/${property.id}`),env),detailBody=await detail.json() as any;
    expect(detailBody.history[0]).toMatchObject({action:'property.created',targetId:property.id,actorUserId:'alice',metadata:{crmRevision:1}});expect(detailBody.history[0].createdAt).toEqual(expect.any(Number));expect(detailBody.history[0]).not.toHaveProperty('target_id');expect(detailBody.history[0]).not.toHaveProperty('created_at');
    const updated=await app.fetch(accountRequest(`/api/estate-agents/properties/${property.id}`,'PATCH',{revision:1,address:'1 Main Street, Dublin 2'}),env);
    expect(updated.status).toBe(200);expect((await updated.json() as any).property.revision).toBe(2);
    expect((await app.fetch(accountRequest(`/api/estate-agents/properties/${property.id}`,'PATCH',{revision:1,address:'stale'}),env)).status).toBe(409);
  });

  it('requires a caller idempotency key before any canonical CRM mutation',async()=>{
    const {env,db}=await environment();await enableDirect(db);
    const original=env.CRM!.fetch.bind(env.CRM),fetch=vi.fn((request:Request)=>original(request));
    env.CRM={fetch} as unknown as Fetcher;
    const create=await app.fetch(baseAccountRequest('/api/estate-agents/properties','POST',{address:'Missing key',marketingType:'sale'}),env);
    expect(create.status).toBe(400);expect(fetch).not.toHaveBeenCalled();
    seedProperty(env,{id:'p1',address:'Existing property'});
    const update=await app.fetch(baseAccountRequest('/api/estate-agents/properties/p1','PATCH',{revision:1,address:'Changed'}),env);
    const confirm=await app.fetch(baseAccountRequest('/api/estate-agents/properties/p1/facts/confirm','POST',{revision:1,facts:{}}),env);
    expect([update.status,confirm.status]).toEqual([400,400]);expect(fetch).not.toHaveBeenCalled();
  });

  it('replays a response-lost create with the same caller key without duplicating the CRM property',async()=>{
    const {env,db}=await environment();await enableDirect(db);
    const key=crypto.randomUUID(),body={address:'Retry-safe property',marketingType:'sale'};
    const send=()=>{const request=baseAccountRequest('/api/estate-agents/properties','POST',body);request.headers.set('x-idempotency-key',key);return app.fetch(request,env);};
    const first=await send(),firstProperty=(await first.json() as any).property;
    const replay=await send(),replayedProperty=(await replay.json() as any).property;
    expect([first.status,replay.status]).toEqual([201,201]);expect(replayedProperty.id).toBe(firstProperty.id);
    expect(propertyStore(env).size).toBe(1);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_history WHERE action='property.created'").get()).toEqual({count:1});
  });

  it('isolates one agency property collection from another',async()=>{
    const {env,db}=await environment();await enableDirect(db);await enableDirect(db,'org-b','bob');
    const created=await app.fetch(accountRequest('/api/estate-agents/properties','POST',{address:'Agency A home',marketingType:'letting',facts:{}},'alice'),env);
    const id=(await created.json() as any).property.id;
    expect((await app.fetch(accountRequest(`/api/estate-agents/properties/${id}`,'GET',undefined,'bob'),env)).status).toBe(404);
    await expect((await app.fetch(accountRequest('/api/estate-agents/properties','GET',undefined,'bob'),env)).json()).resolves.toEqual({properties:[],next:null});
  });

  it('loads one CRM page and retains its cursor without repeating or skipping properties',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    for(let index=0;index<250;index+=1)seedProperty(env,{id:`p${String(index).padStart(3,'0')}`,address:`${index} Paged Street`,created_at:ts+index,updated_at:ts+index});
    const original=env.CRM!.fetch.bind(env.CRM),fetch=vi.fn((request:Request)=>original(request));
    env.CRM={fetch} as unknown as Fetcher;
    const prepare=vi.spyOn(env.DB,'prepare');
    const listed=await app.fetch(accountRequest('/api/estate-agents/properties?limit=200'),env);
    expect(listed.status).toBe(200);
    const first=await listed.json() as any;
    expect(first.properties).toHaveLength(200);expect(first.next).toBe('p199');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls.filter(([sql])=>sql.includes('SELECT campaign.* FROM estate_campaigns'))).toHaveLength(1);
    const second=await (await app.fetch(accountRequest(`/api/estate-agents/properties?after=${first.next}`),env)).json() as any;
    expect(second.properties).toHaveLength(50);expect(second.next).toBeNull();
    expect(new Set([...first.properties,...second.properties].map(property=>property.id)).size).toBe(250);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('delegates combined canonical filters to CRM before paging a sparse collection',async()=>{
    const {env,db}=await environment();await enableDirect(db);
    for(let index=0;index<205;index+=1)seedProperty(env,{id:`p${String(index).padStart(3,'0')}`,address:'Unrelated home',category:'residential'});
    for(const id of ['target-a','target-b','target-c'])seedProperty(env,{id,address:'Market Street farm',category:'farm',is_auction:1,status:'facts_confirmed',facts_status:'confirmed'});
    seedProperty(env,{id:'target-other-agency',organisation_id:'org-b',address:'Market Street farm',category:'farm',is_auction:1,status:'facts_confirmed'});
    const original=env.CRM!.fetch.bind(env.CRM),inputs:unknown[]=[];
    env.CRM={fetch:async(request:Request)=>{inputs.push((await request.clone().json() as any).input);return original(request);}} as unknown as Fetcher;
    const path='/api/estate-agents/properties?type=auction&category=farm&status=facts_confirmed&q=Market&limit=2';
    const first=await (await app.fetch(accountRequest(path),env)).json() as any;
    expect(first.properties.map((row:any)=>row.id)).toEqual(['target-a','target-b']);expect(first.next).toBe('target-b');
    expect(inputs).toEqual([{type:'auction',category:'farm',status:'facts_confirmed',query:'Market',limit:2}]);
    const second=await (await app.fetch(accountRequest(`${path}&after=${first.next}`),env)).json() as any;
    expect(second.properties.map((row:any)=>row.id)).toEqual(['target-c']);expect(second.next).toBeNull();
  });

  it('continues a sparse local workflow search after bounded work, including empty pages',async()=>{
    const {env,db}=await environment();await enableDirect(db);
    for(let index=0;index<12;index+=1)seedProperty(env,{id:`p${String(index).padStart(3,'0')}`,address:'Archived property',status:'archived'});
    seedProperty(env,{id:'target',address:'Needs preparation'});
    const original=env.CRM!.fetch.bind(env.CRM),fetch=vi.fn((request:Request)=>original(request));env.CRM={fetch} as unknown as Fetcher;
    const path='/api/estate-agents/properties?workflow=preparation&limit=2';
    const first=await app.fetch(accountRequest(path),env);expect(first.status).toBe(200);
    const body=await first.json() as any;
    expect(body).toEqual({properties:[],next:'p009'});expect(fetch).toHaveBeenCalledTimes(5);
    const second=await (await app.fetch(accountRequest(`${path}&after=${body.next}`),env)).json() as any;
    expect(second.properties.map((row:any)=>row.id)).toEqual(['target']);expect(second.next).toBeNull();
  });

  it('does not skip matching workflows while filling a page from multiple CRM pages',async()=>{
    const {env,db}=await environment();await enableDirect(db);
    for(let index=0;index<6;index+=1)seedProperty(env,{id:`p${index}`,address:'Workflow property',status:index%2===0?'archived':'draft'});
    const path='/api/estate-agents/properties?workflow=preparation&limit=2';
    const first=await (await app.fetch(accountRequest(path),env)).json() as any;
    expect(first.properties.map((row:any)=>row.id)).toEqual(['p1','p3']);expect(first.next).toBe('p3');
    const second=await (await app.fetch(accountRequest(`${path}&after=${first.next}`),env)).json() as any;
    expect(second.properties.map((row:any)=>row.id)).toEqual(['p5']);expect(second.next).toBeNull();
  });

  it.each(['limit=0','limit=201','limit=1.5','limit=abc','after=../escape','after=','status=unknown','type=unknown','workflow=unknown',`q=${'x'.repeat(201)}`])('rejects invalid property list input before calling CRM: %s',async query=>{
    const {env,db}=await environment();await enableDirect(db);const fetch=vi.fn();env.CRM={fetch} as unknown as Fetcher;
    expect((await app.fetch(accountRequest(`/api/estate-agents/properties?${query}`),env)).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('fails closed on unavailable CRM pages and refuses a non-progressing cursor',async()=>{
    const {env,db}=await environment();await enableDirect(db);
    env.CRM={fetch:async()=>{throw new Error('CRM unavailable');}} as unknown as Fetcher;
    expect((await app.fetch(accountRequest('/api/estate-agents/properties'),env)).status).toBe(503);
    env.CRM={fetch:async()=>Response.json({result:{properties:[],next:'stuck'}})} as unknown as Fetcher;
    expect((await app.fetch(accountRequest('/api/estate-agents/properties?after=stuck'),env)).status).toBe(502);
  });

  it('combines category and listing filters and sends reclassified properties back for review',async()=>{
    const {env,db}=await environment();await enableDirect(db);
    const path='/api/estate-agents/properties';
    const create=(body:unknown)=>app.fetch(accountRequest(path,'POST',body),env);
    const commercial=await create({address:'Market Street shop',category:'commercial',marketingType:'letting'});
    expect(commercial.status).toBe(201);
    const {property:shop}=await commercial.json() as any;
    const auction=await create({address:'Market Street farm',category:'farm',marketingType:'sale',isAuction:true});
    expect(auction.status).toBe(201);
    const {property:farm}=await auction.json() as any;
    expect(await (await create({address:'Old listing',marketingType:'sale'})).json()).toMatchObject({property:{category:null,isAuction:false}});
    expect((await create({address:'Invalid auction',category:'commercial',marketingType:'letting',isAuction:true})).status).toBe(400);
    expect((await create({address:'Invalid category',category:'unknown',marketingType:'sale'})).status).toBe(400);
    const list=async(query:string)=>(await (await app.fetch(accountRequest(`${path}?${query}`),env)).json() as any).properties;
    expect(await list('category=commercial&type=letting&q=Market')).toMatchObject([{id:shop.id,category:'commercial',marketingType:'letting',isAuction:false}]);
    expect(await list('category=farm&type=auction')).toMatchObject([{id:farm.id,category:'farm',marketingType:'sale',isAuction:true}]);
    expect(await list('category=farm&type=letting')).toEqual([]);
    expect((await app.fetch(accountRequest(`${path}?category=unknown`),env)).status).toBe(400);

    const detailPath=`${path}/${farm.id}`;
    const confirm=await app.fetch(accountRequest(`${detailPath}/facts/confirm`,'POST',{revision:1,facts:{}}),env);
    expect(confirm.status).toBe(200);
    const edit=await app.fetch(accountRequest(detailPath,'PATCH',{revision:2,category:'stud_farm',marketingType:'letting',isAuction:false}),env);
    expect(edit.status).toBe(200);
    expect(await edit.json()).toMatchObject({property:{id:farm.id,category:'stud_farm',marketingType:'letting',isAuction:false,factsStatus:'unconfirmed',status:'draft',revision:3}});
    expect(await list('type=auction')).toEqual([]);
    expect(await list('category=stud_farm&type=letting')).toMatchObject([{id:farm.id}]);
  });

  it('lists the earliest eligible thumbnail without crossing agency boundaries',async()=>{
    const {env,db}=await environment();await enableDirect(db);await enableDirect(db,'org-b','bob');const ts=now();
    env.ESTATE_IMAGES={ input:vi.fn() } as unknown as ImagesBinding;
    seedProperty(env,{id:'p1',address:'Photographed home',created_at:ts,updated_at:ts});
    const insert=db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at,delete_requested_at,deleted_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)");
    insert.run('other-agency','org-b','p1','photo','foreign.jpg','image/jpeg','foreign-key',1,'digest','bob',ts-50,null,null);
    insert.run('document','org-a','p1','particulars','details.pdf','application/pdf','document-key',1,'digest','alice',ts-40,null,null);
    insert.run('unsupported','org-a','p1','photo','photo.pdf','application/pdf','unsupported-key',1,'digest','alice',ts-30,null,null);
    insert.run('deleted','org-a','p1','photo','deleted.jpg','image/jpeg','deleted-key',1,'digest','alice',ts-20,null,ts);
    insert.run('pending','org-a','p1','photo','pending.jpg','image/jpeg','pending-key',1,'digest','alice',ts-10,ts,null);
    insert.run('oversized','org-a','p1','photo','large.jpg','image/jpeg','large-key',20_000_001,'digest','alice',ts-3,null,null);
    insert.run('vector','org-a','p1','photo','drawing.svg','image/svg+xml','vector-key',1,'digest','alice',ts-2,null,null);
    insert.run('cover','org-a','p1','photo','cover.png','image/png','cover-key',1,'digest','alice',ts,null,null);
    insert.run('later','org-a','p1','photo','later.jpg','image/jpeg','later-key',1,'digest','alice',ts+10,null,null);

    const response=await app.fetch(accountRequest('/api/estate-agents/properties'),env);
    expect(response.status).toBe(200);
    expect((await response.json() as any).properties).toEqual([
      expect.objectContaining({id:'p1',coverPhotoUrl:'/api/estate-agents/properties/p1/assets/cover/thumbnail'}),
    ]);
  });

  it('serves only a bounded thumbnail to active members of the property agency', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    await enableDirect(db, 'org-b', 'bob');
    const ts = now();
    seedProperty(env,{id:'p1',address:'Photo home',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES('a1','org-a','p1','photo','cover.jpg','image/jpeg','original-key',8,'digest','alice',?)").run(ts);
    const source = new Response('original').body!;
    const get = vi.fn().mockResolvedValue({ body: source, size: 8 });
    env.FILES = { get } as unknown as R2Bucket;
    const output = vi.fn().mockResolvedValue({ contentType: () => 'image/webp', response: () => new Response('small WebP') });
    const transform = vi.fn().mockReturnValue({ output });
    const input = vi.fn().mockReturnValue({ transform });
    env.ESTATE_IMAGES = { input } as unknown as ImagesBinding;
    const entries = new Map<string, Response>();
    const match = vi.fn(async (key: Request) => entries.get(key.url)?.clone());
    const put = vi.fn(async (key: Request, response: Response) => { entries.set(key.url, response); });
    vi.stubGlobal('caches', { open: vi.fn().mockResolvedValue({ match, put }) });
    const path = '/api/estate-agents/properties/p1/assets/a1/thumbnail';

    expect((await app.fetch(accountRequest(path, 'GET', undefined, 'bob'), env)).status).toBe(404);
    expect((await app.fetch(accountRequest(path.replace('/p1/', '/wrong/')), env)).status).toBe(404);
    expect(get).not.toHaveBeenCalled();
    expect(match).not.toHaveBeenCalled();
    const response = await app.fetch(accountRequest(path), env);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/webp');
    expect(response.headers.get('cache-control')).toBe('private, max-age=604800');
    expect(response.headers.get('vary')).toContain('Cookie');
    expect(await response.text()).toBe('small WebP');
    expect(get).toHaveBeenCalledWith('original-key');
    expect(input).toHaveBeenCalledWith(source);
    expect(transform).toHaveBeenCalledWith({ width: 768, height: 768, fit: 'scale-down' });
    expect(output).toHaveBeenCalledWith({ format: 'image/webp', quality: 75, anim: false });

    const cached = await app.fetch(accountRequest(path), env);
    expect(cached.headers.get('cache-control')).toBe('private, max-age=604800');
    expect(put.mock.calls[0]![1].headers.get('cache-control')).toBe('max-age=604800');
    expect(await cached.text()).toBe('small WebP');
    expect(get).toHaveBeenCalledTimes(1);
    expect(input).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
    expect((await app.fetch(accountRequest(path, 'GET', undefined, 'bob'), env)).status).toBe(404);
    expect(match).toHaveBeenCalledTimes(2);
    db.raw.prepare("UPDATE estate_assets SET delete_requested_at=? WHERE id='a1'").run(ts);
    expect((await app.fetch(accountRequest(path), env)).status).toBe(404);
    expect(match).toHaveBeenCalledTimes(2);

    db.raw.prepare("UPDATE estate_assets SET delete_requested_at=NULL,digest='changed' WHERE id='a1'").run();
    match.mockRejectedValueOnce(new Error('Cache unavailable'));
    put.mockRejectedValueOnce(new Error('Cache unavailable'));
    const uncached = await app.fetch(accountRequest(path), env);
    expect(await uncached.text()).toBe('small WebP');

    output.mockResolvedValueOnce({ contentType: () => 'image/webp', response: () => new Response(new Uint8Array(512 * 1024 + 1)) });
    expect((await app.fetch(accountRequest(path), env)).status).toBe(503);
    expect(get).toHaveBeenCalledTimes(3);
    expect(put).toHaveBeenCalledTimes(2);
  });

  it('checks the current non-archived CRM property before property-file access or mutation',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Archived property',status:'archived',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES('a1','org-a','p1','photo','photo.jpg','image/jpeg','asset-key',8,'digest','alice',?)").run(ts);
    const get=vi.fn(),put=vi.fn(),del=vi.fn();env.FILES={get,put,delete:del} as unknown as R2Bucket;
    env.ESTATE_IMAGES={input:vi.fn()} as unknown as ImagesBinding;
    const base='/api/estate-agents/properties/p1/assets/a1';
    expect((await app.fetch(accountRequest(`${base}/thumbnail`),env)).status).toBe(409);
    expect((await app.fetch(accountRequest(base),env)).status).toBe(409);
    expect((await app.fetch(accountRequest(base,'DELETE'),env)).status).toBe(409);
    const uploadRequest=baseAccountRequest('/api/estate-agents/properties/p1/assets','POST');
    const headers=new Headers(uploadRequest.headers);headers.set('content-type','application/pdf');headers.set('x-filename','details.pdf');headers.set('x-asset-kind','particulars');headers.set('x-idempotency-key',crypto.randomUUID());
    expect((await app.fetch(new Request(uploadRequest.url,{method:'POST',headers,body:'%PDF-1.7 fixture'}),env)).status).toBe(409);
    expect((await app.fetch(accountRequest('/api/estate-agents/properties/p1/assistant','POST',{message:'Read this',idempotencyKey:'archived-assistant'}),env)).status).toBe(409);
    expect(get).not.toHaveBeenCalled();expect(put).not.toHaveBeenCalled();expect(del).not.toHaveBeenCalled();
    env.CRM=undefined;
    expect((await app.fetch(accountRequest(base),env)).status).toBe(503);expect(get).not.toHaveBeenCalled();
  });

  it('rejects malformed encoded property asset filenames', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    seedProperty(env, { id: 'p1', address: 'Filename validation home' });
    const template = baseAccountRequest('/api/estate-agents/properties/p1/assets', 'POST');
    const headers = new Headers(template.headers);
    headers.set('content-type', 'application/pdf');
    headers.set('x-filename', '%E0%A4%A');
    headers.set('x-asset-kind', 'particulars');
    headers.set('x-idempotency-key', crypto.randomUUID());
    const response = await app.fetch(new Request(template.url, {
      method: 'POST', headers, body: '%PDF-1.7 fixture',
    }), env);
    expect(response.status).toBe(400);
  });

  it('accepts XML comments before a valid SVG asset', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    seedProperty(env, { id: 'p1', address: 'SVG comment home' });
    const put = vi.fn();
    (env as unknown as { FILES: { put: typeof put; delete: ReturnType<typeof vi.fn> } }).FILES = { put, delete: vi.fn() };
    const template = baseAccountRequest('/api/estate-agents/properties/p1/assets', 'POST');
    const headers = new Headers(template.headers);
    headers.set('content-type', 'image/svg+xml');
    headers.set('x-filename', 'logo.svg');
    headers.set('x-asset-kind', 'particulars');
    headers.set('x-idempotency-key', crypto.randomUUID());
    const response = await app.fetch(new Request(template.url, {
      method: 'POST', headers,
      body: '<!-- Exported logo --><svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
    }), env);
    expect(response.status).toBe(201);
    expect(put).toHaveBeenCalledOnce();
  });

  it('bounds and validates JSON commands without rejecting a normal command',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn();
    seedProperty(env,{id:'p1',address:'Bounded request home',created_at:ts,updated_at:ts});
    env.ESTATE_JOBS={getByName:()=>({enqueue})} as unknown as typeof env.ESTATE_JOBS;
    const template=accountRequest('/api/estate-agents/properties/p1/assistant','POST',{message:'placeholder',idempotencyKey:'bounded-command'});
    const headers=new Headers(template.headers);headers.set('content-type','text/plain');
    const oversized=JSON.stringify({message:'question',padding:'x'.repeat(1024*1024),idempotencyKey:'bounded-command'});
    expect((await app.fetch(new Request(template.url,{method:'POST',headers,body:oversized}),env)).status).toBe(413);
    expect((await app.fetch(new Request(template.url,{method:'POST',headers,body:'{"message":'}),env)).status).toBe(400);
    const normal=await app.fetch(accountRequest('/api/estate-agents/properties/p1/assistant','POST',{message:'Summarise this home',idempotencyKey:'bounded-normal'}),env);
    expect(normal.status).toBe(202);
    expect(db.raw.prepare('SELECT COUNT(*) count FROM estate_property_messages').get()).toEqual({count:1});
    expect(db.raw.prepare('SELECT COUNT(*) count FROM estate_jobs').get()).toEqual({count:1});
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it('keeps property file uploads on their separate file-size limit',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),put=vi.fn();
    seedProperty(env,{id:'p1',address:'Large upload home',created_at:ts,updated_at:ts});
    (env as unknown as {FILES:{put:typeof put;delete:ReturnType<typeof vi.fn>}}).FILES={put,delete:vi.fn()};
    const bytes=new Uint8Array(256*1024+1);bytes.set(new TextEncoder().encode('%PDF-1.7\n'));
    const template=baseAccountRequest('/api/estate-agents/properties/p1/assets','POST'),headers=new Headers(template.headers);
    headers.set('content-type','application/pdf');headers.set('x-filename','details.pdf');headers.set('x-asset-kind','particulars');headers.set('x-idempotency-key',crypto.randomUUID());
    const response=await app.fetch(new Request(template.url,{method:'POST',headers,body:bytes}),env);
    expect(response.status).toBe(201);expect(put).toHaveBeenCalledOnce();expect((put.mock.calls[0]![1] as Uint8Array).length).toBe(bytes.length);
  });

  it('records confirmed facts with their source provenance',async()=>{
    const {env,db}=await environment();await enableDirect(db);
    const created=await app.fetch(accountRequest('/api/estate-agents/properties','POST',{address:'2 Main Street, Cork',marketingType:'sale',facts:{}},'alice'),env);
    const property=(await created.json() as any).property;
    const facts={bedrooms:{value:3,status:'confirmed',sourceAssetId:'particulars-1',page:2,sourceText:'Three bedrooms'}};
    const confirmed=await app.fetch(accountRequest(`/api/estate-agents/properties/${property.id}/facts/confirm`,'POST',{revision:1,facts}),env);
    expect(confirmed.status).toBe(200);expect((await confirmed.json() as any).property).toMatchObject({facts,factsStatus:'confirmed',status:'facts_confirmed',revision:2});
  });

  it('preserves confirmed facts when a PATCH does not send facts',async()=>{
    const {env,db}=await environment();await enableDirect(db);
    const created=await app.fetch(accountRequest('/api/estate-agents/properties','POST',{address:'3 Main Street, Cork',marketingType:'sale'}),env);
    const {property}=await created.json() as any;
    const path=`/api/estate-agents/properties/${property.id}`;
    const facts={bedrooms:{value:3,status:'confirmed',sourceAssetId:'particulars-1',page:2,sourceText:'Three bedrooms'}};
    expect((await app.fetch(accountRequest(`${path}/facts/confirm`,'POST',{revision:1,facts}),env)).status).toBe(200);
    const original=env.CRM!.fetch.bind(env.CRM);let sentChanges:Record<string,unknown>|undefined;
    env.CRM={fetch:async(request:Request)=>{if(new URL(request.url).pathname.endsWith('property.marketing.update'))sentChanges=((await request.clone().json()) as any).input.changes;return original(request);}} as unknown as Fetcher;
    const patched=await app.fetch(accountRequest(path,'PATCH',{revision:2}),env);
    expect(patched.status).toBe(200);
    expect(sentChanges).toBeDefined();expect(sentChanges).not.toHaveProperty('facts');
    expect((await patched.json() as any).property).toMatchObject({facts,factsStatus:'confirmed',status:'facts_confirmed',revision:3});
  });

  it.each([{address:'9 Main Street, Cork'},{price:950000},{priceQualifier:'Guide price'},{bedrooms:3},{bathrooms:2}])('requires reconfirmation after editing %o',async change=>{
    const {env,db}=await environment();await enableDirect(db);
    const created=await app.fetch(accountRequest('/api/estate-agents/properties','POST',{address:'2 Main Street, Cork',marketingType:'sale',price:100000,bedrooms:2,bathrooms:1}),env);
    const {property}=await created.json() as any;
    const path=`/api/estate-agents/properties/${property.id}`;
    const confirmed=await app.fetch(accountRequest(`${path}/facts/confirm`,'POST',{revision:1,facts:{}}),env);
    expect(confirmed.status).toBe(200);
    const changed=await app.fetch(accountRequest(path,'PATCH',{revision:2,...change}),env);
    expect(changed.status).toBe(200);
    expect((await changed.json() as any).property).toMatchObject({...change,revision:3,factsStatus:'unconfirmed',status:'draft'});
    expect((await app.fetch(accountRequest(`${path}/campaigns`,'POST',{revision:3}),env)).status).toBe(409);
  });

  it('rehydrates scoped active jobs and only the latest failed attempt',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Visible jobs',created_at:ts,updated_at:ts});seedProperty(env,{id:'p2',address:'Other property',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'draft','alice',?)").run(ts);
    const insertCampaign=db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES(?,?,?,'b1',1,1,'generating','alice',?,'alice',?)");insertCampaign.run('c1','org-a','p1',ts,ts);insertCampaign.run('c2','org-a','p2',ts,ts);
    const insertJob=db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,attempts,snapshot_json,result_json,error,created_at,started_at,finished_at,updated_at) VALUES(?, 'org-a','alice',?,?,?,?,?,?,?, ?,?,?,?)");
    insertJob.run('extract-old','property_extraction','p1','failed',1,'{}',null,'old failure',ts,null,ts,ts);
    insertJob.run('extract-new','property_extraction','p1','failed',2,'{}',null,'new failure',ts+1,ts+1,ts+1,ts+1);
    insertJob.run('assistant-active','property_assistant','p1','running',1,'{}',null,null,ts+2,ts+2,null,ts+2);
    insertJob.run('campaign-active','campaign_render','c1','retry',2,'{}',null,'temporary',ts+3,ts+3,null,ts+3);
    insertJob.run('campaign-other','campaign_render','c2','running',1,'{}',null,null,ts+4,ts+4,null,ts+4);
    insertJob.run('brand-failed-old','brand_analysis','b1','failed',1,'{}',null,'old brand failure',ts,null,ts,ts);
    insertJob.run('brand-failed-new','brand_analysis','b1','failed',2,'{}',null,'new brand failure',ts+1,ts+1,ts+1,ts+1);
    insertJob.run('brand-active','brand_analysis','b1','queued',0,'{}',null,null,ts+2,null,null,ts+2);
    insertJob.run('brand-done','brand_analysis','b1','succeeded',1,'{}','{}',null,ts+3,ts+3,ts+3,ts+3);

    const propertyResponse=await app.fetch(accountRequest('/api/estate-agents/properties/p1'),env),propertyBody=await propertyResponse.json() as any;
    expect(propertyBody.jobs.map((job:any)=>job.id)).toEqual(['campaign-active','assistant-active','extract-new']);
    expect(propertyBody.jobs[0]).toEqual({id:'campaign-active',type:'campaign_render',targetId:'c1',status:'retry',attempts:2,error:'temporary',result:null,createdAt:ts+3,startedAt:ts+3,finishedAt:null});
    const brandResponse=await app.fetch(accountRequest('/api/estate-agents/brand'),env),brandBody=await brandResponse.json() as any;
    expect(brandBody.jobs.map((job:any)=>job.id)).toEqual(['brand-active']);
    expect(brandBody.jobs.some((job:any)=>['brand-failed-old','brand-done'].includes(job.id))).toBe(false);
  });

  it('lets agency members download source assets without exposing them to another agency',async()=>{
    const {env,db}=await environment();await enableDirect(db);await enableDirect(db,'org-b','bob');const ts=now();
    seedProperty(env,{id:'p1',address:'Source document home',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at,deleted_at,is_generated) VALUES('a1','org-a','p1',NULL,'particulars','details.pdf','application/pdf','source-key',3,'digest','alice',?,NULL,0)").run(ts);
    (env as any).FILES={get:vi.fn(async()=>({body:new Blob(['pdf']).stream()}))};
    const details=await app.fetch(accountRequest('/api/estate-agents/properties/p1'),env),asset=(await details.json() as any).assets[0];
    expect(asset.downloadUrl).toBe('/api/estate-agents/properties/p1/assets/a1');
    const own=await app.fetch(accountRequest(asset.downloadUrl),env);expect(own.status).toBe(200);expect(own.headers.get('content-disposition')).toContain('details.pdf');expect(own.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await app.fetch(accountRequest(asset.downloadUrl,'GET',undefined,'bob'),env)).status).toBe(404);
  });

  it('keeps a pending deletion metered and retries it during maintenance',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Source document home',created_at:ts,updated_at:ts});
    const insert=db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES(?,'org-a','p1','particulars','details.pdf','application/pdf',?,?,'digest','alice',?)");
    insert.run('a1','source-key',3,ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('old-extraction','org-a','alice','property_extraction','p1','failed',?,?,?)").run(JSON.stringify({assetIds:['a1']}),ts,ts);
    const deleteObject=vi.fn().mockRejectedValueOnce(new Error('R2 unavailable')).mockResolvedValue(undefined);
    const getObject=vi.fn();
    (env as any).FILES={get:getObject,delete:deleteObject};
    const path='/api/estate-agents/properties/p1/assets/a1';
    const response=await app.fetch(accountRequest(path,'DELETE'),env);
    expect(response.status).toBe(202);expect(await response.json()).toEqual({ok:true,pending:true});
    expect((await app.fetch(accountRequest(path,'DELETE'),env)).status).toBe(202);
    expect((await app.fetch(accountRequest(path),env)).status).toBe(404);expect(getObject).not.toHaveBeenCalled();
    expect((await app.fetch(accountRequest('/api/estate-agents/jobs/old-extraction/retry','POST',{}),env)).status).toBe(409);
    expect(()=>insert.run('a2','second-key',1073741822,ts)).toThrow('Agency property storage limit reached');

    await processEstateJobs(env);
    expect(deleteObject.mock.calls).toEqual([['source-key'],['source-key']]);
    expect(db.raw.prepare("SELECT deleted_at FROM estate_assets WHERE id='a1'").get()).toEqual({deleted_at:expect.any(Number)});
    expect(()=>insert.run('a2','second-key',1073741822,ts)).not.toThrow();
  });

  it('rotates failed cleanup records so later deletions are not starved',async()=>{
    const clock=vi.spyOn(Date,'now').mockReturnValue(0);
    const {env,db}=await environment();const ts=now();
    seedProperty(env,{id:'p1',address:'Cleanup queue home',created_at:ts,updated_at:ts});
    const insertAsset=db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at,delete_requested_at) VALUES(?,'org-a','p1','particulars',?,'application/pdf',?,1,'digest','alice',?,?)");
    const insertOrphan=db.raw.prepare("INSERT INTO estate_storage_deletions(storage_key,organisation_id,bytes,created_at) VALUES(?,'org-a',1,?)");
    for(let index=0;index<=100;index+=1){
      const suffix=String(index).padStart(3,'0'),priority=index===100?2:1;
      insertAsset.run(`pending-${suffix}`,`pending-${suffix}.pdf`,`pending-key-${suffix}`,ts,priority);
      insertOrphan.run(`orphan-key-${suffix}`,priority);
    }
    const deleteObject=vi.fn(async(key:string)=>{if(!key.endsWith('-100'))throw new Error('Permanent R2 failure');});
    (env as unknown as {FILES:{delete:typeof deleteObject}}).FILES={delete:deleteObject};

    await processEstateJobs(env);
    expect(db.raw.prepare("SELECT deleted_at FROM estate_assets WHERE id='pending-100'").get()).toEqual({deleted_at:null});
    expect(db.raw.prepare("SELECT storage_key FROM estate_storage_deletions WHERE storage_key='orphan-key-100'").get()).toEqual({storage_key:'orphan-key-100'});

    clock.mockReturnValue(3_600_000);
    await processEstateJobs(env);
    expect(db.raw.prepare("SELECT deleted_at FROM estate_assets WHERE id='pending-100'").get()).toEqual({deleted_at:expect.any(Number)});
    expect(db.raw.prepare("SELECT storage_key FROM estate_storage_deletions WHERE storage_key='orphan-key-100'").get()).toBeUndefined();
    expect(deleteObject.mock.calls.filter(([key])=>key==='pending-key-100')).toHaveLength(1);
    expect(deleteObject.mock.calls.filter(([key])=>key==='orphan-key-100')).toHaveLength(1);
    expect(db.raw.prepare("SELECT delete_requested_at FROM estate_assets WHERE id='pending-000'").get()).toEqual({delete_requested_at:1});
    expect(db.raw.prepare("SELECT created_at FROM estate_storage_deletions WHERE storage_key='orphan-key-000'").get()).toEqual({created_at:1});
    clock.mockRestore();
  });

  it('does not tombstone an asset that a concurrently submitted job snapshots',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Deletion race',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES('a1','org-a','p1','particulars','details.pdf','application/pdf','source-key',3,'digest','alice',?)").run(ts);
    let signalReached!:()=>void,release!:()=>void;
    const reached=new Promise<void>(resolve=>{signalReached=resolve;}),paused=new Promise<void>(resolve=>{release=resolve;}),prepare=env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB,'prepare').mockImplementation(query=>{
      const statement=prepare(query);
      if(!query.includes('UPDATE estate_assets SET delete_requested_at'))return statement;
      return {...statement,bind:(...bindings:unknown[])=>{const bound=statement.bind(...bindings);return{...bound,first:async<T>()=>{signalReached();await paused;return bound.first<T>();}};}} as D1PreparedStatement;
    });
    const deleting=app.fetch(accountRequest('/api/estate-agents/properties/p1/assets/a1','DELETE'),env);
    await reached;
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('racing-job','org-a','alice','property_assistant','p1','queued',?,?,?)").run(JSON.stringify({property:{revision:1},assetIds:['a1']}),ts,ts);
    release();
    const response=await deleting;
    expect(response.status).toBe(409);
    expect(db.raw.prepare("SELECT delete_requested_at FROM estate_assets WHERE id='a1'").get()).toEqual({delete_requested_at:null});
    expect(db.raw.prepare("SELECT status FROM estate_jobs WHERE id='racing-job'").get()).toEqual({status:'queued'});
  });

  it('keeps repeated deletion idempotent when another request wins the tombstone race',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),deleteObject=vi.fn();
    seedProperty(env,{id:'p1',address:'Deletion race',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES('a1','org-a','p1','particulars','details.pdf','application/pdf','source-key',3,'digest','alice',?)").run(ts);
    (env as unknown as {FILES:{delete:typeof deleteObject}}).FILES.delete=deleteObject;
    const prepare=env.DB.prepare.bind(env.DB);let raced=false;
    vi.spyOn(env.DB,'prepare').mockImplementation(query=>{
      const statement=prepare(query);
      if(!query.includes('UPDATE estate_assets SET delete_requested_at'))return statement;
      return{...statement,bind:(...bindings:unknown[])=>{const bound=statement.bind(...bindings);return{...bound,first:async<T>()=>{
        if(!raced){raced=true;db.raw.prepare("UPDATE estate_assets SET delete_requested_at=? WHERE id='a1'").run(ts-1);}
        return bound.first<T>();
      }};}} as D1PreparedStatement;
    });
    const response=await app.fetch(accountRequest('/api/estate-agents/properties/p1/assets/a1','DELETE'),env);
    expect(response.status).toBe(202);expect(await response.json()).toEqual({ok:true,pending:true});expect(deleteObject).not.toHaveBeenCalled();
  });

  it('rejects property assets as brand-analysis sources',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),assetId=crypto.randomUUID();
    seedProperty(env,{id:'p1',address:'Not a brand source',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES(?,'org-a','p1','particulars','details.pdf','application/pdf','property-source',3,'digest','alice',?)").run(assetId,ts);
    const response=await app.fetch(accountRequest('/api/estate-agents/brand/analyse','POST',{assetIds:[assetId],idempotencyKey:'wrong-owner'}),env);
    expect(response.status).toBe(400);
    expect(db.raw.prepare('SELECT id FROM estate_jobs').all()).toEqual([]);
  });

  it('chunks maximum campaign input inventories below the D1 bind limit',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),sourceIds=Array.from({length:100},(_,index)=>`brand-${index}`);
    seedProperty(env,{id:'p1',address:'Large brand inventory',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,source_asset_ids,created_by,created_at) VALUES('b1','org-a',1,'active',?,'alice',?)").run(JSON.stringify(sourceIds),ts);
    const insert=db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES(?,'org-a','b1','logo',?,'image/png',?,1,'digest','alice',?)");
    sourceIds.forEach((id,index)=>insert.run(id,`logo-${index}.png`,`brand-key-${index}`,ts));
    let maximumBindings=0;const prepare=env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB,'prepare').mockImplementation(query=>{const statement=prepare(query);return{...statement,bind:(...bindings:unknown[])=>{maximumBindings=Math.max(maximumBindings,bindings.length);return statement.bind(...bindings);}} as D1PreparedStatement;});
    await expect(estateCampaignInputBudget(env,'org-a','p1','b1')).resolves.toEqual({maxFiles:100,maxBytes:20*1024*1024,requiredBrandFiles:100,requiredBrandBytes:100,allPropertyFiles:0,allPropertyBytes:0,optimisablePhotoBytes:0,nonOptimisableBytes:100,photoOptimisationAvailable:false,selectionRequired:false});
    expect(maximumBindings).toBeLessThanOrEqual(100);
  });

  it('disables the feature without deleting agency data',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Preserved',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('brand-pending','org-a',1,'analysing','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('brand-active','org-a',2,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('campaign-pending','org-a','p1','brand-active',1,1,'generating','alice',?,'alice',?)").run(ts,ts);
    const insert=db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES(?,?,?,?,?,'queued','{}',?,?)");insert.run('brand-job','org-a','alice','brand_analysis','brand-pending',ts,ts);insert.run('campaign-job','org-a','alice','campaign_render','campaign-pending',ts,ts);db.raw.prepare("UPDATE estate_brand_versions SET analysis_job_id='brand-job' WHERE id='brand-pending'").run();
    const cancel=vi.fn().mockRejectedValue(new Error('container already stopped'));(env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({cancel}))};
    const disabled=await app.fetch(accountRequest('/api/estate-agents/disable','POST',{}),env);
    expect(disabled.status).toBe(200);expect(await disabled.json()).toEqual({enabled:false,preserved:true});
    expect(propertyStore(env).get('p1')?.address).toBe('Preserved');
    expect(db.raw.prepare("SELECT status FROM estate_brand_versions WHERE id='brand-pending'").get()).toEqual({status:'failed'});expect(db.raw.prepare("SELECT status FROM estate_campaigns WHERE id='campaign-pending'").get()).toEqual({status:'failed'});
    expect(db.raw.prepare("SELECT id,status FROM estate_jobs ORDER BY id").all()).toEqual([{id:'brand-job',status:'cancelled'},{id:'campaign-job',status:'cancelled'}]);expect(cancel).toHaveBeenCalledTimes(2);
  });

  it('rolls back a campaign if Estate was disabled after its inputs were read',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn();
    (env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    seedProperty(env,{id:'p1',address:'Racy home',facts_status:'confirmed',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    let signalReached!:()=>void,release!:()=>void;
    const reached=new Promise<void>(resolve=>{signalReached=resolve;}),paused=new Promise<void>(resolve=>{release=resolve;}),prepare=env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB,'prepare').mockImplementation(query=>{
      const statement=prepare(query);
      if(!query.startsWith('SELECT id,bytes,kind,content_type FROM estate_assets WHERE organisation_id=? AND property_id=?'))return statement;
      return {...statement,bind:(...bindings:unknown[])=>{
        const bound=statement.bind(...bindings);
        return {...bound,all:async()=>{const rows=await bound.all();signalReached();await paused;return rows;}};
      }} as D1PreparedStatement;
    });
    const submitting=app.fetch(accountRequest('/api/estate-agents/properties/p1/campaigns','POST',{revision:1}),env);
    try {
      await Promise.race([reached,Promise.resolve(submitting).then(()=>{throw new Error('Generation did not reach asset selection');})]);
      expect((await app.fetch(accountRequest('/api/estate-agents/disable','POST',{}),env)).status).toBe(200);
    } finally { release(); }
    expect((await submitting).status).toBe(409);
    expect(db.raw.prepare('SELECT id FROM estate_campaigns').all()).toEqual([]);
    expect(db.raw.prepare('SELECT id FROM estate_jobs').all()).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('commits job and campaign cancellation before a failing container RPC',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Cancelled campaign',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'generating','alice',?,'alice',?)").run(ts,ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-cancel','org-a','alice','campaign_render','c1','queued','{}',?,?)").run(ts,ts);
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({cancel:vi.fn().mockRejectedValue(new Error('container unavailable'))}))};
    const response=await app.fetch(accountRequest('/api/estate-agents/jobs/job-cancel/cancel','POST',{}),env);
    expect(response.status).toBe(200);expect(await response.json()).toEqual({cancelled:true});expect(db.raw.prepare("SELECT status FROM estate_jobs WHERE id='job-cancel'").get()).toEqual({status:'cancelled'});expect(db.raw.prepare("SELECT status FROM estate_campaigns WHERE id='c1'").get()).toEqual({status:'failed'});
  });

  it('recovers interrupted durable jobs and rearms queued work',async()=>{
    const {env,db}=await environment();await enableDirect(db);
    const old=now()-2000;
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,attempts,snapshot_json,created_at,started_at,updated_at) VALUES('job-a','org-a','alice','property_assistant','p','running',1,'{}',?,?,?)").run(old,old,old);
    const enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    await processEstateJobs(env);
    expect(db.raw.prepare("SELECT status FROM estate_jobs WHERE id='job-a'").get()).toEqual({status:'retry'});expect(enqueue).toHaveBeenCalledWith('job-a');
  });

  it('fails exhausted interrupted jobs and their transitional targets together',async()=>{
    const {env,db}=await environment();await enableDirect(db);const old=now()-2000,ts=now();
    seedProperty(env,{id:'p1',address:'Interrupted home',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('brand-running','org-a',1,'analysing','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('brand-active','org-a',2,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('campaign-running','org-a','p1','brand-active',1,1,'generating','alice',?,'alice',?)").run(ts,ts);
    const insert=db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,attempts,snapshot_json,created_at,started_at,updated_at) VALUES(?,?,? ,?,?, 'running',3,'{}',?,?,?)");
    insert.run('brand-job','org-a','alice','brand_analysis','brand-running',old,old,old);insert.run('campaign-job','org-a','alice','campaign_render','campaign-running',old,old,old);db.raw.prepare("UPDATE estate_brand_versions SET analysis_job_id='brand-job' WHERE id='brand-running'").run();
    (env as any).ESTATE_JOBS={getByName:vi.fn()};await processEstateJobs(env);
    expect(db.raw.prepare("SELECT status FROM estate_jobs WHERE id='brand-job'").get()).toEqual({status:'failed'});
    expect(db.raw.prepare("SELECT status FROM estate_jobs WHERE id='campaign-job'").get()).toEqual({status:'failed'});
    expect(db.raw.prepare("SELECT status FROM estate_brand_versions WHERE id='brand-running'").get()).toEqual({status:'failed'});
    expect(db.raw.prepare("SELECT status FROM estate_campaigns WHERE id='campaign-running'").get()).toEqual({status:'failed'});
  });

  it('returns one winning job for concurrent assistant, extraction and generation requests',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    seedProperty(env,{id:'p1',address:'Concurrent home',facts_status:'confirmed',revision:1,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at,deleted_at,is_generated) VALUES('a1','org-a','p1',NULL,'particulars','details.pdf','application/pdf','asset-key',100,'digest','alice',?,NULL,0)").run(ts);
    const pair=async(path:string,body:unknown)=>Promise.all([app.fetch(accountRequest(path,'POST',body),env),app.fetch(accountRequest(path,'POST',body),env)]);
    for(const [responses,label] of [
      [await pair('/api/estate-agents/properties/p1/assistant',{message:'Summarise the property',idempotencyKey:'assistant-concurrent'}),'assistant'],
      [await pair('/api/estate-agents/properties/p1/extract',{revision:1,idempotencyKey:'extract-concurrent'}),'extract'],
      [await pair('/api/estate-agents/properties/p1/campaigns',{revision:1,idempotencyKey:'campaign-concurrent'}),'campaign'],
    ] as const){expect(responses.map(response=>response.status),label).not.toContain(500);const bodies=await Promise.all(responses.map(response=>response.json() as Promise<any>));expect(bodies[0].job.id,label).toBe(bodies[1].job.id);}
  });

  it('enqueues an unconditional campaign job before any post-commit D1 read',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn();
    seedProperty(env,{id:'p1',address:'Post-commit read failure',facts_status:'confirmed',revision:1,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    (env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    const originalBatch=(env.DB as any).batch.bind(env.DB),originalPrepare=(env.DB as any).prepare.bind(env.DB);let committed=false,failed=false;
    (env.DB as any).batch=async(statements:any[])=>{const result=await originalBatch(statements);committed=true;return result;};
    (env.DB as any).prepare=(sql:string)=>{if(committed&&!failed&&/^\s*SELECT\b/u.test(sql)){failed=true;throw new Error('Transient post-commit D1 read failure');}return originalPrepare(sql);};
    const path='/api/estate-agents/properties/p1/campaigns',body={revision:1,idempotencyKey:'campaign-post-commit-read'},response=await app.fetch(accountRequest(path,'POST',body),env);
    expect(response.status).toBe(500);expect(enqueue).toHaveBeenCalledOnce();expect(failed).toBe(true);
    const persisted=db.raw.prepare("SELECT id,status FROM estate_jobs WHERE type='campaign_render'").get() as {id:string;status:string};expect(persisted.status).toBe('queued');
    const replay=await app.fetch(accountRequest(path,'POST',body),env),replayBody=await replay.json() as any;
    expect(replay.status).toBe(202);expect(replayBody.job).toEqual(persisted);expect(enqueue).toHaveBeenCalledOnce();
  });

  it('records campaign revision history atomically even if the response read fails',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn();
    seedProperty(env,{id:'p1',address:'Revision read failure',facts_status:'confirmed',revision:1,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'ready','alice',?,'alice',?)").run(ts,ts);
    (env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    const originalBatch=(env.DB as any).batch.bind(env.DB),originalPrepare=(env.DB as any).prepare.bind(env.DB);let committed=false,failed=false;
    (env.DB as any).batch=async(statements:any[])=>{const result=await originalBatch(statements);committed=true;return result;};
    (env.DB as any).prepare=(sql:string)=>{if(committed&&!failed&&/^\s*SELECT\b/u.test(sql)){failed=true;throw new Error('Transient post-commit D1 read failure');}return originalPrepare(sql);};
    const path='/api/estate-agents/campaigns/c1',body={revision:1,idempotencyKey:'revision-post-commit-read'};
    const first=await app.fetch(accountRequest(path,'PATCH',body),env);
    expect(first.status).toBe(500);expect(failed).toBe(true);expect(enqueue).toHaveBeenCalledOnce();
    const history=db.raw.prepare("SELECT target_id,metadata_json FROM estate_history WHERE action='campaign.revision_created'").all() as Array<{target_id:string;metadata_json:string}>;
    expect(history).toHaveLength(1);expect(JSON.parse(history[0]!.metadata_json)).toMatchObject({sourceCampaignId:'c1',brandVersionId:'b1',useActiveBrand:false});
    const replay=await app.fetch(accountRequest(path,'PATCH',body),env),result=await replay.json() as any;
    expect(replay.status).toBe(202);expect(result.campaign.id).toBe(history[0]!.target_id);expect(enqueue).toHaveBeenCalledOnce();
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_history WHERE action='campaign.revision_created'").get()).toEqual({count:1});
  });

  it('rolls back a campaign revision and job when its history insert fails',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn();
    seedProperty(env,{id:'p1',address:'Revision history failure',facts_status:'confirmed',revision:1,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'ready','alice',?,'alice',?)").run(ts,ts);
    (env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    db.raw.exec(`CREATE TRIGGER fail_history_insert BEFORE INSERT ON estate_history
      WHEN NEW.action='campaign.revision_created' BEGIN SELECT RAISE(ABORT,'simulated history insert failure'); END`);
    const response=await app.fetch(accountRequest('/api/estate-agents/campaigns/c1','PATCH',{revision:1,idempotencyKey:'revision-history-failure'}),env);
    expect(response.status).toBe(500);expect(enqueue).not.toHaveBeenCalled();
    expect(db.raw.prepare("SELECT id,status FROM estate_campaigns WHERE property_id='p1' ORDER BY version").all()).toEqual([{id:'c1',status:'ready'}]);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_jobs WHERE type='campaign_render'").get()).toEqual({count:0});
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_history WHERE action='campaign.revision_created'").get()).toEqual({count:0});
  });

  it('returns queued for a fresh job and persisted status only on replay',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Fast campaign render',facts_status:'confirmed',revision:1,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    const enqueue=vi.fn(async(jobId:string)=>{db.raw.prepare("UPDATE estate_jobs SET status='succeeded' WHERE id=?").run(jobId);});
    (env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    const path='/api/estate-agents/properties/p1/campaigns',body={revision:1,idempotencyKey:'campaign-fast-runner'};
    const fresh=await app.fetch(accountRequest(path,'POST',body),env),freshBody=await fresh.json() as any;
    expect(fresh.status).toBe(202);expect(freshBody.job.status).toBe('queued');expect(enqueue).toHaveBeenCalledOnce();
    const replay=await app.fetch(accountRequest(path,'POST',body),env),replayBody=await replay.json() as any;
    expect(replay.status).toBe(200);expect(replayBody.job).toEqual({id:freshBody.job.id,status:'succeeded'});expect(enqueue).toHaveBeenCalledOnce();
  });

  it('rejects account inputs that the isolated runtime cannot render',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Contract home',created_at:ts,updated_at:ts});
    const assistant=await app.fetch(accountRequest('/api/estate-agents/properties/p1/assistant','POST',{message:'x'.repeat(4001),idempotencyKey:'assistant-too-long'}),env);
    expect(assistant.status).toBe(400);
    const campaign=await app.fetch(accountRequest('/api/estate-agents/campaigns/missing','PATCH',{revision:1,content:{headline:'',description:'Description',features:[],socialCaptions:['Caption'],approvalEmail:'Email'},idempotencyKey:'invalid-copy'}),env);
    expect(campaign.status).toBe(400);
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_jobs').get()).toEqual({count:0});
  });

  it('completes a durable property assistant job and persists its scoped reply',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Assistant home',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-a','org-a','alice','property_assistant','p1','queued',?,?,?)").run(JSON.stringify({property:{revision:1},assetIds:[]}),ts,ts);
    const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()};
    const cancel=vi.fn(),run=vi.fn(async()=>({result:{answer:'The confirmed property details are ready for review.'},files:[]}));
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run,cancel}))};
    const job=estateJob({storage} as any,env as any);await job.enqueue('job-a');await job.alarm();
    expect(db.raw.prepare("SELECT status FROM estate_jobs WHERE id='job-a'").get()).toEqual({status:'succeeded'});
    expect(db.raw.prepare("SELECT role,content FROM estate_property_messages WHERE job_id='job-a'").get()).toEqual({role:'assistant',content:'The confirmed property details are ready for review.'});expect(cancel).toHaveBeenCalled();
  });

  it('holds the agency slot through teardown while another agency can run', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    await enableDirect(db, 'org-b', 'bob');
    const insert = db.raw.prepare(`INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,attempts,snapshot_json,created_at,updated_at)
      VALUES(?,?,?,'property_assistant',?,?,?,?,?,?)`);
    const timestamp = now(), snapshot = JSON.stringify({ property: { revision: 1 }, assetIds: [] });
    seedProperty(env, { id: 'p1', address: 'Agency A' });
    seedProperty(env, { id: 'p2', organisation_id: 'org-b', address: 'Agency B' });
    insert.run('first', 'org-a', 'alice', 'p1', 'queued', 0, snapshot, timestamp, timestamp);
    insert.run('retry', 'org-a', 'alice', 'p1', 'retry', 1, snapshot, timestamp, timestamp);
    insert.run('other', 'org-b', 'bob', 'p2', 'queued', 0, snapshot, timestamp, timestamp);

    const cleanup = deferred();
    const cleaning = deferred();
    const run = vi.fn(async (id: string) => ({ result: { answer: `Property details for ${id}` }, files: [] }));
    (env as any).ESTATE_CONTAINERS = { getByName: (id: string) => ({ run, cancel: () => {
      if (id !== 'first') return Promise.resolve();
      cleaning.resolve();
      return cleanup.promise;
    } }) };
    const makeJob = (id: string) => {
      const setAlarm = vi.fn();
      const storage = { get: (key: string) => Promise.resolve(key === 'jobId' ? id : undefined), setAlarm };
      return { job: estateJob({ storage } as unknown as DurableObjectState, env), setAlarm };
    };
    const first = makeJob('first'), retry = makeJob('retry'), other = makeJob('other');
    const running = first.job.alarm();
    await cleaning.promise;
    try {
      expect(db.raw.prepare("SELECT status FROM estate_jobs WHERE id='first'").get()).toEqual({ status: 'succeeded' });
      await Promise.all([retry.job.alarm(), other.job.alarm()]);
      expect(db.raw.prepare("SELECT status,attempts FROM estate_jobs WHERE id='retry'").get()).toEqual({ status: 'retry', attempts: 1 });
      expect(retry.setAlarm).toHaveBeenCalledOnce();
      expect(db.raw.prepare("SELECT status,attempts FROM estate_jobs WHERE id='other'").get()).toEqual({ status: 'succeeded', attempts: 1 });
      expect(run.mock.calls.map(([id]) => id)).toEqual(['first', 'other']);
    } finally {
      cleanup.resolve();
      await running;
    }
    await retry.job.alarm();
    expect(db.raw.prepare("SELECT status,attempts FROM estate_jobs WHERE id='retry'").get()).toEqual({ status: 'succeeded', attempts: 2 });
  });

  it('reclaims a lost agency lease only after successful teardown', async () => {
    const { env } = await environment();
    const name = 'estate-job-agency:org-a';
    const values = new Map<string, unknown>(), setAlarm = vi.fn();
    const storage = withSerialTransactions({
      get: (key: string) => Promise.resolve(values.get(key)),
      put: (key: string, value: unknown) => Promise.resolve(void values.set(key, value)),
      delete: (key: string) => Promise.resolve(values.delete(key)),
      setAlarm, deleteAlarm: vi.fn(),
    });
    const instance = new EstateJob({ id: { name }, storage } as unknown as DurableObjectState, env);
    const cancel = vi.fn().mockRejectedValueOnce(new Error('Container teardown unavailable')).mockResolvedValue(undefined);
    (env as any).ESTATE_CONTAINERS = { getByName: () => ({ cancel }) };
    const [lease, waiting] = await Promise.all([
      instance.acquireEstateJobLease('old-job'), instance.acquireEstateJobLease('waiting-job'),
    ]);
    if (!lease) throw new Error('Expected the first agency lease');
    expect(waiting).toBeNull();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(lease.deadline + 60_000);
    try {
      await expect(instance.alarm()).rejects.toThrow('Container teardown unavailable');
      await instance.releaseEstateJobLease(lease.token);
      expect(await instance.acquireEstateJobLease('next-job')).toBeNull();
      await instance.alarm();
      const next = await instance.acquireEstateJobLease('next-job');
      expect(next?.jobId).toBe('next-job');
      await instance.releaseEstateJobLease(lease.token);
      expect(await instance.acquireEstateJobLease('third-job')).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it('atomically bounds the ordinary backlog, and replays accepted requests at capacity', async () => {
    const { env, db } = await environment();
    await enableDirect(db);
    await enableDirect(db, 'org-b', 'bob');
    seedProperty(env, { id: 'p1', address: 'Agency A' });
    seedProperty(env, { id: 'p2', organisation_id: 'org-b', address: 'Agency B' });
    const enqueue = vi.fn();
    (env as any).ESTATE_JOBS = { getByName: () => ({ enqueue }) };
    const insert = db.raw.prepare(`INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at)
      VALUES(?,'org-a','alice',?,'p1','queued',?,?,?)`);
    for (let index = 0; index < 19; index += 1) insert.run(`pending-${String(index)}`, 'property_assistant', '{}', now(), now());
    insert.run('video', 'campaign_render', '{"mode":"social_video"}', now(), now());
    insert.run('voice', 'property_transcription', '{}', now(), now());
    const submit = (idempotencyKey: string, user = 'alice', id = 'p1') => Promise.resolve(app.fetch(accountRequest(
      `/api/estate-agents/properties/${id}/assistant`, 'POST', { message: 'Check details', idempotencyKey }, user,
    ), env));
    const keys = ['assistant-key-one', 'assistant-key-two'];
    const responses = await Promise.all(keys.map(key => submit(key)));
    expect(responses.map(response => response.status).sort()).toEqual([202, 429]);
    const accepted = keys[responses.findIndex(response => response.status === 202)]!;
    expect((await submit(accepted)).status).toBe(202);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_property_messages WHERE organisation_id='org-a'").get()).toEqual({ count: 1 });
    expect(enqueue).toHaveBeenCalledOnce();
    expect((await submit('assistant-agency-b', 'bob', 'p2')).status).toBe(202);
    db.raw.prepare("UPDATE estate_jobs SET status='cancelled' WHERE id='pending-0'").run();
    expect((await submit('assistant-key-three')).status).toBe(202);
  });

  it('upgrades a persisted pre-rename brochure task when the reconciler re-enqueues it',async()=>{
    const {env}=await environment();
    const values=new Map<string,unknown>([
      ['jobId','brochure-job'],
      ['task',{kind:'crm_brochure',agencyId:'org-a',jobId:'brochure-job'}],
    ]);
    const storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()};
    const job=estateJob({storage} as any,env as any);
    await job.enqueueCrm('org-a','brochure-job');
    expect(values.get('task')).toEqual({kind:'dsh_brochure',agencyId:'org-a',jobId:'brochure-job'});
    expect(storage.setAlarm).toHaveBeenCalledOnce();
    await expect(job.enqueueCrm('org-b','brochure-job')).rejects.toThrow('Job identity mismatch');
  });

  it('runs and upgrades a persisted pre-rename brochure alarm',async()=>{
    const {env}=await environment();
    const values=new Map<string,unknown>([
      ['jobId','missing-brochure-job'],
      ['task',{kind:'crm_brochure',agencyId:'org-a',jobId:'missing-brochure-job'}],
    ]);
    const storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()};
    const job=estateJob({storage} as any,env as any);
    await job.alarm();
    expect(values.get('task')).toEqual({kind:'dsh_brochure',agencyId:'org-a',jobId:'missing-brochure-job'});
    expect(storage.setAlarm).not.toHaveBeenCalled();
  });

  it('does not report extraction success when a user edit wins the revision race',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Original address',revision:1,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('extract-job','org-a','alice','property_extraction','p1','queued',?, ?,?)").run(JSON.stringify({property:{revision:1},assetIds:[]}),ts,ts);
    const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()};
    const result={suggestions:[{field:'bedrooms',value:3,sourceAssetId:'source',page:1,sourceText:'Three bedrooms',confidence:.9}],conflicts:[]};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run:async()=>{const row=propertyStore(env).get('p1')!;mutateProperty(env,'p1',{address:'Edited address',revision:row.revision+1});return{result,files:[]};},cancel:vi.fn()}))};
    const job=estateJob({storage} as any,env as any);await job.enqueue('extract-job');await job.alarm();
    expect(db.raw.prepare("SELECT status FROM estate_jobs WHERE id='extract-job'").get()).toEqual({status:'failed'});
    expect(propertyStore(env).get('p1')).toMatchObject({revision:2,address:'Edited address',fact_suggestions_json:'[]',fact_suggestions_job_id:null});
  });

  it('persists a scan evidence notice without treating it as a factual conflict',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Scan evidence home',facts_status:'confirmed',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('extract-scan','org-a','alice','property_extraction','p1','queued',?,?,?)").run(JSON.stringify({property:{revision:1},assetIds:[]}),ts,ts);
    const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()};
    const notice={field:'source_evidence',message:'This scan has no machine-readable text.',sourceAssetIds:['scan']};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run:async()=>({result:{suggestions:[],conflicts:[notice]},files:[]}),cancel:vi.fn()}))};
    const job=estateJob({storage} as any,env);await job.enqueue('extract-scan');await job.alarm();
    const details=await app.fetch(accountRequest('/api/estate-agents/properties/p1'),env);
    expect((await details.json() as any).property).toMatchObject({factsStatus:'confirmed',factConflicts:[notice]});
  });

  it('withholds an assistant reply when its property revision changes during the job',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Original address',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('stale-reply','org-a','alice','property_assistant','p1','queued',?,?,?)").run(JSON.stringify({property:{revision:1},assetIds:[]}),ts,ts);
    const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run:async()=>{
      const row=propertyStore(env).get('p1')!;mutateProperty(env,'p1',{address:'New address',revision:row.revision+1});
      return{result:{answer:'This reply uses the old address.'},files:[]};
    },cancel:vi.fn()}))};
    const job=estateJob({storage} as any,env);await job.enqueue('stale-reply');await job.alarm();
    expect(db.raw.prepare("SELECT status FROM estate_jobs WHERE id='stale-reply'").get()).toEqual({status:'failed'});
    expect(db.raw.prepare("SELECT role FROM estate_property_messages WHERE job_id='stale-reply'").all()).toEqual([]);
  });

  it('marks renderer-created brand previews as generated assets',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'analysing','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-a','org-a','alice','brand_analysis','b1','queued','{\"assetIds\":[]}',?,?)").run(ts,ts);
    db.raw.prepare("UPDATE estate_brand_versions SET analysis_job_id='job-a' WHERE id='b1'").run();
    const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()},uploaded=new Map<string,Uint8Array>();
    (env as any).FILES={get:vi.fn(),put:vi.fn(async(key:string,value:Uint8Array)=>{uploaded.set(key,value);}),delete:vi.fn()};
    const specification:any=brandSpec();specification.imagery.overlayOpacity=.9;specification.layouts.sales.brochure.width=216;specification.layouts.sales.brochure.height=279;specification.evidence=[{assetId:'source-1',rule:'Logo placement',status:'observed',detail:'Top-left on printed brochures'},{assetId:'proposal',rule:'Fallback typography',status:'proposed',detail:'Use Arial when the agency font is missing'},{assetId:'source-2',rule:'Footer treatment',status:'conflict',detail:'Examples use both light and dark footers'}];
    const output={result:{humanSpecification:'Strict agency design',specification,observations:[],conflicts:[],missingAssets:[]},files:[...brandPreviewFiles(),{filename:'brand-specification.md',kind:'brand-specification',contentType:'text/markdown',dataBase64:'c2hvcnQ='}]};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run:async()=>output,cancel:vi.fn()}))};
    const job=estateJob({storage} as any,env as any);await job.enqueue('job-a');await job.alarm();
    expect(db.raw.prepare("SELECT kind,is_generated FROM estate_assets WHERE brand_version_id='b1'").get()).toEqual({kind:'example',is_generated:1});
    expect(db.raw.prepare("SELECT status FROM estate_jobs WHERE id='job-a'").get()).toEqual({status:'succeeded'});const stored=db.raw.prepare("SELECT human_specification FROM estate_brand_versions WHERE id='b1'").get() as any;
    expect(stored.human_specification).toContain('216 × 279mm');expect(stored.human_specification).toContain('Overlay opacity: 0.9');expect(stored.human_specification).toContain('[observed] Asset source-1 — Logo placement: Top-left on printed brochures');expect(stored.human_specification).toContain('[proposed] Asset proposal — Fallback typography');expect(stored.human_specification).toContain('[conflict] Asset source-2 — Footer treatment');
    const markdown=db.raw.prepare("SELECT storage_key FROM estate_assets WHERE brand_version_id='b1' AND filename='brand-specification.md'").get() as any;expect(new TextDecoder().decode(uploaded.get(markdown.storage_key))).toBe(stored.human_specification);
    db.raw.prepare("UPDATE estate_brand_versions SET human_specification='stale short summary' WHERE id='b1'").run();const brand=(await (await app.fetch(accountRequest('/api/estate-agents/brand'),env)).json() as any).versions.find((version:any)=>version.id==='b1');expect(brand.humanSpecification).toBe(stored.human_specification);
  });

  it('publishes only previews from the current brand analysis and retires the previous render',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),deleted:string[]=[];
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'analysing','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-first','org-a','alice','brand_analysis','b1','queued','{\"assetIds\":[]}',?,?)").run(ts,ts);
    db.raw.prepare("UPDATE estate_brand_versions SET analysis_job_id='job-first' WHERE id='b1'").run();
    (env as any).FILES={put:vi.fn(),delete:vi.fn(async(key:string)=>{deleted.push(key);})};
    let output={result:{humanSpecification:'First render',specification:{...brandSpec(),agencyName:'First'},observations:[],conflicts:[],missingAssets:[]},files:brandPreviewFiles()};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run:async()=>output,cancel:vi.fn()}))};
    (env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue:vi.fn()}))};
    const run=async(id:string)=>{const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()};const durable=estateJob({storage} as any,env as any);await durable.enqueue(id);await durable.alarm();};
    await run('job-first');
    const firstAssets=db.raw.prepare("SELECT id,storage_key FROM estate_assets WHERE brand_version_id='b1' AND deleted_at IS NULL ORDER BY filename").all() as Array<{id:string;storage_key:string}>;expect(firstAssets).toHaveLength(6);

    const edit=await app.fetch(accountRequest('/api/estate-agents/brand/b1','PATCH',{revision:2,humanSpecification:'Second render',specification:{...brandSpec(),agencyName:'Second'}}),env),editBody=await edit.json() as any;
    expect(edit.status).toBe(202);output={result:{humanSpecification:'Second render',specification:{...brandSpec(),agencyName:'Second'},observations:[],conflicts:[],missingAssets:[]},files:brandPreviewFiles()};await run(editBody.job.id);

    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_assets WHERE brand_version_id='b1' AND deleted_at IS NOT NULL").get()).toEqual({count:6});
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_assets WHERE brand_version_id='b1' AND deleted_at IS NULL AND generated_by_job_id=?").get(editBody.job.id)).toEqual({count:6});
    expect(deleted.sort()).toEqual(firstAssets.map(asset=>asset.storage_key).sort());
    const listed=await app.fetch(accountRequest('/api/estate-agents/brand'),env),listedBody=await listed.json() as any,current=listedBody.versions.find((version:any)=>version.id==='b1');
    expect(current.previews).toHaveLength(6);expect(current.previews.map((asset:any)=>asset.id)).not.toEqual(expect.arrayContaining(firstAssets.map(asset=>asset.id)));
    const activated=await app.fetch(accountRequest('/api/estate-agents/brand/b1/activate','POST',{revision:4}),env);expect(activated.status).toBe(200);expect(await activated.json()).toEqual({activeBrandId:'b1'});
  });

  it('does not activate a brand using a complete preview set from an older analysis',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,specification_json,created_by,created_at) VALUES('b1','org-a',1,'draft',?,'alice',?)").run(JSON.stringify(brandSpec()),ts);
    const insertJob=db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,finished_at,updated_at) VALUES(?,?,?,'brand_analysis','b1','succeeded','{}',?,?,?)");insertJob.run('old-job','org-a','alice',ts,ts,ts);insertJob.run('current-job','org-a','alice',ts+1,ts+1,ts+1);db.raw.prepare("UPDATE estate_brand_versions SET analysis_job_id='current-job' WHERE id='b1'").run();
    const insertAsset=db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at,deleted_at,is_generated,generated_by_job_id) VALUES(?, 'org-a',NULL,'b1','example',?,'image/png',?,3,'digest','alice',?,NULL,1,?)");
    for(const [index,file] of brandPreviewFiles().entries())insertAsset.run(`old-${index}`,file.filename,`old-${index}`,ts,'old-job');
    for(const [index,file] of brandPreviewFiles().slice(0,3).entries())insertAsset.run(`current-${index}`,file.filename,`current-${index}`,ts+1,'current-job');
    const response=await app.fetch(accountRequest('/api/estate-agents/brand/b1/activate','POST',{revision:1}),env);expect(response.status).toBe(409);
    expect(db.raw.prepare("SELECT status FROM estate_brand_versions WHERE id='b1'").get()).toEqual({status:'draft'});
  });

  it('never exposes generated brand previews without current job provenance',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,specification_json,created_by,created_at) VALUES('legacy','org-a',1,'active',?,'alice',?)").run(JSON.stringify(brandSpec()),ts);db.raw.prepare("UPDATE estate_settings SET active_brand_id='legacy' WHERE organisation_id='org-a'").run();
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,specification_json,created_by,created_at) VALUES('ambiguous-draft','org-a',2,'draft',?,'alice',?)").run(JSON.stringify(brandSpec()),ts);
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at,deleted_at,is_generated,generated_by_job_id) VALUES('legacy-preview','org-a',NULL,'legacy','example','brand-brochure-preview.png','image/png','legacy-key',3,'digest','alice',?,NULL,1,NULL)").run(ts);
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at,deleted_at,is_generated,generated_by_job_id) VALUES('ambiguous-preview','org-a',NULL,'ambiguous-draft','example','brand-brochure-preview.png','image/png','ambiguous-key',3,'digest','alice',?,NULL,1,NULL)").run(ts);
    const response=await app.fetch(accountRequest('/api/estate-agents/brand'),env),body=await response.json() as any,legacy=body.versions.find((version:any)=>version.id==='legacy'),ambiguous=body.versions.find((version:any)=>version.id==='ambiguous-draft');expect(response.status).toBe(200);expect(body.activeBrandId).toBe('legacy');expect(body.previews).toEqual([]);expect(legacy.previews).toEqual([]);expect(ambiguous.previews).toEqual([]);
  });

  it('returns complete brand and property inventories beyond the former response caps',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Large retained inventory',created_at:ts,updated_at:ts});
    const insertVersion=db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES(?,'org-a',?,?,'alice',?)");
    const insertAsset=db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES(?,'org-a',?,?,?,?,'image/png',?,1,'digest','alice',?)");
    insertVersion.run('brand-active',1,'active',ts);
    for(let version=2;version<=101;version+=1)insertVersion.run(`brand-${version}`,version,'draft',ts+version);
    for(let index=0;index<=1000;index+=1){
      insertAsset.run(`brand-asset-${index}`,null,'brand-active','logo',`brand-${index}.png`,`brand-${index}`,ts+index);
      insertAsset.run(`property-asset-${index}`,'p1',null,'photo',`property-${index}.png`,`property-${index}`,ts+index);
    }
    const brandResponse=await app.fetch(accountRequest('/api/estate-agents/brand'),env),brandBody=await brandResponse.json() as any;
    expect(brandResponse.status).toBe(200);expect(brandBody.activeBrandId).toBe('brand-active');expect(brandBody.versions).toHaveLength(101);expect(brandBody.assets).toHaveLength(1001);
    const propertyResponse=await app.fetch(accountRequest('/api/estate-agents/properties/p1'),env),propertyBody=await propertyResponse.json() as any;
    expect(propertyResponse.status).toBe(200);expect(propertyBody.assets).toHaveLength(1001);
  });

  it('does not publish a completed job after its agency access is revoked',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Revoked home',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-a','org-a','alice','property_assistant','p1','queued','{\"assetIds\":[]}',?,?)").run(ts,ts);
    const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run:async()=>{db.raw.exec("UPDATE memberships SET status='inactive' WHERE user_id='alice'");return{result:{answer:'Must not publish'},files:[]};},cancel:vi.fn()}))};
    const job=estateJob({storage} as any,env as any);await job.enqueue('job-a');await job.alarm();
    expect(db.raw.prepare("SELECT status FROM estate_jobs WHERE id='job-a'").get()).toEqual({status:'failed'});expect(db.raw.prepare("SELECT id FROM estate_property_messages WHERE job_id='job-a'").get()).toBeUndefined();
  });

  it('cleans staged R2 files when access is revoked during publication',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Racy home',facts_status:'confirmed',revision:1,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'generating','alice',?,'alice',?)").run(ts,ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-a','org-a','alice','campaign_render','c1','queued',? ,?,?)").run(JSON.stringify({property:{id:'p1',revision:1},brand:{id:'b1',revision:1},assetIds:[]}),ts,ts);
    const deleted:string[]=[],values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()};
    (env as any).FILES={get:vi.fn(),put:vi.fn(async()=>{db.raw.exec("UPDATE memberships SET status='inactive' WHERE user_id='alice'");}),delete:vi.fn(async(key:string)=>{deleted.push(key);if(deleted.length===1)throw new Error('R2 unavailable');})};
    const output={result:{content:{headline:'Home',description:'Description',features:[],socialCaptions:['Caption'],approvalEmail:'Email'},issues:[]},files:[{filename:'brochure-preview.png',kind:'preview',contentType:'image/png',dataBase64:onePixelPng}]};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run:async()=>output,cancel:vi.fn()}))};
    const job=estateJob({storage} as any,env as any);await job.enqueue('job-a');await job.alarm();
    expect(db.raw.prepare("SELECT status FROM estate_jobs WHERE id='job-a'").get()).toEqual({status:'failed'});expect(db.raw.prepare("SELECT id FROM estate_campaign_files WHERE campaign_id='c1'").get()).toBeUndefined();expect(deleted).toHaveLength(1);
    expect(db.raw.prepare('SELECT storage_key,bytes FROM estate_storage_deletions').all()).toEqual([{storage_key:deleted[0],bytes:Buffer.from(onePixelPng,'base64').length}]);
    await processEstateJobs(env);
    expect(deleted).toEqual([deleted[0],deleted[0]]);
    expect(db.raw.prepare('SELECT storage_key FROM estate_storage_deletions').all()).toEqual([]);
  });

  it('rejects an invalid export before writing any campaign files',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),put=vi.fn();
    seedProperty(env,{id:'p1',address:'Invalid export home',facts_status:'confirmed',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'generating','alice',?,'alice',?)").run(ts,ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-a','org-a','alice','campaign_render','c1','queued',?,?,?)").run(JSON.stringify({property:{id:'p1',revision:1},brand:{id:'b1',revision:1},assetIds:[]}),ts,ts);
    const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()};
    (env as any).FILES={put,delete:vi.fn()};
    const output={result:{content:{headline:'Home',description:'Description',features:[],socialCaptions:['Caption'],approvalEmail:'Email'},issues:[]},files:[
      {filename:'social-square.png',kind:'social',contentType:'image/png',dataBase64:onePixelPng},
      {filename:'property-brochure.pdf',kind:'brochure',contentType:'application/pdf',dataBase64:'YQ=='},
    ]};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run:async()=>output,cancel:vi.fn()}))};
    const job=estateJob({storage} as any,env);await job.enqueue('job-a');await job.alarm();
    expect(db.raw.prepare("SELECT status,attempts FROM estate_jobs WHERE id='job-a'").get()).toEqual({status:'failed',attempts:1});
    expect(put).not.toHaveBeenCalled();
  });

  it.each(['property','brand revision'])('discards a render if its %s changes before publication',async changed=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Stale render home',facts_status:'confirmed',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'generating','alice',?,'alice',?)").run(ts,ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-a','org-a','alice','campaign_render','c1','queued',?,?,?)").run(JSON.stringify({property:{id:'p1',revision:1},brand:{id:'b1',revision:1},assetIds:[]}),ts,ts);
    const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()};
    (env as any).FILES={put:vi.fn(),delete:vi.fn()};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run:async()=>{
      if(changed==='property'){const row=propertyStore(env).get('p1')!;mutateProperty(env,'p1',{revision:row.revision+1});}
      else db.raw.prepare("UPDATE estate_brand_versions SET revision=revision+1 WHERE id='b1'").run();
      return {result:{content:{headline:'Home',description:'Description',features:[],socialCaptions:['Caption'],approvalEmail:'Email'},issues:[]},files:[{filename:'brochure-preview.png',kind:'preview',contentType:'image/png',dataBase64:onePixelPng}]};
    },cancel:vi.fn()}))};
    const job=estateJob({storage} as any,env);await job.enqueue('job-a');await job.alarm();
    expect(db.raw.prepare("SELECT status,attempts FROM estate_jobs WHERE id='job-a'").get()).toEqual({status:'failed',attempts:1});
    expect(db.raw.prepare("SELECT status FROM estate_campaigns WHERE id='c1'").get()).toEqual({status:'failed'});
    expect(db.raw.prepare("SELECT id FROM estate_campaign_files WHERE campaign_id='c1'").all()).toEqual([]);
  });

  it('rejects an incomplete campaign snapshot without reading mutable inputs',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Immutable snapshot home',facts_status:'confirmed',revision:1,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'generating','alice',?,'alice',?)").run(ts,ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-a','org-a','alice','campaign_render','c1','queued','{\"assetIds\":[]}',?,?)").run(ts,ts);
    const run=vi.fn(),values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run,cancel:vi.fn()}))};
    const job=estateJob({storage} as any,env as any);await job.enqueue('job-a');await job.alarm();
    expect(run).not.toHaveBeenCalled();expect(db.raw.prepare("SELECT status,error FROM estate_jobs WHERE id='job-a'").get()).toEqual({status:'failed',error:'Permanent job failure: Campaign input snapshot is incomplete.'});expect(db.raw.prepare("SELECT status FROM estate_campaigns WHERE id='c1'").get()).toEqual({status:'failed'});
  });

  it('rejects a campaign snapshot bound to another property or brand revision before calling the renderer',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),run=vi.fn();
    seedProperty(env,{id:'p1',address:'Bound campaign home',facts_status:'confirmed',revision:1,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,revision,status,created_by,created_at) VALUES('b1','org-a',1,3,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'generating','alice',?,'alice',?)").run(ts,ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-a','org-a','alice','campaign_render','c1','queued',?,?,?)").run(JSON.stringify({property:{id:'other-property',revision:1},brand:{id:'b1',revision:2},assetIds:[]}),ts,ts);
    const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run,cancel:vi.fn()}))};
    const job=estateJob({storage} as any,env as any);await job.enqueue('job-a');await job.alarm();
    expect(run).not.toHaveBeenCalled();expect(db.raw.prepare("SELECT status,error FROM estate_jobs WHERE id='job-a'").get()).toEqual({status:'failed',error:'Permanent job failure: Campaign target no longer matches its immutable input snapshot.'});
  });

  it('rejects changed source bytes before sending them to the renderer',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),run=vi.fn(),expected=Uint8Array.of(1,2,3),changed=Uint8Array.of(1,2,4);
    seedProperty(env,{id:'p1',address:'Source integrity home',revision:1,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES('a1','org-a','p1','particulars','facts.pdf','application/pdf','source-key',3,?,'alice',?)").run(await sha256Hex(expected),ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-a','org-a','alice','property_assistant','p1','queued',?,?,?)").run(JSON.stringify({property:{id:'p1',revision:1},assetIds:['a1']}),ts,ts);
    (env as any).FILES={get:vi.fn(async()=>({size:changed.length,body:new Response(changed).body!,arrayBuffer:async()=>changed.buffer}))};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run,cancel:vi.fn()}))};
    const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()},job=estateJob({storage} as any,env as any);await job.enqueue('job-a');await job.alarm();
    expect(run).not.toHaveBeenCalled();expect(db.raw.prepare("SELECT status,error FROM estate_jobs WHERE id='job-a'").get()).toEqual({status:'failed',error:'Permanent job failure: Snapshotted asset failed integrity validation: a1'});
  });

  it('optimises large campaign photos for the job while preserving R2 originals',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),raw=new Uint8Array(11*1024*1024).fill(1),digest=await sha256Hex(raw),optimised=Uint8Array.from(atob(onePixelPng),character=>character.charCodeAt(0));
    seedProperty(env,{id:'p1',address:'High resolution home',status:'facts_confirmed',facts_status:'confirmed',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'generating','alice',?,'alice',?)").run(ts,ts);
    const insert=db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES(?,'org-a','p1','photo',?,'image/jpeg',?,?,?,'alice',?)");
    insert.run('photo-a','a.jpg','photo-a',raw.length,digest,ts);insert.run('photo-b','b.jpg','photo-b',raw.length,digest,ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-a','org-a','alice','campaign_render','c1','queued',?,?,?)").run(JSON.stringify({property:{id:'p1',revision:1},brand:{id:'b1',revision:1},assetIds:['photo-a','photo-b']}),ts,ts);
    const transform=vi.fn(()=>({output:vi.fn(()=>({contentType:()=> 'image/jpeg',response:()=>new Response(optimised)}))}));
    env.ESTATE_IMAGES={input:vi.fn(()=>({transform}))} as unknown as ImagesBinding;
    let runtimeInput:any;
    (env as any).FILES={get:vi.fn(async()=>({size:raw.length,body:new Response(raw).body!,arrayBuffer:async()=>raw.buffer})),put:vi.fn(),delete:vi.fn()};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run:async(_id:string,input:any)=>{runtimeInput=input;return {result:{content:{headline:'Home',description:'Description',features:[],socialCaptions:['Home available'],approvalEmail:'Email'},issues:[]},files:[]};},cancel:vi.fn()}))};
    const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()},job=estateJob({storage} as any,env);await job.enqueue('job-a');await job.alarm();
    const optimisedJobState=db.raw.prepare("SELECT status,error FROM estate_jobs WHERE id='job-a'").get() as {status:string;error:string|null};
    expect(optimisedJobState.status,optimisedJobState.error??undefined).toBe('succeeded');
    expect(transform).toHaveBeenCalledWith({width:2400,height:2400,fit:'scale-down'});
    expect(runtimeInput.assets).toMatchObject([{id:'photo-a',contentType:'image/jpeg'},{id:'photo-b',contentType:'image/jpeg'}]);
    expect((env.FILES as any).put).not.toHaveBeenCalled();
    expect(runtimeInput.assets.reduce((total:number,asset:any)=>total+atob(asset.dataBase64).length,0)).toBeLessThan(20*1024*1024);
  });

  it('fails campaign execution when large photos require unavailable image optimisation',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),raw=new Uint8Array(3*1024*1024).fill(1),digest=await sha256Hex(raw),run=vi.fn();
    seedProperty(env,{id:'p1',address:'Unoptimised photo home',status:'facts_confirmed',facts_status:'confirmed',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'generating','alice',?,'alice',?)").run(ts,ts);
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES('photo-a','org-a','p1','photo','a.jpg','image/jpeg','photo-a',?,?,'alice',?)").run(raw.length,digest,ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-a','org-a','alice','campaign_render','c1','queued',?,?,?)").run(JSON.stringify({property:{id:'p1',revision:1},brand:{id:'b1',revision:1},assetIds:['photo-a']}),ts,ts);
    delete env.ESTATE_IMAGES;
    (env as any).FILES={get:vi.fn(async()=>({size:raw.length,body:new Response(raw).body!,arrayBuffer:async()=>raw.buffer}))};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run,cancel:vi.fn()}))};
    const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()},job=estateJob({storage} as any,env);await job.enqueue('job-a');await job.alarm();
    expect(run).not.toHaveBeenCalled();
    expect(db.raw.prepare("SELECT status,error FROM estate_jobs WHERE id='job-a'").get()).toMatchObject({status:'failed',error:expect.stringContaining('configure ESTATE_IMAGES')});
  });

  it('fails when non-photo campaign assets alone exceed the input cap',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),raw=new Uint8Array(20*1024*1024+1),digest=await sha256Hex(raw),run=vi.fn();
    seedProperty(env,{id:'p1',address:'Oversized document home',status:'facts_confirmed',facts_status:'confirmed',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'generating','alice',?,'alice',?)").run(ts,ts);
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES('document-a','org-a','p1','particulars','facts.pdf','application/pdf','document-a',?,?,'alice',?)").run(raw.length,digest,ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-a','org-a','alice','campaign_render','c1','queued',?,?,?)").run(JSON.stringify({property:{id:'p1',revision:1},brand:{id:'b1',revision:1},assetIds:['document-a']}),ts,ts);
    (env as any).ESTATE_IMAGES={input:vi.fn()} as unknown as ImagesBinding;
    (env as any).FILES={get:vi.fn(async()=>({size:raw.length,body:new Response(raw).body!,arrayBuffer:async()=>raw.buffer}))};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run,cancel:vi.fn()}))};
    const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()},job=estateJob({storage} as any,env);await job.enqueue('job-a');await job.alarm();
    expect(run).not.toHaveBeenCalled();
    expect(db.raw.prepare("SELECT status,error FROM estate_jobs WHERE id='job-a'").get()).toMatchObject({status:'failed',error:expect.stringContaining('non-photo assets exceed')});
  });

  it('renders campaigns with immutable property and approved brand asset snapshots',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn(),spec=brandSpec();(spec.logos as any).primaryAssetId='brand-logo-old';
    seedProperty(env,{id:'p1',address:'Branded home',facts_status:'confirmed',revision:1,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,source_asset_ids,specification_json,created_by,created_at) VALUES('b1','org-a',1,'active',?,?,'alice',?)").run(JSON.stringify(['brand-logo-old']),JSON.stringify(spec),ts);
    const assetBytes=Uint8Array.of(1,2,3),assetDigest=await sha256Hex(assetBytes),insert=db.raw.prepare('INSERT INTO estate_assets(id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at,deleted_at,is_generated) VALUES(?,?,?,?,?,?,?,?,3,?,?,?,NULL,0)');
    insert.run('property-photo','org-a','p1',null,'photo','home.png','image/png','property-photo-key',assetDigest,'alice',ts);
    insert.run('brand-logo-old','org-a',null,'b1','logo','approved-logo.png','image/png','brand-logo-old-key',assetDigest,'alice',ts);
    insert.run('brand-logo-new','org-a',null,'b1','logo','later-logo.png','image/png','brand-logo-new-key',assetDigest,'alice',ts);
    (env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    const created=await app.fetch(accountRequest('/api/estate-agents/properties/p1/campaigns','POST',{revision:1,idempotencyKey:'campaign-brand-assets'}),env);
    expect(created.status).toBe(202);const body=await created.json() as any,stored=db.raw.prepare('SELECT snapshot_json FROM estate_jobs WHERE id=?').get(body.job.id) as any,snapshot=JSON.parse(stored.snapshot_json);
    expect(snapshot.assetIds).toEqual(['property-photo','brand-logo-old']);expect(snapshot.brand.specification.logos.primaryAssetId).toBe('brand-logo-old');

    const changedSpec=brandSpec();(changedSpec.logos as any).primaryAssetId='brand-logo-new';db.raw.prepare('UPDATE estate_brand_versions SET source_asset_ids=?,specification_json=? WHERE id=?').run(JSON.stringify(['brand-logo-new']),JSON.stringify(changedSpec),'b1');
    let runtimeInput:any;(env as any).FILES={get:vi.fn(async()=>({size:assetBytes.length,body:new Response(assetBytes).body!,arrayBuffer:async()=>assetBytes.buffer}))};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run:async(_id:string,input:any)=>{runtimeInput=input;return{result:{content:{headline:'Home',description:'Description',features:[],socialCaptions:['Caption'],approvalEmail:'Email'},issues:[]},files:[]};},cancel:vi.fn()}))};
    const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()},job=estateJob({storage} as any,env as any);await job.enqueue(body.job.id);await job.alarm();
    expect(runtimeInput.assets.map((asset:any)=>asset.id)).toEqual(['property-photo','brand-logo-old']);expect(runtimeInput.payload.brand.specification.logos.primaryAssetId).toBe('brand-logo-old');
    expect(db.raw.prepare('SELECT status FROM estate_jobs WHERE id=?').get(body.job.id)).toEqual({status:'succeeded'});
  });

  it('queues a smaller asset selection and preserves it when editing the campaign',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn();
    (env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    seedProperty(env,{id:'p1',address:'Large photo set',facts_status:'confirmed',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    const photo=crypto.randomUUID(),unselected=crypto.randomUUID();
    const insert=db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES(?,'org-a','p1','photo',?,'image/png',?,?,'digest','alice',?)");
    insert.run(photo,'selected.png','selected',2*1024*1024,ts);
    insert.run(unselected,'unselected.png','unselected',19*1024*1024,ts);
    const path='/api/estate-agents/properties/p1/campaigns';
    const oversized=await app.fetch(accountRequest(path,'POST',{revision:1}),env);
    expect(oversized.status).toBe(413);expect(enqueue).not.toHaveBeenCalled();
    const selected=await app.fetch(accountRequest(path,'POST',{revision:1,assetIds:[photo]}),env);
    expect(selected.status).toBe(202);
    const {campaign,job}=await selected.json() as any;
    expect(campaign.assetIds).toEqual([photo]);
    const jobSnapshot=db.raw.prepare('SELECT snapshot_json FROM estate_jobs WHERE id=?');
    expect(JSON.parse((jobSnapshot.get(job.id) as any).snapshot_json).assetIds).toEqual([photo]);
    db.raw.prepare("UPDATE estate_campaigns SET status='draft',photo_order_json=?,crops_json=? WHERE id=?").run(JSON.stringify([photo,unselected]),JSON.stringify({[photo]:'top',[unselected]:'left'}),campaign.id);
    const edited=await app.fetch(accountRequest(`/api/estate-agents/campaigns/${campaign.id}`,'PATCH',{
      revision:campaign.revision,content:{headline:'Revised copy',description:'Description',features:[],socialCaptions:['Caption'],approvalEmail:'Email'},
    }),env);
    expect(edited.status).toBe(202);
    const revised=await edited.json() as any;
    expect(revised.campaign.assetIds).toEqual([photo]);
    expect(JSON.parse((jobSnapshot.get(revised.job.id) as any).snapshot_json)).toMatchObject({assetIds:[photo],photoOrder:[photo],crops:{[photo]:'top'}});

    db.raw.prepare("UPDATE estate_campaigns SET status='ready' WHERE id=?").run(revised.campaign.id);
    {const row=propertyStore(env).get('p1')!;mutateProperty(env,'p1',{revision:row.revision+1});}
    const details=await app.fetch(accountRequest('/api/estate-agents/properties/p1'),env);
    expect((await details.json() as any).campaigns[0]).toMatchObject({stale:true,approvalEligible:false});
    const regenerated=await app.fetch(accountRequest(`/api/estate-agents/campaigns/${revised.campaign.id}`,'PATCH',{revision:revised.campaign.revision,useActiveBrand:true}),env);
    expect(regenerated.status).toBe(202);
    const current=await regenerated.json() as any;
    const currentSnapshot=JSON.parse((jobSnapshot.get(current.job.id) as any).snapshot_json);
    expect(currentSnapshot).toMatchObject({property:{revision:2},assetIds:[photo],crops:{[photo]:'top'}});
    expect(currentSnapshot).not.toHaveProperty('contentOverride');
  });

  it('retains generated copy as an editable draft when layout issues block a complete export',async()=>{
    for(const runtimeIssues of [[{code:'text_overflow',message:'The approved print layout cannot fit this description.',blocking:true}],[]]){
      const {env,db}=await environment();await enableDirect(db);const ts=now();
      seedProperty(env,{id:'p1',address:'Overflow home',status:'facts_confirmed',facts_status:'confirmed',revision:1,created_at:ts,updated_at:ts});
      db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
      db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'generating','alice',?,'alice',?)").run(ts,ts);
      db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,attempts,snapshot_json,created_at,updated_at) VALUES('job-a','org-a','alice','campaign_render','c1','retry',2,?, ?,?)").run(JSON.stringify({property:{id:'p1',revision:1},brand:{id:'b1',revision:1},assetIds:[]}),ts,ts);
      const content={headline:'Keep this headline',description:'Copy that remains editable after a layout failure.',features:['Feature'],socialCaptions:['Caption'],approvalEmail:'Email'},values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()};
      const cancel=vi.fn().mockRejectedValue(new Error('Container cleanup failed after publication'));
      (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run:async()=>({result:{content,issues:runtimeIssues},files:[]}),cancel}))};
      const job=estateJob({storage} as any,env as any);await job.enqueue('job-a');await job.alarm();
      const campaign=db.raw.prepare("SELECT status,content_json,issues_json FROM estate_campaigns WHERE id='c1'").get() as any,issues=JSON.parse(campaign.issues_json);
      expect(campaign.status).toBe('draft');expect(JSON.parse(campaign.content_json)).toEqual(content);expect(issues.some((issue:any)=>issue.blocking)).toBe(true);
      expect(cancel).toHaveBeenCalledOnce();
      expect(propertyStore(env).get('p1')?.status).toBe('facts_confirmed');expect(db.raw.prepare("SELECT status FROM estate_jobs WHERE id='job-a'").get()).toEqual({status:'succeeded'});
    }
  });

  it('explicitly rerenders retained draft copy with the current active brand without changing history',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn(),oldContent={headline:'Retained copy',description:'Copy from the failed old-brand layout.',features:['Feature'],socialCaptions:['Caption'],approvalEmail:'Email'},revisedContent={...oldContent,description:'Edited copy for the newly approved brand.'},newSpec=brandSpec();(newSpec.logos as any).primaryAssetId='new-logo';
    seedProperty(env,{id:'p1',address:'Rebranded home',status:'facts_confirmed',facts_status:'confirmed',revision:2,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,source_asset_ids,created_by,created_at) VALUES('b-old','org-a',1,'superseded','[\"old-logo\"]','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,source_asset_ids,specification_json,created_by,created_at) VALUES('b-new','org-a',2,'active','[\"new-logo\"]',?,'alice',?)").run(JSON.stringify(newSpec),ts);
    const insert=db.raw.prepare('INSERT INTO estate_assets(id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at,deleted_at,is_generated) VALUES(?,?,NULL,?,?,?,?,?,3,?,?,?,NULL,0)');
    insert.run('old-logo','org-a','b-old','logo','old.png','image/png','old-key','old-digest','alice',ts);insert.run('new-logo','org-a','b-new','logo','new.png','image/png','new-key','new-digest','alice',ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,content_json,issues_json,created_by,created_at,updated_by,updated_at) VALUES('c-old','org-a','p1','b-old',1,2,'draft',?,?,'alice',?,'alice',?)").run(JSON.stringify(oldContent),JSON.stringify([{code:'text_overflow',message:'Too long',blocking:true}]),ts,ts);
    db.raw.prepare("INSERT INTO estate_campaign_files VALUES('old-preview','org-a','c-old','preview','old-preview.png','image/png','old-preview-key',3,'digest',?)").run(ts);
    (env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};

    const refused=await app.fetch(accountRequest('/api/estate-agents/campaigns/c-old','PATCH',{revision:1,content:revisedContent,idempotencyKey:'keep-old-brand'}),env);expect(refused.status).toBe(409);
    const rerendered=await app.fetch(accountRequest('/api/estate-agents/campaigns/c-old','PATCH',{revision:1,content:revisedContent,useActiveBrand:true,idempotencyKey:'move-active-brand'}),env);expect(rerendered.status).toBe(202);const body=await rerendered.json() as any;
    expect(body.campaign).toMatchObject({brandVersionId:'b-new',version:2,status:'generating',content:revisedContent});
    expect(db.raw.prepare("SELECT brand_version_id,status,content_json FROM estate_campaigns WHERE id='c-old'").get()).toEqual({brand_version_id:'b-old',status:'draft',content_json:JSON.stringify(oldContent)});expect(db.raw.prepare("SELECT campaign_id FROM estate_campaign_files WHERE id='old-preview'").get()).toEqual({campaign_id:'c-old'});
    const snapshot=JSON.parse((db.raw.prepare('SELECT snapshot_json FROM estate_jobs WHERE id=?').get(body.job.id) as any).snapshot_json);expect(snapshot.brand).toMatchObject({id:'b-new',specification:{logos:{primaryAssetId:'new-logo'}}});expect(snapshot.assetIds).toEqual(['new-logo']);expect(snapshot.sourceCampaignId).toBe('c-old');expect(enqueue).toHaveBeenCalledOnce();
  });

  it('creates a new rendered campaign version when approved copy is edited',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Versioned home',status:'approved',facts_status:'confirmed',revision:3,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,source_asset_ids,created_by,created_at) VALUES('b1','org-a',1,'active','[\"edit-logo\"]','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at,deleted_at,is_generated) VALUES('edit-logo','org-a',NULL,'b1','logo','edit-logo.png','image/png','edit-logo-key',3,'digest','alice',?,NULL,0)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,content_json,created_by,created_at,updated_by,updated_at,approved_by,approved_at) VALUES('c1','org-a','p1','b1',1,3,'approved',?,'alice',?,'alice',?,'alice',?)").run(JSON.stringify({headline:'Original',description:'Description',features:[],socialCaptions:['Original'],approvalEmail:'Email'}),ts,ts,ts);
    const enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    const edit={revision:1,content:{headline:'Revised',description:'Description',features:[],socialCaptions:['Revised'],approvalEmail:'Email'},idempotencyKey:'campaign-edit-concurrent'},responses=await Promise.all([app.fetch(accountRequest('/api/estate-agents/campaigns/c1','PATCH',edit),env),app.fetch(accountRequest('/api/estate-agents/campaigns/c1','PATCH',edit),env)]);
    expect(responses.map(response=>response.status)).not.toContain(500);const bodies=await Promise.all(responses.map(response=>response.json() as Promise<any>));
    expect(bodies[0].job.id).toBe(bodies[1].job.id);expect(bodies[0].campaign).toMatchObject({version:2,status:'generating'});expect(bodies[0].job.status).toBe('queued');
    expect(db.raw.prepare("SELECT status FROM estate_campaigns WHERE id='c1'").get()).toEqual({status:'approved'});
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_campaigns WHERE property_id='p1'").get()).toEqual({count:2});const snapshot=JSON.parse((db.raw.prepare('SELECT snapshot_json FROM estate_jobs WHERE id=?').get(bodies[0].job.id) as any).snapshot_json);expect(snapshot.assetIds).toContain('edit-logo');expect(enqueue).toHaveBeenCalledOnce();
  });

  it('replays only the same actor and complete brand edit for a new idempotency snapshot',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn(),specification=brandSpec();
    db.raw.prepare('INSERT INTO users VALUES(?,?,?,?)').run('charlie','charlie@example.com','Charlie',ts);
    db.raw.prepare("INSERT INTO memberships VALUES('org-a','charlie','admin','active')").run();
    db.raw.prepare('INSERT INTO sessions VALUES(?,?,?,?,?)').run(await hash('charlie'),'charlie','org-a',ts+3600,ts);
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    (env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    const path='/api/estate-agents/brand/b1',key='brand-edit-replay',edit={revision:1,humanSpecification:'Approved design rules',specification,idempotencyKey:key};
    const first=await app.fetch(accountRequest(path,'PATCH',edit),env),firstBody=await first.json() as any;
    expect(first.status).toBe(202);expect(enqueue).toHaveBeenCalledOnce();
    const semanticallyEqual={...edit,specification:Object.fromEntries(Object.entries(specification).reverse())};
    const replay=await app.fetch(accountRequest(path,'PATCH',semanticallyEqual),env),replayBody=await replay.json() as any;
    expect(replay.status).toBe(202);expect(replayBody.job).toEqual(firstBody.job);expect(enqueue).toHaveBeenCalledOnce();
    const changedSpecification={...edit,specification:{...specification,agencyName:'Different Agency'}};
    expect((await app.fetch(accountRequest(path,'PATCH',changedSpecification),env)).status).toBe(409);
    expect((await app.fetch(accountRequest(path,'PATCH',{...edit,humanSpecification:'Changed human rules'}),env)).status).toBe(409);
    expect((await app.fetch(accountRequest(path,'PATCH',{...edit,revision:2}),env)).status).toBe(409);
    expect((await app.fetch(accountRequest(path,'PATCH',edit,'charlie'),env)).status).toBe(409);
  });

  it('returns one winning brand-preview job for concurrent specification edits',async()=>{const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);const edit={revision:1,humanSpecification:'Approved design rules',specification:brandSpec(),idempotencyKey:'brand-edit-concurrent'},responses=await Promise.all([app.fetch(accountRequest('/api/estate-agents/brand/b1','PATCH',edit),env),app.fetch(accountRequest('/api/estate-agents/brand/b1','PATCH',edit),env)]);expect(responses.map(response=>response.status)).not.toContain(500);const bodies=await Promise.all(responses.map(response=>response.json() as Promise<any>));expect(bodies[0].job.id).toBe(bodies[1].job.id);expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_brand_versions WHERE organisation_id='org-a'").get()).toEqual({count:2});const snapshot=JSON.parse((db.raw.prepare('SELECT snapshot_json FROM estate_jobs WHERE id=?').get(bodies[0].job.id) as any).snapshot_json);expect(snapshot.editFingerprint).toEqual(expect.any(String));expect(enqueue).toHaveBeenCalledOnce();});

  it('queues only the brand edit that wins a concurrent draft revision',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'draft','alice',?)").run(ts);
    const originalBatch=(env.DB as any).batch.bind(env.DB);let batchCalls=0,releaseSecond!:()=>void;const secondReached=new Promise<void>(resolve=>{releaseSecond=resolve;});(env.DB as any).batch=async(statements:any[])=>{batchCalls+=1;if(batchCalls===1)await secondReached;else releaseSecond();return originalBatch(statements);};
    const first={revision:1,humanSpecification:'First design',specification:{...brandSpec(),agencyName:'First'}},second={revision:1,humanSpecification:'Second design',specification:{...brandSpec(),agencyName:'Second'}},responses=await Promise.all([app.fetch(accountRequest('/api/estate-agents/brand/b1','PATCH',first),env),app.fetch(accountRequest('/api/estate-agents/brand/b1','PATCH',second),env)]);
    expect(responses.map(response=>response.status).sort()).toEqual([202,409]);const jobs=db.raw.prepare("SELECT id,target_id FROM estate_jobs WHERE type='brand_analysis'").all() as Array<{id:string;target_id:string}>,brand=db.raw.prepare("SELECT status,revision,analysis_job_id FROM estate_brand_versions WHERE id='b1'").get() as any;expect(jobs).toHaveLength(1);expect(jobs[0]!.target_id).toBe('b1');expect(brand).toEqual({status:'analysing',revision:2,analysis_job_id:jobs[0]!.id});expect(enqueue).toHaveBeenCalledOnce();
  });

  it('rejects a late brand publisher after its proposal has been activated',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),original=brandSpec(),late={...brandSpec(),agencyName:'Late overwrite'};
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,specification_json,created_by,created_at) VALUES('b1','org-a',1,'active',?,'alice',?)").run(JSON.stringify(original),ts);db.raw.prepare("UPDATE estate_settings SET active_brand_id='b1' WHERE organisation_id='org-a'").run();db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('late-brand-job','org-a','alice','brand_analysis','b1','queued','{\"assetIds\":[]}',?,?)").run(ts,ts);db.raw.prepare("UPDATE estate_brand_versions SET analysis_job_id='late-brand-job' WHERE id='b1'").run();
    const deleted:string[]=[],values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()};(env as any).FILES={put:vi.fn(),delete:vi.fn(async(key:string)=>{deleted.push(key);})};(env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run:async()=>({result:{humanSpecification:'Late',specification:late,observations:[],conflicts:[],missingAssets:[]},files:brandPreviewFiles()}),cancel:vi.fn()}))};
    const job=estateJob({storage} as any,env as any);await job.enqueue('late-brand-job');await job.alarm();const brand=db.raw.prepare("SELECT status,specification_json FROM estate_brand_versions WHERE id='b1'").get() as any;expect(brand.status).toBe('active');expect(JSON.parse(brand.specification_json).agencyName).toBe(original.agencyName);expect(db.raw.prepare("SELECT status FROM estate_jobs WHERE id='late-brand-job'").get()).toEqual({status:'failed'});expect(db.raw.prepare("SELECT COUNT(*) count FROM estate_assets WHERE brand_version_id='b1'").get()).toEqual({count:0});expect(deleted).toHaveLength(6);expect(db.raw.prepare("SELECT active_brand_id FROM estate_settings WHERE organisation_id='org-a'").get()).toEqual({active_brand_id:'b1'});
  });

  it('analyses uploaded brochure examples but never reuses generated previews as source material',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    const sourceId='11111111-1111-4111-8111-111111111111',previewId='22222222-2222-4222-8222-222222222222';
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'draft','alice',?)").run(ts);
    const insert=db.raw.prepare('INSERT INTO estate_assets(id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at,deleted_at,is_generated) VALUES(?,?,NULL,?,?,?,?,?,?,?,?,?,NULL,?)');
    insert.run(sourceId,'org-a','b1','example','agency-brochure.pdf','application/pdf','source-example',100,'source-digest','alice',ts,0);
    insert.run(previewId,'org-a','b1','example','brand-brochure-preview.png','image/png','generated-preview',100,'preview-digest','alice',ts,1);

    const listed=await app.fetch(accountRequest('/api/estate-agents/brand'),env),listedBody=await listed.json() as any;
    expect(listedBody.assets.map((asset:any)=>asset.id)).toContain(sourceId);
    expect(listedBody.assets.map((asset:any)=>asset.id)).not.toContain(previewId);
    expect(listedBody.previews.map((asset:any)=>asset.id)).not.toContain(previewId);
    expect(listedBody.previews.map((asset:any)=>asset.id)).not.toContain(sourceId);

    const accepted=await app.fetch(accountRequest('/api/estate-agents/brand/analyse','POST',{assetIds:[sourceId]}),env);
    expect(accepted.status).toBe(202);expect(enqueue).toHaveBeenCalledOnce();
    const rejected=await app.fetch(accountRequest('/api/estate-agents/brand/analyse','POST',{assetIds:[previewId]}),env);
    expect(rejected.status).toBe(400);
  });

  it('approves only a current, complete rendered campaign and records the immutable snapshot',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Approval home',status:'campaign_ready',facts_status:'confirmed',revision:3,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,content_json,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,3,'ready','{}','alice',?,'alice',?)").run(ts,ts);
    const insert=db.raw.prepare('INSERT INTO estate_campaign_files VALUES(?,?,?,?,?,?,?,?,?,?)');
    for(const [index,[filename]] of campaignExports.entries())insert.run(`f${index}`,'org-a','c1','output',filename,'application/octet-stream',`key${index}`,1,'digest',ts);
    expect((await app.fetch(accountRequest('/api/estate-agents/campaigns/c1/approve','POST',{revision:1}),env)).status).toBe(409);
    const correctMetadata=db.raw.prepare('UPDATE estate_campaign_files SET kind=?,content_type=?,bytes=256 WHERE filename=?');
    for(const [filename,kind,contentType] of campaignExports)correctMetadata.run(kind,contentType,filename);
    const detail=await app.fetch(accountRequest('/api/estate-agents/properties/p1'),env);
    expect((await detail.json() as any).campaigns[0]).toMatchObject({stale:false,approvalEligible:true});
    const response=await app.fetch(accountRequest('/api/estate-agents/campaigns/c1/approve','POST',{revision:1}),env);
    expect(response.status).toBe(200);expect((await response.json() as any).campaign).toMatchObject({status:'approved',revision:2,approvedBy:'alice'});
    expect(db.raw.prepare("SELECT campaign_revision,property_revision,brand_version_id,approved_by FROM estate_campaign_approvals WHERE campaign_id='c1'").get()).toEqual({campaign_revision:1,property_revision:3,brand_version_id:'b1',approved_by:'alice'});
  });

  it('reports a stale artefact review when CRM changes between its precheck and local approval commit',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Approval race',status:'facts_confirmed',facts_status:'confirmed',revision:3,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,content_json,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,3,'ready','{}','alice',?,'alice',?)").run(ts,ts);
    for(const [index,[filename,kind,contentType]] of campaignExports.entries())db.raw.prepare('INSERT INTO estate_campaign_files VALUES(?,?,?,?,?,?,?,?,?,?)').run(`f${index}`,'org-a','c1',kind,filename,contentType,`key${index}`,256,'digest',ts);
    const crm=env.CRM!,original=crm.fetch.bind(crm);let gets=0;
    env.CRM={fetch:async(request:Request)=>{const response=await original(request);if(new URL(request.url).pathname.endsWith('/property.marketing.get')&&++gets===1)mutateProperty(env,'p1',{revision:4,updated_at:ts+1});return response;}} as Fetcher;
    const response=await app.fetch(accountRequest('/api/estate-agents/campaigns/c1/approve','POST',{revision:1}),env);
    expect(response.status).toBe(409);
    expect(db.raw.prepare("SELECT status,revision FROM estate_campaigns WHERE id='c1'").get()).toEqual({status:'approved',revision:2});
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_campaign_approvals WHERE campaign_id='c1'").get()).toEqual({count:1});
    expect(db.raw.prepare("SELECT action,json_extract(metadata_json,'$.authority') AS authority FROM estate_history WHERE target_id='c1'").get()).toEqual({action:'campaign.approved',authority:'artefact-review'});
    const get=vi.fn();env.FILES={get} as unknown as R2Bucket;
    expect((await app.fetch(accountRequest('/api/estate-agents/campaigns/c1/download/f0'),env)).status).toBe(409);expect(get).not.toHaveBeenCalled();
  });

  it('does not approve a campaign when the atomic approval batch fails',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Atomic approval',status:'campaign_ready',facts_status:'confirmed',revision:3,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,content_json,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,3,'ready','{}','alice',?,'alice',?)").run(ts,ts);
    for(const [index,[filename,kind,contentType]] of campaignExports.entries())db.raw.prepare('INSERT INTO estate_campaign_files VALUES(?,?,?,?,?,?,?,?,?,?)').run(`f${index}`,'org-a','c1',kind,filename,contentType,`key${index}`,256,'digest',ts);
    (env.DB as any).batch=vi.fn(async()=>{throw new Error('simulated approval transaction failure');});
    expect((await app.fetch(accountRequest('/api/estate-agents/campaigns/c1/approve','POST',{revision:1}),env)).status).toBe(500);
    expect(db.raw.prepare("SELECT status,revision FROM estate_campaigns WHERE id='c1'").get()).toEqual({status:'ready',revision:1});
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_campaign_approvals WHERE campaign_id='c1'").get()).toEqual({count:0});
  });

  it('gives a failed job one retry successor without reopening an approved target',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    seedProperty(env,{id:'p1',address:'Retry home',facts_status:'confirmed',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'failed','alice',?,'alice',?)").run(ts,ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,finished_at,updated_at) VALUES('failed-job','org-a','alice','campaign_render','c1','failed','{}',?,?,?)").run(ts,ts,ts);
    const retry=()=>app.fetch(accountRequest('/api/estate-agents/jobs/failed-job/retry','POST',{}),env);
    mutateProperty(env,'p1',{revision:2});
    expect((await retry()).status).toBe(409);
    expect(enqueue).not.toHaveBeenCalled();
    db.raw.prepare("UPDATE estate_campaigns SET property_revision=2 WHERE id='c1'").run();
    const [first,concurrent]=await Promise.all([retry(),retry()]),firstBody=await first.json() as any;
    expect(concurrent.status).toBe(202);
    expect(await concurrent.json()).toEqual(firstBody);
    expect(first.status).toBe(202);expect(enqueue).toHaveBeenCalledWith(firstBody.job.id);
    db.raw.prepare("UPDATE estate_jobs SET status='succeeded' WHERE id=?").run(firstBody.job.id);db.raw.prepare("UPDATE estate_campaigns SET status='approved',revision=2 WHERE id='c1'").run();
    const replay=await app.fetch(accountRequest('/api/estate-agents/jobs/failed-job/retry','POST',{}),env),replayBody=await replay.json() as any;
    expect(replay.status).toBe(200);expect(replayBody.job.id).toBe(firstBody.job.id);
    expect(db.raw.prepare("SELECT status,revision FROM estate_campaigns WHERE id='c1'").get()).toEqual({status:'approved',revision:2});
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_jobs WHERE retry_of='failed-job'").get()).toEqual({count:1});
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('transfers failed brand ownership to its retry successor',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'failed','alice',?)").run(ts);db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,finished_at,updated_at) VALUES('failed-brand-job','org-a','alice','brand_analysis','b1','failed','{\"assetIds\":[]}',?,?,?)").run(ts,ts,ts);db.raw.prepare("UPDATE estate_brand_versions SET analysis_job_id='failed-brand-job' WHERE id='b1'").run();
    const response=await app.fetch(accountRequest('/api/estate-agents/jobs/failed-brand-job/retry','POST',{}),env),body=await response.json() as any;expect(response.status).toBe(202);expect(body.job.retryOf).toBe('failed-brand-job');expect(db.raw.prepare("SELECT status,analysis_job_id FROM estate_brand_versions WHERE id='b1'").get()).toEqual({status:'analysing',analysis_job_id:body.job.id});expect(db.raw.prepare('SELECT status,retry_of FROM estate_jobs WHERE id=?').get(body.job.id)).toEqual({status:'queued',retry_of:'failed-brand-job'});expect(enqueue).toHaveBeenCalledWith(body.job.id);
  });

  it('serves review previews while withholding original exports until approval',async()=>{
    const {env,db}=await environment();await enableDirect(db);await enableDirect(db,'org-b','bob');const ts=now();
    seedProperty(env,{id:'p1',address:'Preview home',facts_status:'confirmed',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'ready','alice',?,'alice',?)").run(ts,ts);
    const stored=Uint8Array.of(1,2,3),storedDigest=await sha256Hex(stored);
    db.raw.prepare("INSERT INTO estate_campaign_files VALUES('preview','org-a','c1','preview','brochure-preview.png','image/png','preview-key',3,?,?)").run(storedDigest,ts);
    db.raw.prepare("INSERT INTO estate_campaign_files VALUES('original','org-a','c1','brochure','property-brochure.pdf','application/pdf','original-key',3,?,?)").run(storedDigest,ts);
    db.raw.prepare("INSERT INTO estate_campaign_files VALUES('social','org-a','c1','social','social-square.png','image/png','social-key',3,?,?)").run(storedDigest,ts);
    (env as any).FILES={get:vi.fn(async()=>({size:stored.length,body:new Response(stored).body!,arrayBuffer:async()=>stored.buffer}))};
    expect((await app.fetch(accountRequest('/api/estate-agents/campaigns/c1/preview/preview'),env)).status).toBe(200);
    const detail=await app.fetch(accountRequest('/api/estate-agents/properties/p1'),env),campaign=(await detail.json() as any).campaigns[0],social=campaign.files.find((file:any)=>file.id==='social'),original=campaign.files.find((file:any)=>file.id==='original');
    expect(social).toMatchObject({previewUrl:'/api/estate-agents/campaigns/c1/preview/social',downloadUrl:'/api/estate-agents/campaigns/c1/download/social'});expect(original.previewUrl).toBeUndefined();
    expect((await app.fetch(accountRequest(social.previewUrl),env)).status).toBe(200);expect((await app.fetch(accountRequest(social.downloadUrl),env)).status).toBe(404);expect((await app.fetch(accountRequest(social.previewUrl,'GET',undefined,'bob'),env)).status).toBe(404);
    expect((await app.fetch(accountRequest('/api/estate-agents/campaigns/c1/download/original'),env)).status).toBe(404);
  });

  it('fails closed when a campaign result is overwritten or its captured brand is no longer active',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),stored=Uint8Array.of(1,2,3),get=vi.fn();
    seedProperty(env,{id:'p1',address:'Integrity result home',facts_status:'confirmed',revision:1,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'ready','alice',?,'alice',?)").run(ts,ts);
    db.raw.prepare("INSERT INTO estate_campaign_files VALUES('preview','org-a','c1','preview','brochure-preview.png','image/png','preview-key',3,?,?)").run(await sha256Hex(stored),ts);
    (env as any).FILES={get:get.mockResolvedValue({size:stored.length,body:new Response(Uint8Array.of(9,9,9)).body!,arrayBuffer:async()=>Uint8Array.of(9,9,9).buffer})};
    expect((await app.fetch(accountRequest('/api/estate-agents/campaigns/c1/preview/preview'),env)).status).toBe(503);
    db.raw.prepare("UPDATE estate_brand_versions SET status='superseded' WHERE id='b1'").run();get.mockClear();
    expect((await app.fetch(accountRequest('/api/estate-agents/campaigns/c1/preview/preview'),env)).status).toBe(404);expect(get).not.toHaveBeenCalled();
  });

  it('rejects approval, preview and download after the CRM property revision changes',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),get=vi.fn();
    seedProperty(env,{id:'p1',address:'Changed after render',facts_status:'confirmed',revision:1,created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'ready','alice',?,'alice',?)").run(ts,ts);
    db.raw.prepare("INSERT INTO estate_campaign_files VALUES('preview','org-a','c1','preview','preview.png','image/png','preview-key',3,'digest',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaign_files VALUES('download','org-a','c1','brochure','brochure.pdf','application/pdf','download-key',3,'digest',?)").run(ts);
    mutateProperty(env,'p1',{revision:2,updated_at:ts+1});
    (env as unknown as {FILES:{get:typeof get}}).FILES={get};
    expect((await app.fetch(accountRequest('/api/estate-agents/campaigns/c1/approve','POST',{revision:1}),env)).status).toBe(409);
    expect((await app.fetch(accountRequest('/api/estate-agents/campaigns/c1/preview/preview'),env)).status).toBe(409);
    db.raw.prepare("UPDATE estate_campaigns SET status='approved' WHERE id='c1'").run();
    expect((await app.fetch(accountRequest('/api/estate-agents/campaigns/c1/download/download'),env)).status).toBe(409);
    expect(get).not.toHaveBeenCalled();
  });

  it('searches literal LIKE metacharacters and escape characters',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'percent',address:'100% Main Street',created_at:ts,updated_at:ts});seedProperty(env,{id:'underscore',address:'A_B Road',created_at:ts,updated_at:ts});seedProperty(env,{id:'slash',address:'12\\34 Lane',created_at:ts,updated_at:ts});seedProperty(env,{id:'other',address:'100A Main Street',created_at:ts,updated_at:ts});
    const search=async(value:string)=>(await (await app.fetch(accountRequest(`/api/estate-agents/properties?q=${encodeURIComponent(value)}`),env)).json() as any).properties.map((property:any)=>property.id);
    await expect(search('100%')).resolves.toEqual(['percent']);
    await expect(search('A_B')).resolves.toEqual(['underscore']);
    await expect(search('12\\34')).resolves.toEqual(['slash']);
  });

  it('paginates campaign versions and keeps direct detail available for old campaigns',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    seedProperty(env,{id:'p1',address:'Version history',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    const campaign=db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES(?,'org-a','p1','b1',?,1,'ready','alice',?,'alice',?)"),file=db.raw.prepare("INSERT INTO estate_campaign_files VALUES(?,'org-a',?,'preview',?,'image/png',?,3,'digest',?)");
    for(let version=1;version<=23;version++){campaign.run(`c${version}`,version,ts+version,ts+version);file.run(`f${version}`,`c${version}`,`preview-${version}.png`,`key-${version}`,ts+version);}
    const first=await (await app.fetch(accountRequest('/api/estate-agents/properties/p1'),env)).json() as any;
    expect(first.campaigns).toHaveLength(20);expect(first.campaigns[0].version).toBe(23);expect(first.campaigns.at(-1).version).toBe(4);expect(first.campaigns.every((item:any)=>item.files.length===1)).toBe(true);expect(first.campaignPage).toEqual({limit:20,hasMore:true,nextCursor:4});
    const second=await (await app.fetch(accountRequest('/api/estate-agents/properties/p1?campaignLimit=5&campaignBeforeVersion=4'),env)).json() as any;
    expect(second.campaigns.map((item:any)=>item.version)).toEqual([3,2,1]);expect(second.campaignPage).toEqual({limit:5,hasMore:false,nextCursor:null});
    const old=await (await app.fetch(accountRequest('/api/estate-agents/campaigns/c1'),env)).json() as any;
    expect(old.campaign).toMatchObject({id:'c1',version:1,files:[{id:'f1'}]});
  });

  it('bounds automatic assistant sources before accepting the question and reports omissions',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),mib=1024*1024,enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    seedProperty(env,{id:'p1',address:'Assistant budget',created_at:ts,updated_at:ts});
    const insert=db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES(?,'org-a','p1','particulars',?,'application/pdf',?,?, 'digest','alice',?)");
    insert.run('newest','newest.pdf','newest-key',12*mib,ts+2);insert.run('middle','middle.pdf','middle-key',12*mib,ts+1);insert.run('oldest','oldest.pdf','oldest-key',5*mib,ts);
    const response=await app.fetch(accountRequest('/api/estate-agents/properties/p1/assistant','POST',{message:'Summarise the available documents',idempotencyKey:'assistant-budgeted'}),env),body=await response.json() as any;
    expect(response.status).toBe(202);expect(body.sourceSelection).toEqual({selectedCount:2,selectedBytes:17*mib,omittedCount:1,omittedBytes:12*mib,omittedFilenames:['middle.pdf']});
    const snapshot=JSON.parse((db.raw.prepare("SELECT snapshot_json FROM estate_jobs WHERE type='property_assistant'").get() as any).snapshot_json);expect(snapshot.assetIds).toEqual(['newest','oldest']);expect(snapshot.sourceSelection).toEqual(body.sourceSelection);expect(enqueue).toHaveBeenCalledOnce();
  });

  it('replays an identical assistant request but rejects changes under the same key',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    seedProperty(env,{id:'p1',address:'Assistant replay',created_at:ts,updated_at:ts});
    const path='/api/estate-agents/properties/p1/assistant',input={message:'First question',idempotencyKey:'assistant-replay-key'};
    const first=await app.fetch(accountRequest(path,'POST',input),env), firstBody=await first.json() as any;
    const replay=await app.fetch(accountRequest(path,'POST',input),env), replayBody=await replay.json() as any;
    expect(first.status).toBe(202);expect(replay.status).toBe(202);expect(replayBody.job.id).toBe(firstBody.job.id);
    for(const changed of [{message:'Second question'},{threadId:'another-thread'},{assetIds:[crypto.randomUUID()]}]){
      expect((await app.fetch(accountRequest(path,'POST',{...input,...changed}),env)).status).toBe(409);
    }
    expect(enqueue).toHaveBeenCalledOnce();
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_property_messages WHERE role='user'").get()).toEqual({count:1});
  });

  it('rejects an explicitly oversized assistant selection before persisting the question',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),mib=1024*1024,a=crypto.randomUUID(),b=crypto.randomUUID();
    seedProperty(env,{id:'p1',address:'Assistant budget',created_at:ts,updated_at:ts});
    const insert=db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES(?,'org-a','p1','particulars',?,'application/pdf',?,?, 'digest','alice',?)");insert.run(a,'a.pdf','a-key',11*mib,ts);insert.run(b,'b.pdf','b-key',11*mib,ts);
    const response=await app.fetch(accountRequest('/api/estate-agents/properties/p1/assistant','POST',{message:'Read both',assetIds:[a,b],idempotencyKey:'assistant-too-large'}),env);
    expect(response.status).toBe(413);expect(db.raw.prepare('SELECT COUNT(*) count FROM estate_property_messages').get()).toEqual({count:0});expect(db.raw.prepare('SELECT COUNT(*) count FROM estate_jobs').get()).toEqual({count:0});
  });

  it('allocates distinct campaign and brand versions inside concurrent transactions',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),source=crypto.randomUUID(),enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    seedProperty(env,{id:'p1',address:'Concurrent versions',facts_status:'confirmed',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('active','org-a',1,'active','alice',?)").run(ts);
    const campaigns=await Promise.all(['campaign-version-a','campaign-version-b'].map(idempotencyKey=>Promise.resolve(app.fetch(accountRequest('/api/estate-agents/properties/p1/campaigns','POST',{revision:1,idempotencyKey}),env))));
    expect(campaigns.map(response=>response.status)).toEqual([202,202]);expect(db.raw.prepare("SELECT version FROM estate_campaigns WHERE property_id='p1' ORDER BY version").all()).toEqual([{version:1},{version:2}]);
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('sources','org-a',2,'draft','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES(?,'org-a','sources','logo','logo.png','image/png','logo-key',3,'digest','alice',?)").run(source,ts);
    const brands=await Promise.all(['brand-version-a','brand-version-b'].map(idempotencyKey=>Promise.resolve(app.fetch(accountRequest('/api/estate-agents/brand/analyse','POST',{assetIds:[source],idempotencyKey}),env))));
    expect(brands.map(response=>response.status)).toEqual([202,202]);expect(db.raw.prepare("SELECT version FROM estate_brand_versions WHERE id NOT IN ('active','sources') ORDER BY version").all()).toEqual([{version:3},{version:4}]);expect(enqueue).toHaveBeenCalledTimes(4);
  });

  it('allocates campaign versions within an agency when CRM property ids overlap',async()=>{
    const {env,db}=await environment();await enableDirect(db);await enableDirect(db,'org-b','bob');const ts=now(),enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    seedProperty(env,{id:'shared-property',organisation_id:'org-b',address:'Agency B property',facts_status:'confirmed',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('brand-a','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('brand-b','org-b',1,'active','bob',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('campaign-a','org-a','shared-property','brand-a',1,1,'ready','alice',?,'alice',?)").run(ts,ts);
    const created=await app.fetch(accountRequest('/api/estate-agents/properties/shared-property/campaigns','POST',{revision:1,idempotencyKey:'agency-b-campaign'},'bob'),env),createdBody=await created.json() as any;
    expect(created.status).toBe(202);expect(createdBody.campaign.version).toBe(1);
    const revised=await app.fetch(accountRequest(`/api/estate-agents/campaigns/${createdBody.campaign.id}`,'PATCH',{revision:1,idempotencyKey:'agency-b-revision'},'bob'),env);
    expect(revised.status).toBe(202);expect((await revised.json() as any).campaign.version).toBe(2);
    expect(db.raw.prepare("SELECT organisation_id,version FROM estate_campaigns WHERE property_id='shared-property' ORDER BY organisation_id,version").all()).toEqual([
      {organisation_id:'org-a',version:1},{organisation_id:'org-b',version:1},{organisation_id:'org-b',version:2},
    ]);
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it('rejects invalid campaign photograph layout before queuing a render',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),photo=crypto.randomUUID(),unknown=crypto.randomUUID(),enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    seedProperty(env,{id:'p1',address:'Photo validation',facts_status:'confirmed',created_at:ts,updated_at:ts});db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES(?,'org-a','p1','photo','photo.jpg','image/jpeg','photo-key',3,'digest','alice',?)").run(photo,ts);db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,asset_ids,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'draft',?,'alice',?,'alice',?)").run(JSON.stringify([photo]),ts,ts);
    const path='/api/estate-agents/campaigns/c1',base={revision:1,assetIds:[photo]};
    expect((await app.fetch(accountRequest(path,'PATCH',{...base,photoOrder:[photo,photo],idempotencyKey:'duplicate-photo-order'}),env)).status).toBe(400);
    expect((await app.fetch(accountRequest(path,'PATCH',{...base,crops:{[photo]:{x:.8,width:.5}},idempotencyKey:'invalid-photo-crop'}),env)).status).toBe(400);
    expect((await app.fetch(accountRequest(path,'PATCH',{...base,crops:{[unknown]:'centre'},idempotencyKey:'unknown-photo-crop'}),env)).status).toBe(400);
    expect(db.raw.prepare("SELECT COUNT(*) count FROM estate_jobs").get()).toEqual({count:0});expect(enqueue).not.toHaveBeenCalled();
  });
});
