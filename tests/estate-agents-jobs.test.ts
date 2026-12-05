import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { EstateJob, processEstateJobs } from '../apps/gateway/src/estate-agents.js';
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

  it('retries oversized campaign photo outputs without preloading originals or altering R2',async()=>{
    const {env,db}=await environment();await enableDirect(db);const ts=now(),raw=new Uint8Array(11*1024*1024).fill(1),digest=await sha256Hex(raw),optimised=Uint8Array.from(atob(onePixelPng),character=>character.charCodeAt(0));
    seedProperty(env,{id:'p1',address:'High resolution home',status:'facts_confirmed',facts_status:'confirmed',created_at:ts,updated_at:ts});
    db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(ts);
    db.raw.prepare("INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at) VALUES('c1','org-a','p1','b1',1,1,'generating','alice',?,'alice',?)").run(ts,ts);
    const insert=db.raw.prepare("INSERT INTO estate_assets(id,organisation_id,property_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at) VALUES(?,'org-a','p1','photo',?,'image/jpeg',?,?,?,'alice',?)");
    insert.run('photo-a','a.jpg','photo-a',raw.length,digest,ts);insert.run('photo-b','b.jpg','photo-b',raw.length,digest,ts);
    db.raw.prepare("INSERT INTO estate_jobs(id,organisation_id,actor_user_id,type,target_id,status,snapshot_json,created_at,updated_at) VALUES('job-a','org-a','alice','campaign_render','c1','queued',?,?,?)").run(JSON.stringify({property:{id:'p1',revision:1},brand:{id:'b1',revision:1},assetIds:['photo-a','photo-b']}),ts,ts);
    const calls:string[]=[];
    const transform=vi.fn(({width}:{width:number})=>{
      calls.push(`transform:${width}`);
      return {output:vi.fn(()=>({
        contentType:()=> 'image/jpeg',
        response:()=>width===2400?new Response(new ReadableStream({start(controller){
          controller.enqueue(raw);
          controller.close();
        }})):new Response(optimised),
      }))};
    });
    env.ESTATE_IMAGES={input:vi.fn(()=>({transform}))} as unknown as ImagesBinding;
    let runtimeInput:any;
    (env as any).FILES={get:vi.fn(async(key:string)=>{
      calls.push(`get:${key}`);
      return {size:raw.length,arrayBuffer:async()=>raw.buffer};
    }),put:vi.fn(),delete:vi.fn()};
    (env as any).ESTATE_CONTAINERS={getByName:vi.fn(()=>({run:async(_id:string,input:any)=>{runtimeInput=input;return {result:{content:{headline:'Home',description:'Description',features:[],socialCaptions:['Home available'],approvalEmail:'Email'},issues:[]},files:[]};},cancel:vi.fn()}))};
    const values=new Map<string,unknown>(),storage={get:async(k:string)=>values.get(k),put:async(k:string,v:unknown)=>{values.set(k,v);},setAlarm:vi.fn()},job=estateJob({storage} as any,env);await job.enqueue('job-a');await job.alarm();
    const optimisedJobState=db.raw.prepare("SELECT status,error FROM estate_jobs WHERE id='job-a'").get() as {status:string;error:string|null};
    expect(optimisedJobState.status,optimisedJobState.error??undefined).toBe('succeeded');
    expect(calls).toEqual([
      'get:photo-a','transform:2400','get:photo-b','transform:2400',
      'get:photo-a','transform:1800','get:photo-b','transform:1800',
    ]);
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
    expect(db.raw.prepare("SELECT status,error FROM estate_jobs WHERE id='job-a'").get()).toMatchObject({status:'failed',error:expect.stringContaining('assets that cannot be resized exceed')});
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
    db.raw.prepare("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES('org-a','charlie','admin','active')").run();
    db.raw.prepare('INSERT INTO sessions(token_hash,user_id,organisation_id,expires_at,created_at) VALUES(?,?,?,?,?)').run(await hash('charlie'),'charlie','org-a',ts+3600,ts);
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
