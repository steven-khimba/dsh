import { Container } from '@cloudflare/containers';
import { z } from 'zod';
import type { Env } from './types.js';
import { boundedBody, canonicalJsonString, integerLimit, randomToken, sha256Hex, verifyBlob, boundedJson, decodeJsonBytes } from './security.js';
import { consumeModelRequest, privateWorkspace } from './db.js';
import { mergeProviderUsage, recordUserModelUsage, utcDay } from './model-usage.js';
import { modelConnection } from './model.js';
import { estateVoiceBroker } from './estate-voice.js';
import { videoOutputFormat } from './estate-exports.js';
import { deleteEstateStorageObject } from './estate-storage-cleanup.js';
import {
  socialVideoDailyNarrationCharacterLimit,
  socialVideoLimits,
  socialVideoMusic,
  socialVideoCoordinatorName,
  socialVideoVoices,
} from './social-video.js';

// Durable Object alarms stop after 15 minutes. CRM brochure alarms retain a
// three-minute margin for source verification, container startup, output
// validation, R2 persistence and the final database commit.
export const crmBrochureContainerTimeoutSeconds = 12 * 60;

async function beforeDeadline<T>(operation: Promise<T>, deadlineAt: number): Promise<T> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new Error('CRM property rendering exceeded its durable alarm budget');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('CRM property rendering exceeded its durable alarm budget')), remaining);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const modelInput = z.object({
  kind: z.enum(['vision', 'copy']), system: z.string().max(32000), prompt: z.string().max(300000),
  images: z.array(z.object({ data: z.string().max(12 * 1024 * 1024).regex(/^[A-Za-z0-9+/]*={0,2}$/), mimeType: z.enum(['image/png', 'image/jpeg']) }).strict()).max(24).optional(),
  maxTokens: z.number().int().min(1024).max(32768).optional(),
}).strict();
const maximumProviderResponseBytes = 4 * 1024 * 1024;

async function boundedProviderJson(response: Response): Promise<unknown> {
  const bytes = await boundedBody(response, maximumProviderResponseBytes);
  return decodeJsonBytes(bytes);
}

interface UploadReceipt { id: string; key: string; filename: string; kind: string; contentType: string; bytes: number; digest: string; epoch: string; verified: boolean }
const brokerSnapshotSchema = z.object({
  mode: z.literal('social_video'),
  sourceCampaignId: z.uuid().optional(),
  socialVideo: z.object({
    durations: z.array(z.union([z.literal(30), z.literal(60)])).min(1).max(2),
    music: z.looseObject({ id: z.string().min(1).max(100), sha256: z.string().length(64), bytes: z.number().int().positive() }),
    narration: z.object({ enabled: z.boolean(), voiceId: z.string().min(8).max(200).nullable() }).strict(),
    sources: z.array(z.object({
      id: z.string().min(1).max(100), filename: z.string().min(1).max(180), kind: z.string().min(1).max(30),
      contentType: z.string().min(1).max(100), bytes: z.number().int().positive(), digest: z.string().length(64),
    })).min(1).max(100),
  }).loose(),
});
const narrationRequestSchema = z.object({
  text: z.string().min(1).max(20000),
  voiceId: z.string().min(8).max(64),
  modelId: z.literal('eleven_multilingual_v2'),
}).strict();
const progressRequestSchema = z.object({
  stage: z.enum(['preparing', 'planning', 'narration', 'rendering', 'uploading', 'validating']),
  duration: z.union([z.literal(30), z.literal(60)]).nullable().optional(),
}).strict();
const checkpointRequestSchema = z.object({
  key: z.string().length(64),
  audioReceiptId: z.string().min(8),
  timing: z.string().max(20000),
}).strict();

