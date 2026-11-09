import { describe,expect,it,vi } from 'vitest';
import { handleEstateRuntimeRequest } from '../apps/gateway/src/estate-runtime-bridge.js';
import { now } from '../apps/gateway/src/security.js';
import type { WorkspaceRecord } from '../apps/gateway/src/types.js';
import { environment } from './helpers.js';

const workspace:WorkspaceRecord={id:'a'.repeat(32),organisation_id:'org-a',user_id:'alice',deleted_at:null};
const call=(env:any,path:string,method='GET',body?:unknown)=>handleEstateRuntimeRequest(new Request(`http://office.internal${path}`,{method,headers:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)}),env,workspace);
const enable=(db:any)=>db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,1,?,?)').run('org-a',now(),'alice');
const property=(db:any,id='p1',factsStatus='unconfirmed')=>db.raw.prepare("INSERT INTO estate_properties(id,organisation_id,marketing_type,address,facts_json,facts_status,revision,created_by,created_at,updated_by,updated_at) VALUES(?,'org-a','sale','1 Main Street','{\"bedrooms\":{\"value\":3}}',?,2,'alice',?,'alice',?)").run(id,factsStatus,now(),now());
const brand=(db:any)=>db.raw.prepare("INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at) VALUES('b1','org-a',1,'active','alice',?)").run(now());

describe('estate agents private-workspace bridge',()=>{
  it('returns an actionable Properties link when the plugin is disabled',async()=>{
    const {env}=await environment(),response=await call(env,'/estate-agents/properties');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({error:'Estate Agents is not enabled for this agency. Enable it in Properties before creating a brochure.',code:'estate_not_enabled',actionUrl:'https://office.example.com/#properties'});
  });

  it('lists only safe metadata and reveals facts only for the selected authorised property',async()=>{
    const {env,db}=await environment();enable(db);property(db);
    db.raw.prepare("INSERT INTO estate_properties(id,organisation_id,marketing_type,address,facts_json,created_by,created_at,updated_by,updated_at) VALUES('other','org-b','letting','Other agency','{\"secret\":true}','bob',?,'bob',?)").run(now(),now());
    const list=await call(env,'/estate-agents/properties'),listed=await list.json() as any;
    expect(listed.properties).toHaveLength(1);expect(listed.properties[0]).toMatchObject({id:'p1',address:'1 Main Street'});expect(listed.properties[0]).not.toHaveProperty('facts');
    const selected=await call(env,'/estate-agents/properties/p1'),detail=await selected.json() as any;
    expect(detail.property.facts).toEqual({bedrooms:{value:3}});expect(detail).not.toHaveProperty('messages');expect(detail).not.toHaveProperty('history');
    expect((await call(env,'/estate-agents/properties/other')).status).toBe(404);
  });

  it('accepts native tool identifiers containing underscores',async()=>{
    const {env,db}=await environment();enable(db);property(db,'property_123');
    const response=await call(env,'/estate-agents/properties/property_123');
    expect(response.status).toBe(200);
    expect((await response.json() as any).property.id).toBe('property_123');
  });

  it('reports the active-brand and confirmed-facts gates without changing either',async()=>{
    const {env,db}=await environment();enable(db);property(db);
    const blocked=await (await call(env,'/estate-agents/properties/p1/readiness')).json() as any;
    expect(blocked.readiness).toMatchObject({ready:false,activeBrandId:null,factsConfirmed:false});expect(blocked.readiness.blockers).toHaveLength(2);
    brand(db);db.raw.prepare("UPDATE estate_properties SET facts_status='confirmed',status='facts_confirmed' WHERE id='p1'").run();
    const ready=await (await call(env,'/estate-agents/properties/p1/readiness')).json() as any;
    expect(ready.readiness).toMatchObject({ready:true,activeBrandId:'b1',factsConfirmed:true,blockers:[]});
    expect(db.raw.prepare("SELECT status FROM estate_brand_versions WHERE id='b1'").get()).toEqual({status:'active'});
  });

  it('queues an idempotent campaign through the existing handler but exposes no approval or activation operation',async()=>{
    const {env,db}=await environment();enable(db);property(db,'p1','confirmed');brand(db);
    const enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
    const first=await call(env,'/estate-agents/properties/p1/campaigns','POST',{revision:2,idempotencyKey:'brochure-request-1'}),firstBody=await first.json() as any;
    expect(first.status).toBe(202);expect(firstBody).toMatchObject({campaign:{propertyRevision:2,status:'generating'},job:{status:'queued'},approvalRequired:true});expect(enqueue).toHaveBeenCalledOnce();
    const repeated=await call(env,'/estate-agents/properties/p1/campaigns','POST',{revision:2,idempotencyKey:'brochure-request-1'}),repeatedBody=await repeated.json() as any;
    expect(repeatedBody.job.id).toBe(firstBody.job.id);expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_campaigns WHERE property_id='p1'").get()).toEqual({count:1});
    expect((await call(env,`/estate-agents/campaigns/${firstBody.campaign.id}/approve`,'POST',{revision:1})).status).toBe(403);
    expect((await call(env,'/estate-agents/brand/b1/activate','POST',{revision:1})).status).toBe(403);
  });

  it('rejects malformed generation input at the internal boundary',async()=>{
    const {env,db}=await environment();enable(db);property(db,'p1','confirmed');brand(db);
    const response=await call(env,'/estate-agents/properties/p1/campaigns','POST',{revision:2});
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({error:'Invalid Estate Agents request.',code:'invalid_request',actionUrl:'https://office.example.com/#properties'});
  });

  it('reports the required brand budget and queues a campaign with a fitting property selection',async()=>{
    const {env,db}=await environment();enable(db);property(db,'p1','confirmed');brand(db);
    const enqueue=vi.fn();(env as any).ESTATE_JOBS={getByName:vi.fn(()=>({enqueue}))};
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
    const path='/estate-agents/properties/p1/campaigns';
    const rejected=await call(env,path,'POST',{revision:2,idempotencyKey:'brochure-over-budget'});
    expect(rejected.status).toBe(413);
    const accepted=await call(env,path,'POST',{revision:2,idempotencyKey:'brochure-selected',assetIds:[selected]});
    expect(accepted.status).toBe(202);
    const snapshot=db.raw.prepare("SELECT snapshot_json FROM estate_jobs WHERE type='campaign_render'").get();
    expect(JSON.parse(String(snapshot?.snapshot_json)).assetIds).toEqual([selected,brandAsset]);
    expect(enqueue).toHaveBeenCalledOnce();
  });

  it('returns campaign previews after a job succeeds and withholds final downloads before approval',async()=>{
    const {env,db}=await environment();enable(db);property(db,'p1','confirmed');brand(db);const ts=now();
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
});
