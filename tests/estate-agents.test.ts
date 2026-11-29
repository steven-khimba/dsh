import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { EstateJob, estateCampaignInputBudget, processEstateJobs } from '../apps/gateway/src/estate-agents.js';
import { accountRequest as baseAccountRequest, environment as baseEnvironment, withSerialTransactions } from './helpers.js';
import { now } from '../apps/gateway/src/security.js';
import type { Env } from '../apps/gateway/src/types.js';

const estateCoordinators = new WeakMap<object, Map<string, EstateJob>>();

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

  it('loads byte-safe CRM pages and retains each cursor without repeating or skipping properties',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now();
    for(let index=0;index<250;index+=1)seedProperty(env,{id:`p${String(index).padStart(3,'0')}`,address:`${index} Paged Street`,created_at:ts+index,updated_at:ts+index});
    const original=env.CRM!.fetch.bind(env.CRM),fetch=vi.fn((request:Request)=>original(request));
    env.CRM={fetch} as unknown as Fetcher;
    const prepare=vi.spyOn(env.DB,'prepare');
    const listed=await app.fetch(accountRequest('/api/estate-agents/properties?limit=200'),env);
    expect(listed.status).toBe(200);
    const first=await listed.json() as any;
    expect(first.properties).toHaveLength(32);expect(first.next).toBe('p031');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls.filter(([sql])=>sql.includes('SELECT campaign.* FROM estate_campaigns'))).toHaveLength(1);
    const all=[...first.properties];let next:string|null=first.next;
    while(next){
      const page=await (await app.fetch(accountRequest(`/api/estate-agents/properties?limit=200&after=${next}`),env)).json() as any;
      all.push(...page.properties);next=page.next;
    }
    expect(all).toHaveLength(250);expect(new Set(all.map(property=>property.id)).size).toBe(250);
    expect(fetch).toHaveBeenCalledTimes(8);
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
      expect.objectContaining({id:'p1',coverPhotoUrl:'/api/estate-agents/properties/p1/assets/cover/thumbnail?v=2'}),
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
    const legacyPath = '/api/estate-agents/properties/p1/assets/a1/thumbnail';
    const path = `${legacyPath}?v=2`;

    expect((await app.fetch(accountRequest(path, 'GET', undefined, 'bob'), env)).status).toBe(404);
    expect((await app.fetch(accountRequest(path.replace('/p1/', '/wrong/')), env)).status).toBe(404);
    expect(get).not.toHaveBeenCalled();
    expect(match).not.toHaveBeenCalled();
    const response = await app.fetch(accountRequest(path), env);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/webp');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('vary')).toBeNull();
    expect(await response.text()).toBe('small WebP');
    expect(get).toHaveBeenCalledWith('original-key');
    expect(input).toHaveBeenCalledWith(source);
    expect(transform).toHaveBeenCalledWith({ width: 768, height: 768, fit: 'scale-down' });
    expect(output).toHaveBeenCalledWith({ format: 'image/webp', quality: 75, anim: false });

    const cached = await app.fetch(accountRequest(legacyPath), env);
    expect(cached.headers.get('cache-control')).toBe('no-store');
    expect(put.mock.calls[0]![1].headers.get('cache-control')).toBe('max-age=604800');
    expect(await cached.text()).toBe('small WebP');
    expect(get).toHaveBeenCalledTimes(1);
    expect(input).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
    expect((await app.fetch(accountRequest(path, 'GET', undefined, 'bob'), env)).status).toBe(404);
    expect((await app.fetch(accountRequest(legacyPath, 'GET', undefined, 'bob'), env)).status).toBe(404);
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

  it('rejects photos above the Images binding input limit before admitting an oversized campaign',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),photo=crypto.randomUUID();
    seedProperty(env,{id:'p1',address:'Oversized photograph',facts_status:'confirmed',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES(?,'org-a','p1','photo','large.jpg','image/jpeg','large-photo',?,'digest','alice',?)").run(photo,21*1024*1024,ts);
    const enqueue=vi.fn();
    env.ESTATE_IMAGES={input:vi.fn()} as unknown as ImagesBinding;
    (env as any).ESTATE_JOBS={getByName:()=>({enqueue})};
    expect(await estateCampaignInputBudget(env,'org-a','p1','b1')).toMatchObject({selectionRequired:true,optimisablePhotoBytes:0});
    const response=await app.fetch(accountRequest('/api/estate-agents/properties/p1/campaigns','POST',{revision:1,assetIds:[photo]}),env);
    expect(response.status).toBe(413);
    expect(enqueue).not.toHaveBeenCalled();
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

});