/** Dedicated job container: no private workspace, browser route or provider secrets. */
export class EstateContainer extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = '20m';
  enableInternet = false;
  allowedHosts = ['office.internal'];
  private readonly providerRequests = new Set<AbortController>();
  private readonly brokerRequestCompletions = new Set<Promise<void>>();

  async run(jobId: string, input: unknown, timeoutCapSeconds?: number): Promise<unknown> {
    return this.runJob(jobId, input, 'estate_runtime_status', 'Property analysis or rendering failed', timeoutCapSeconds);
  }
  async runCrm(jobId: string, input: unknown, deadlineAt?: number): Promise<unknown> {
    return this.runJob(jobId, input, 'crm_estate_runtime_status', 'CRM property rendering failed',
      crmBrochureContainerTimeoutSeconds, deadlineAt);
  }
  private async runJob(jobId: string, input: unknown, event: string, fallbackError: string,
    timeoutCapSeconds?: number, absoluteDeadlineAt?: number): Promise<unknown> {
    const configuredDeadline = Date.now()
      + Math.min(integerLimit(this.env.MAX_RUN_SECONDS, 900, 86400), timeoutCapSeconds ?? 86400) * 1000;
    const deadlineAt = Math.min(configuredDeadline, absoluteDeadlineAt ?? Number.MAX_SAFE_INTEGER);
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(jobId)) throw new Error('Invalid job identity');
    const previous = await this.ctx.storage.get<string>('jobId');
    if (previous && previous !== jobId) throw new Error('Job identity mismatch');
    await this.ctx.storage.put('jobId', jobId);
    const job = await this.activeJob(jobId);
    const epoch = randomToken(); await this.ctx.storage.put('epoch', epoch);
    await this.setOutboundByHost('office.internal', 'estate', { jobId, epoch });
    await beforeDeadline(this.startAndWaitForPorts({ ports: [8080], startOptions: { envVars: { OFFICE_RUNTIME_MODE: 'estate', OFFICE_GATEWAY: 'http://office.internal',
      ...(this.env.ESTATE_BRIDGE_SECRET ? { ESTATE_BRIDGE_SECRET: this.env.ESTATE_BRIDGE_SECRET } : {}) } } }), deadlineAt);
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new Error('CRM property rendering exceeded its durable alarm budget');
    const jobInput = { ...(input as object) } as Record<string, unknown>;
    const review = jobInput.professional_review as Record<string, unknown> | undefined;
    const receipt = review?.confirmation_receipt as Record<string, unknown> | undefined;
    if (review && typeof receipt?.receipt_id === 'string') {
      // A final report needs a gateway-recorded confirmation bound to this
      // exact review payload. Unverifiable receipts are stripped, which makes
      // the renderer produce a draft instead of a final report.
      const { confirmation_receipt: _stripped, ...reviewWithoutReceipt } = review;
      const expectedDigest = await sha256Hex(new TextEncoder().encode(canonicalJsonString(reviewWithoutReceipt)));
      let receiptValid: boolean;
      try {
        const workspace = await privateWorkspace(this.env, { organisationId: job.organisation_id, userId: job.actor_user_id });
        const stub = this.env.WORKSPACES.getByName(workspace.id);
        await stub.initialise(workspace.id);
        const stored = await stub.valuationConfirmation(receipt.receipt_id);
        receiptValid = Boolean(stored && stored.payloadDigest === expectedDigest
          && stored.conversationId === receipt.conversation_id && stored.userId === job.actor_user_id);
      } catch { receiptValid = false; }
      if (!receiptValid) jobInput.professional_review = reviewWithoutReceipt;
    }
    const response = await this.containerFetch('http://container/job', { method: 'POST', headers: { 'content-type': 'application/json',
      ...(this.env.ESTATE_BRIDGE_SECRET ? { 'x-dsh-estate-secret': this.env.ESTATE_BRIDGE_SECRET } : {}) }, body: JSON.stringify({ ...jobInput, jobId }), signal: AbortSignal.timeout(remaining) }, 8080);
    console.log(JSON.stringify({ event, jobId, status: response.status }));
    if (!response.ok) {
      const detail = await response.json().catch(() => ({})) as { error?: string; retryable?: boolean };
      const permanent = detail.retryable === false || [400, 413, 422].includes(response.status);
      throw new Error(`${permanent ? 'Permanent job failure: ' : ''}${detail.error?.slice(0, 1000) || fallbackError}`);
    }
    return response.json();
  }
  async cancel(): Promise<void> {
    // Revoke the epoch first so no new broker request can enter, then abort and
    // drain requests that already passed the fence. Receipt cleanup is safe
    // only after this method resolves.
    await this.ctx.storage.delete('epoch');
    for (const request of this.providerRequests) request.abort();
    await Promise.allSettled([...this.brokerRequestCompletions]);
    this.providerRequests.clear();
    await this.destroy();
  }
  private async activeJob(jobId: string): Promise<{ organisation_id: string; actor_user_id: string }> {
    let job = await this.env.DB.prepare(`SELECT j.organisation_id,j.actor_user_id AS actor_user_id FROM estate_jobs j JOIN memberships m ON m.organisation_id=j.organisation_id AND m.user_id=j.actor_user_id JOIN organisations o ON o.id=j.organisation_id JOIN estate_settings es ON es.organisation_id=j.organisation_id WHERE j.id=? AND j.status='running' AND m.status='active' AND o.deleted_at IS NULL AND es.enabled=1`).bind(jobId).first<{ organisation_id: string; actor_user_id: string }>();
    job ??= await this.env.DB.prepare(`SELECT r.agency_id AS organisation_id,r.actor_user_id AS actor_user_id FROM dsh_brochure_reservations r JOIN memberships m ON m.organisation_id=r.agency_id AND m.user_id=r.actor_user_id JOIN organisations o ON o.id=r.agency_id JOIN estate_settings es ON es.organisation_id=r.agency_id WHERE r.job_id=? AND r.status='running' AND m.status='active' AND o.deleted_at IS NULL AND es.enabled=1`).bind(jobId).first<{ organisation_id: string; actor_user_id: string }>();
    if (!job) throw new Error('Property job access revoked');
    return job;
  }
  private async estateRequest(request:Request,jobId:string,epoch:string):Promise<Response>{
    const controller=new AbortController();
    let finish!:()=>void;
    const completion=new Promise<void>(resolve=>{finish=resolve;});
    // Register before the first await. Cancellation therefore drains requests
    // that passed dispatch but are still waiting for their DB authorisation.
    this.providerRequests.add(controller);
    this.brokerRequestCompletions.add(completion);
    try{
      if(epoch!==await this.ctx.storage.get('epoch')||jobId!==await this.ctx.storage.get('jobId'))return new Response('Stale job',{status:403});
      await this.activeJob(jobId);
      console.log(JSON.stringify({event:'estate_broker_authorised',jobId}));
      this.renewActivityTimeout();
      return await this.estateBroker(request,jobId,epoch);
    }finally{
      this.providerRequests.delete(controller);
      finish();
      this.brokerRequestCompletions.delete(completion);
    }
  }
  async model(request: Request, jobId: string, epoch: string): Promise<Response> {
    if(new URL(request.url).pathname.startsWith('/estate/'))return this.estateRequest(request,jobId,epoch);
    if (epoch !== await this.ctx.storage.get('epoch') || jobId !== await this.ctx.storage.get('jobId')) return new Response('Stale job', { status: 403 });
    const job = await this.activeJob(jobId);
    console.log(JSON.stringify({ event: 'estate_broker_authorised', jobId }));
    this.renewActivityTimeout();
    if (new URL(request.url).pathname.startsWith('/voice/')) {
      const controller = new AbortController();
      this.providerRequests.add(controller);
      try {
        return await estateVoiceBroker(request, this.env, jobId, controller.signal, async () =>
          !controller.signal.aborted && epoch === await this.ctx.storage.get('epoch'));
      } finally {
        this.providerRequests.delete(controller);
      }
    }
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/model') return new Response('Not permitted', { status: 403 });
    let raw: unknown;
    try { raw = await boundedJson(request, 32 * 1024 * 1024); }
    catch { return Response.json({ error: { code: 'unprocessable', message: 'The selected sources exceed the model processing limit or contain an invalid request' } }, { status: 422 }); }
    const parsed = modelInput.safeParse(raw);
    if (!parsed.success) return Response.json({ error: { code: 'unprocessable', message: 'The selected sources exceed the model processing limit; select fewer source files' } }, { status: 422 });
    const input = parsed.data;
    const providerRequest = new AbortController();
    this.providerRequests.add(providerRequest);
    try {
      if (epoch !== await this.ctx.storage.get('epoch') || providerRequest.signal.aborted) return new Response('Stale job', { status: 403 });
      // Configuration must be proven before quota is consumed, otherwise a
      // misconfigured deploy burns the agency's daily model allowance on retries.
      if (input.kind === 'vision' && !this.env.OPENROUTER_API_KEY) return new Response('Visual analysis is not configured', { status: 503 });
      if (input.kind !== 'vision' && !modelConnection(this.env)) return new Response('Copy model is not configured', { status: 503 });
      const quotaAvailable = await consumeModelRequest(this.env, job.organisation_id);
      if (epoch !== await this.ctx.storage.get('epoch') || providerRequest.signal.aborted) return new Response('Stale job', { status: 403 });
      if (!quotaAvailable) return Response.json({ error: { code: 'unprocessable', message: 'Your agency has reached its daily model request limit. Retry after midnight UTC.' } }, { status: 422 });
      const track = (promise: Promise<unknown>) => { if (typeof this.ctx.waitUntil === 'function') this.ctx.waitUntil(promise); };
      const usageDay = utcDay();
      track(recordUserModelUsage(this.env, {
        organisationId: job.organisation_id, userId: job.actor_user_id, day: usageDay, requests: 1,
      }));
      const maxTokens = input.maxTokens ?? 16384;
      let endpoint: string; let body: unknown; let headers: Record<string, string>;
      if (input.kind === 'vision') {
        if (!this.env.OPENROUTER_API_KEY) return new Response('Visual analysis is not configured', { status: 503 });
        endpoint = 'https://openrouter.ai/api/v1/chat/completions';
        headers = { 'content-type': 'application/json', authorization: `Bearer ${this.env.OPENROUTER_API_KEY}` };
        body = { model: this.env.ESTATE_VISION_MODEL || 'google/gemini-2.5-flash', max_tokens: maxTokens, stream: false,
          messages: [{ role: 'system', content: input.system }, { role: 'user', content: [{ type: 'text', text: input.prompt }, ...(input.images ?? []).map(image => ({ type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.data}` } }))] }], response_format: { type: 'json_object' } };
      } else {
        const connection = modelConnection(this.env); if (!connection) return new Response('Copy model is not configured', { status: 503 });
        endpoint = connection.endpoint;
        headers = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...(connection.provider === 'openrouter' ? { authorization: `Bearer ${connection.apiKey}` } : { 'x-api-key': connection.apiKey }) };
        body = { model: connection.upstreamModel, max_tokens: maxTokens, stream: false, system: input.system, messages: [{ role: 'user', content: input.prompt }] };
      }
      console.log(JSON.stringify({ event: 'estate_provider_request', jobId, kind: input.kind, budget: maxTokens }));
      const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.any([providerRequest.signal, AbortSignal.timeout(240000)]) });
      console.log(JSON.stringify({ event: 'estate_provider_status', jobId, status: response.status }));
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        return Response.json({ error: { code: 'unprocessable', message: 'The model provider returned an unexpected redirect' } }, { status: 422 });
      }
      if (!response.ok) {
        const permanent = [400, 401, 402, 403, 404, 422].includes(response.status);
        const error = response.status === 402 ? 'The model provider account needs credit before this job can continue' : [401, 403].includes(response.status) ? 'The model provider rejected the configured credentials' : permanent ? 'The model provider rejected the configured model or request' : response.status === 429 ? 'The model provider rate limit was reached; retry later' : 'The model provider could not complete this job';
        return Response.json({ error }, { status: permanent ? 422 : response.status === 429 ? 429 : 502 });
      }
      const result = await boundedProviderJson(response) as { choices?: { finish_reason?: string; message?: { content?: string } }[]; content?: { type: string; text?: string }[]; stop_reason?: string; usage?: Record<string, unknown> };
      const usage = Object.fromEntries(Object.entries(result.usage ?? {}).filter(([key, value]) => ['input_tokens','output_tokens','prompt_tokens','completion_tokens','total_tokens'].includes(key) && typeof value === 'number' && Number.isFinite(value)));
      console.log(JSON.stringify({ event: 'estate_model_usage', jobId, kind: input.kind, budget: maxTokens, usage }));
      const tokens = mergeProviderUsage(undefined, result.usage);
      if (tokens) track(recordUserModelUsage(this.env, {
        organisationId: job.organisation_id, userId: job.actor_user_id, day: usageDay, usage: tokens,
      }));
      if (result.stop_reason === 'max_tokens' || result.choices?.[0]?.finish_reason === 'length') return Response.json({ error: { code: 'unprocessable', message: 'Model output exceeded its budget; reduce the input or increase the configured budget' } }, { status: 422 });
      const text = input.kind === 'vision' ? result.choices?.[0]?.message?.content : result.content?.filter(item => item.type === 'text').map(item => item.text ?? '').join('');
      if (!text) return Response.json({ error: { code: 'bad_gateway', message: 'Model returned no usable content' } }, { status: 502 });
      await this.activeJob(jobId);
      if (epoch !== await this.ctx.storage.get('epoch') || providerRequest.signal.aborted) return new Response('Stale job', { status: 403 });
      return Response.json({ text }, { headers: { 'cache-control': 'no-store' } });
    } catch (error) {
      if (providerRequest.signal.aborted) return new Response('Stale job', { status: 403 });
      throw error;
    } finally { this.providerRequests.delete(providerRequest); }
  }

  /**
   * Social video broker: source downloads, curated music, narration synthesis,
   * provisional uploads, checkpoints and progress. Every operation is fenced by
   * job identity, the run epoch and the database's running state, and provider
   * credentials never leave the gateway.
   */
  async estateBroker(request: Request, jobId: string, epoch: string): Promise<Response> {
    if (epoch !== await this.ctx.storage.get('epoch') || jobId !== await this.ctx.storage.get('jobId')) return new Response('Stale job', { status: 403 });
    const job = await this.activeJob(jobId);
    const url = new URL(request.url), path = url.pathname;
    const row = await this.env.DB.prepare("SELECT status,attempts,target_id,snapshot_json FROM estate_jobs WHERE id=? AND organisation_id=? AND type='campaign_render'").bind(jobId, job.organisation_id).first<{ status: string; attempts: number; target_id: string; snapshot_json: string }>();
    if (!row || row.status !== 'running') return new Response('Job is not running', { status: 403 });
    const snapshot = brokerSnapshotSchema.safeParse(JSON.parse(row.snapshot_json));
    if (!snapshot.success) return Response.json({ error: { code: 'forbidden', message: 'This job is not a social video generation.' } }, { status: 403 });
    const social = snapshot.data.socialVideo;
    const coordinator = this.env.ESTATE_JOBS.getByName(socialVideoCoordinatorName(job.organisation_id)) as unknown as {
      svReserveNarration(input: { organisationId: string; characters: number; limit: number }): Promise<{ ok: boolean; used: number }>;
      svProgress(input: { organisationId: string; jobId: string; attempt: number; stage: string; duration?: number | null }): Promise<void>;
      svRecordCheckpoint(input: { organisationId: string; jobId: string; key: string; audioReceiptId: string; timing: string }): Promise<void>;
      svCheckpoints(input: { organisationId: string; jobId: string }): Promise<Array<{ key: string; audioReceiptId: string; timing: string }>>;
    };

    const sourceMatch = /^\/estate\/source\/([A-Za-z0-9-]{1,100})$/.exec(path);
    if (request.method === 'GET' && sourceMatch) {
      const source = social.sources.find(entry => entry.id === sourceMatch[1]);
      if (!source) return new Response('Source not part of this job snapshot', { status: 403 });
      const asset = await this.env.DB.prepare('SELECT storage_key FROM estate_assets WHERE id=? AND organisation_id=? AND deleted_at IS NULL AND delete_requested_at IS NULL').bind(source.id, job.organisation_id).first<{ storage_key: string }>();
      if (!asset) return new Response('Source asset unavailable', { status: 409 });
      const object = await this.env.FILES.get(asset.storage_key);
      if (!object) return new Response('Source asset could not be restored', { status: 503 });
      if (typeof object.size === 'number' && object.size !== source.bytes) { await object.body.cancel(); return new Response('Source failed integrity validation', { status: 503 }); }
      const bytes = await boundedBody(new Response(object.body), socialVideoLimits.perImageBytes);
      if (!await verifyBlob(bytes, source.bytes, source.digest)) return new Response('Source failed integrity validation', { status: 503 });
      return new Response(bytes, { headers: { 'content-type': source.contentType, 'x-asset-filename': source.filename, 'cache-control': 'no-store' } });
    }

    const musicMatch = /^\/estate\/music\/([A-Za-z0-9._-]{1,100})$/.exec(path);
    if (request.method === 'GET' && musicMatch) {
      if (musicMatch[1] !== social.music.id) return new Response('Track not part of this job snapshot', { status: 403 });
      const track = socialVideoMusic(this.env).tracks.find(entry => entry.id === social.music.id);
      if (!track) return new Response('Track not in the catalogue', { status: 404 });
      const object = await this.env.FILES.get(track.storageKey);
      if (!object) return new Response('Track could not be restored', { status: 503 });
      if (typeof object.size === 'number' && object.size !== track.bytes) { await object.body.cancel(); return new Response('Track failed integrity validation', { status: 503 }); }
      const bytes = await boundedBody(new Response(object.body), track.bytes);
      if (!await verifyBlob(bytes, track.bytes, track.sha256)) return new Response('Track failed integrity validation', { status: 503 });
      return new Response(bytes, { headers: { 'content-type': 'audio/mpeg', 'cache-control': 'no-store' } });
    }

    if (request.method === 'GET' && path === '/estate/checkpoints') {
      const checkpoints = await coordinator.svCheckpoints({ organisationId: job.organisation_id, jobId }).catch(() => []);
      return Response.json(checkpoints, { headers: { 'cache-control': 'no-store' } });
    }

    const artifactMatch = /^\/estate\/artifact\/([A-Za-z0-9-]{8,100})$/.exec(path);
    if (request.method === 'GET' && artifactMatch) {
      // Retry attempts of the same job may reuse retained internal artefacts.
      const receipt = await this.ctx.storage.get<UploadReceipt>(`sv:receipt:${artifactMatch[1]}`);
      if (receipt?.verified) {
        if (receipt.kind !== 'video-narration' || receipt.contentType !== 'audio/mpeg') return new Response('Artefact not found', { status: 404 });
        if (!Number.isSafeInteger(receipt.bytes) || receipt.bytes < 1 || receipt.bytes > 2 * 1024 * 1024 || !/^[0-9a-f]{64}$/.test(receipt.digest)) {
          return new Response('Artefact failed integrity validation', { status: 503 });
        }
        const object = await this.env.FILES.get(receipt.key);
        if (!object) return new Response('Artefact could not be restored', { status: 503 });
        if(typeof object.size==='number'&&object.size!==receipt.bytes){await object.body.cancel();return new Response('Artefact failed integrity validation',{status:503});}
        const bytes=await boundedBody(new Response(object.body),2*1024*1024);
        if(!await verifyBlob(bytes,receipt.bytes,receipt.digest))return new Response('Artefact failed integrity validation',{status:503});
        return new Response(bytes, { headers: { 'content-type': receipt.contentType, 'cache-control': 'no-store' } });
      }
      // A regenerated campaign may reuse narration from its explicit source
      // campaign. Resolve the opaque file id inside the organisation/property
      // boundary; storage keys never cross the broker contract.
      if (!snapshot.data.sourceCampaignId) return new Response('Artefact not found', { status: 404 });
      const inherited = await this.env.DB.prepare(`
        SELECT file.storage_key,file.bytes,file.digest,file.content_type
        FROM estate_campaign_files file
        JOIN estate_campaigns source ON source.id=file.campaign_id AND source.organisation_id=file.organisation_id
        JOIN estate_campaigns target ON target.id=? AND target.organisation_id=source.organisation_id AND target.property_id=source.property_id
        WHERE file.id=? AND file.organisation_id=? AND source.id=?
          AND file.kind='video-narration' AND file.content_type='audio/mpeg'
          AND json_extract(source.content_json,'$.kind')='social_video'
      `).bind(row.target_id,artifactMatch[1],job.organisation_id,snapshot.data.sourceCampaignId).first<{storage_key:string;bytes:number;digest:string;content_type:string}>();
      if (!inherited) return new Response('Artefact not found', { status: 404 });
      if (!Number.isSafeInteger(inherited.bytes)||inherited.bytes<1||inherited.bytes>2*1024*1024||!/^[0-9a-f]{64}$/.test(inherited.digest)) return new Response('Artefact failed integrity validation', { status: 503 });
      const object = await this.env.FILES.get(inherited.storage_key);
      if (!object) return new Response('Artefact could not be restored', { status: 503 });
      if(typeof object.size==='number'&&object.size!==inherited.bytes){await object.body.cancel();return new Response('Artefact failed integrity validation',{status:503});}
      const bytes=await boundedBody(new Response(object.body),2*1024*1024);
      if(!await verifyBlob(bytes,inherited.bytes,inherited.digest))return new Response('Artefact failed integrity validation',{status:503});
      return new Response(bytes, { headers: { 'content-type': inherited.content_type, 'cache-control': 'no-store' } });
    }

    if (request.method === 'POST' && path === '/estate/narration') {
      if (!this.env.ELEVENLABS_API_KEY) return new Response('Narration is not configured', { status: 503 });
      const input = narrationRequestSchema.safeParse(await boundedBody(request, 1024 * 1024).then(bytes => decodeJsonBytes(bytes) as unknown).catch(() => null));
      if (!input.success) return Response.json({ error: { code: 'unprocessable', message: 'Invalid narration request' } }, { status: 422 });
      if (!social.narration.enabled || input.data.voiceId !== social.narration.voiceId) return new Response('Voice not part of this job snapshot', { status: 403 });
      if (!socialVideoVoices().voices.some(voice => voice.id === input.data.voiceId)) return new Response('Voice not approved', { status: 403 });
      const reservation = await coordinator.svReserveNarration({ organisationId: job.organisation_id, characters: input.data.text.length, limit: socialVideoDailyNarrationCharacterLimit(this.env) });
      if (!reservation.ok) return Response.json({ error: { code: 'rate_limited', message: 'The daily narration limit was reached for this agency. Try again tomorrow.' } }, { status: 429 });
      const providerRequest = new AbortController();
      this.providerRequests.add(providerRequest);
      try {
        if (epoch !== await this.ctx.storage.get('epoch') || providerRequest.signal.aborted) return new Response('Stale job', { status: 403 });
        const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${input.data.voiceId}/with-timestamps?output_format=mp3_44100_128`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'xi-api-key': this.env.ELEVENLABS_API_KEY },
          body: JSON.stringify({ text: input.data.text, model_id: input.data.modelId }),
          signal: AbortSignal.any([providerRequest.signal, AbortSignal.timeout(120000)]),
        });
        if (!response.ok) {
          const permanent = [400, 401, 403, 404, 422].includes(response.status);
          return Response.json({ error: response.status === 401 ? 'The narration provider rejected the configured credentials' : 'Narration synthesis could not be completed' }, { status: permanent ? 422 : 502 });
        }
        const value = await boundedBody(response, 16 * 1024 * 1024);
        const parsed = z.object({
          audio_base64: z.string().min(10).max(16 * 1024 * 1024),
          alignment: z.object({
            characters: z.array(z.string()).max(20000),
            character_start_times_seconds: z.array(z.number().nonnegative()).max(20000),
            character_end_times_seconds: z.array(z.number().nonnegative()).max(20000),
          }),
        }).loose().safeParse(decodeJsonBytes(value));
        if (!parsed.success || parsed.data.alignment.characters.length !== parsed.data.alignment.character_start_times_seconds.length
          || parsed.data.alignment.characters.length !== parsed.data.alignment.character_end_times_seconds.length) {
          return Response.json({ error: { code: 'bad_gateway', message: 'Narration synthesis returned unusable timing' } }, { status: 502 });
        }
        await this.activeJob(jobId);
        if (epoch !== await this.ctx.storage.get('epoch') || providerRequest.signal.aborted) return new Response('Stale job', { status: 403 });
        return Response.json({
          audioBase64: parsed.data.audio_base64,
          alignment: { characters: parsed.data.alignment.characters, starts: parsed.data.alignment.character_start_times_seconds, ends: parsed.data.alignment.character_end_times_seconds },
        }, { headers: { 'cache-control': 'no-store' } });
      } catch (error) {
        if (providerRequest.signal.aborted) return new Response('Stale job', { status: 403 });
        // A timeout after the request was sent may still have been accepted and
        // billed; the reserved characters are deliberately not refunded.
        throw error;
      } finally { this.providerRequests.delete(providerRequest); }
    }

    if (request.method === 'POST' && path === '/estate/progress') {
      const input = progressRequestSchema.safeParse(await boundedBody(request, 256 * 1024).then(bytes => decodeJsonBytes(bytes) as unknown).catch(() => null));
      if (!input.success) return Response.json({ error: { code: 'unprocessable', message: 'Invalid progress update' } }, { status: 422 });
      await coordinator.svProgress({ organisationId: job.organisation_id, jobId, attempt: row.attempts, stage: input.data.stage, duration: input.data.duration ?? null }).catch(() => undefined);
      return Response.json({ ok: true });
    }

    if (request.method === 'POST' && path === '/estate/checkpoint') {
      const input = checkpointRequestSchema.safeParse(await boundedBody(request, 256 * 1024).then(bytes => decodeJsonBytes(bytes) as unknown).catch(() => null));
      if (!input.success) return Response.json({ error: { code: 'unprocessable', message: 'Invalid checkpoint' } }, { status: 422 });
      await coordinator.svRecordCheckpoint({ organisationId: job.organisation_id, jobId, ...input.data }).catch(() => undefined);
      return Response.json({ ok: true });
    }

    if (request.method === 'POST' && path === '/estate/upload') {
      const filename = request.headers.get('x-filename') ?? '', kind = request.headers.get('x-kind') ?? '', contentType = (request.headers.get('x-content-type') ?? '').toLowerCase();
      const declaredBytes = Number(request.headers.get('x-bytes') ?? ''), digest = request.headers.get('x-digest') ?? '';
      const format = videoOutputFormat(filename);
      if (!format || format[0] !== kind || format[1] !== contentType) return Response.json({ error: { code: 'unprocessable', message: 'Unexpected output identity' } }, { status: 422 });
      const durationMatch = /^social-video-(30|60)(?:-cover)?\.(?:mp4|jpg)$/.exec(filename);
      if (durationMatch && !social.durations.includes(Number(durationMatch[1]) as 30 | 60)) return Response.json({ error: { code: 'unprocessable', message: 'Output for an unrequested duration' } }, { status: 422 });
      const cap = kind === 'video' ? socialVideoLimits.maxMp4Bytes : kind === 'video-cover' ? socialVideoLimits.maxCoverBytes : kind === 'video-render-manifest' ? 64 * 1024 : 2 * 1024 * 1024;
      if (!Number.isSafeInteger(declaredBytes) || declaredBytes < 1 || declaredBytes > cap) return Response.json({ error: { code: 'payload_too_large', message: 'Output exceeds its size bound' } }, { status: 413 });
      if (!/^[0-9a-f]{64}$/.test(digest)) return Response.json({ error: { code: 'unprocessable', message: 'Output digest is invalid' } }, { status: 422 });
      const identity = `${digest}:${filename}`;
      const existingId = await this.ctx.storage.get<string>(`sv:identity:${identity}`);
      if (existingId) {
        const existing = await this.ctx.storage.get<UploadReceipt>(`sv:receipt:${existingId}`);
        // A repeated identical upload returns the existing verified receipt. If
        // the first request stopped after persisting its intent, the retry
        // completes the same attempt-scoped object before returning it.
        if (!existing || existing.bytes !== declaredBytes || existing.filename !== filename || existing.kind !== kind
          || existing.contentType !== contentType || existing.digest !== digest) {
          return Response.json({ error: { code: 'conflict', message: 'This output identity is already claimed' } }, { status: 409 });
        }
        const bytes = await boundedBody(request, cap);
        if (!await verifyBlob(bytes, declaredBytes, digest)) return Response.json({ error: { code: 'conflict', message: 'Repeated upload did not match its receipt' } }, { status: 409 });
        if (!existing.verified) {
          await this.env.FILES.put(existing.key, bytes, { httpMetadata: { contentType } });
          const verified = { ...existing, verified: true };
          await this.ctx.storage.put(`sv:receipt:${existingId}`, verified);
          return Response.json(this.receiptView(verified));
        }
        return Response.json(this.receiptView(existing));
      }
      // Persist the upload intent before accepting bytes.
      const id = crypto.randomUUID();
      const key = `estate/${job.organisation_id}/campaign/${row.target_id}/${jobId}/${epoch}/${digest}-${encodeURIComponent(filename)}`;
      const receipt: UploadReceipt = { id, key, filename, kind, contentType, bytes: declaredBytes, digest, epoch, verified: false };
      await this.ctx.storage.put(`sv:receipt:${id}`, receipt);
      await this.ctx.storage.put(`sv:identity:${identity}`, id);
      const bytes = await boundedBody(request, cap);
      if (!await verifyBlob(bytes, declaredBytes, digest)) {
        await this.ctx.storage.delete(`sv:receipt:${id}`);
        await this.ctx.storage.delete(`sv:identity:${identity}`);
        return Response.json({ error: { code: 'unprocessable', message: 'Output failed integrity validation' } }, { status: 422 });
      }
      await this.env.FILES.put(key, bytes, { httpMetadata: { contentType } });
      const verified = { ...receipt, verified: true };
      await this.ctx.storage.put(`sv:receipt:${id}`, verified);
      console.log(JSON.stringify({ event: 'social_video_upload', jobId, kind, bytes: declaredBytes }));
      return Response.json(this.receiptView(verified));
    }

    return new Response('Not permitted', { status: 403 });
  }

  private receiptView(receipt: UploadReceipt) {
    return { id: receipt.id, key: receipt.key, filename: receipt.filename, kind: receipt.kind, contentType: receipt.contentType, bytes: receipt.bytes, digest: receipt.digest };
  }

  /** Delete this job's provisional upload objects; the deletion queue catches R2 failures. */
  async svCleanupReceipts(): Promise<void> {
    const jobId = await this.ctx.storage.get<string>('jobId');
    const receipts = await this.ctx.storage.list<UploadReceipt>({ prefix: 'sv:receipt:' });
    if (!receipts.size) {
      await this.ctx.storage.deleteAll();
      return;
    }
    if (!jobId) throw new Error('Social video cleanup is missing its job identity');
    const job = await this.env.DB.prepare('SELECT organisation_id FROM estate_jobs WHERE id=?').bind(jobId).first<{ organisation_id: string }>();
    if (!job) throw new Error('Social video cleanup could not resolve its organisation');
    for (const receipt of receipts.values()) {
      // Only discard the durable receipt after R2 deletion succeeds or the
      // D1 deletion queue has accepted responsibility for retrying it.
      await deleteEstateStorageObject(this.env, job.organisation_id, receipt.key, receipt.bytes);
    }
    await this.ctx.storage.deleteAll();
  }
  /**
   * Retire broker metadata after publication. Objects referenced by the
   * succeeded campaign remain; any superseded attempt objects are reclaimed.
   */
  async svCommitReceipts(jobId: string): Promise<void> {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(jobId)) throw new Error('Invalid job identity');
    const storedJobId = await this.ctx.storage.get<string>('jobId');
    if (storedJobId && storedJobId !== jobId) throw new Error('Job identity mismatch');
    const job = await this.env.DB.prepare(`SELECT organisation_id,target_id FROM estate_jobs
      WHERE id=? AND type='campaign_render' AND status='succeeded'
        AND json_extract(snapshot_json,'$.mode')='social_video'`)
      .bind(jobId).first<{ organisation_id: string; target_id: string }>();
    if (!job) throw new Error('Social video commit is not durably published');
    const committed = await this.env.DB.prepare(`SELECT storage_key FROM estate_campaign_files
      WHERE campaign_id=? AND organisation_id=?`).bind(job.target_id, job.organisation_id).all<{ storage_key: string }>();
    const committedKeys = new Set(committed.results.map(file => file.storage_key));
    const receipts = await this.ctx.storage.list<UploadReceipt>({ prefix: 'sv:receipt:' });
    for (const receipt of receipts.values()) {
      if (!committedKeys.has(receipt.key)) {
        await deleteEstateStorageObject(this.env, job.organisation_id, receipt.key, receipt.bytes);
      }
    }
    await this.ctx.storage.deleteAll();
  }
  static { this.outboundHandlers = { estate: async (request: Request, env: Env, context: { containerId: string; params?: unknown }) => {
    const { jobId, epoch } = z.object({ jobId: z.string(), epoch: z.string() }).parse(context.params);
    const stub = env.ESTATE_CONTAINERS.getByName(jobId);
    if (stub.id.toString() !== context.containerId) return new Response('Container identity mismatch', { status: 403 });
    try { return await stub.model(request, jobId, epoch); } catch (error) { console.error(JSON.stringify({ event: 'estate_broker_error', jobId, category: error instanceof Error ? error.name : 'Unknown', frames: error instanceof Error ? error.stack?.split('\n').slice(1, 4) : [] })); return Response.json({ error: { code: 'unavailable', message: 'Property job is unavailable' } }, { status: 503 }); }
  } }; }
}
