import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import {
  socialVideoCoordinatorName,
  socialVideoLimits,
} from './social-video.js';
import { brandExportsMatchSpecification, campaignExportsMatchContent, exportManifestComplete, validGeneratedExport } from './estate-exports.js';
import { deleteEstateStorageObject } from './estate-storage-cleanup.js';
import { estateContentType } from './estate-content-type.js';
import { crmBrochureAlarmWorkMilliseconds, runCrmBrochureJob } from './crm-integration.js';
import { enrichVoiceSuggestions, runEstateTranscription } from './estate-voice.js';
import { bytesToBase64, integerLimit, now, safeFilename, sha256Hex } from './security.js';
import { crmPropertySuggest } from './crm-property-store.js';
import { estateSocialVideoContentSchema } from '@dsh-office/estate-agents/contracts';
import type { Env } from './types.js';
import {
  assertCampaignPropertyCurrent, assistantResult, assetRowsByIds, backgroundCanonical,
  brandResult, campaignResult, campaignRuntimeAssets, campaignSnapshotMatches,
  cleanupSocialVideoAttempt, commitSocialVideoAttempt, currentProperty,
  estateCampaignMaxBytes, estateJobCleanupMilliseconds, estateJobCoordinatorPrefix,
  estateJobWaitMilliseconds, extractionResult, inheritedSocialVideoNarration, isBrandSpecification,
  jobRowAccessGuard, json, readableBrandSpecification, readRuntimeAsset, socialVideoIssues,
  type AssetRow, type CampaignRow, type CampaignSnapshot, type EstateEnv,
  type EstateJobLease, type EstateRuntimeInput, type EstateRuntimeOutput,
  type ExtractionSnapshot, type JobRow, type SocialVideoNarrationCheckpoint,
} from './estate-agent-support.js';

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
      const runtimeAssets=job.type==='campaign_render'?await campaignRuntimeAssets(this.env,assets):[];
      if(job.type!=='campaign_render'){
        for(let offset=0;offset<assets.length;offset+=4){
          runtimeAssets.push(...await Promise.all(assets.slice(offset,offset+4).map(async asset=>({
            id:asset.id,filename:asset.filename,kind:asset.kind,contentType:asset.content_type,
            dataBase64:bytesToBase64(await readRuntimeAsset(this.env,asset)),
          }))));
        }
      }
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
