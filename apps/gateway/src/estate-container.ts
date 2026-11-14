import { Container } from '@cloudflare/containers';
import { z } from 'zod';
import type { Env } from './types.js';
import { boundedBody, integerLimit, randomToken } from './security.js';
import { consumeModelRequest } from './db.js';
import { modelConnection } from './model.js';
import { estateVoiceBroker } from './estate-voice.js';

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
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
}

/** Dedicated job container: no private workspace, browser route or provider secrets. */
export class EstateContainer extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = '20m';
  enableInternet = false;
  allowedHosts = ['office.internal'];
  private readonly providerRequests = new Set<AbortController>();

  async run(jobId: string, input: unknown): Promise<unknown> {
    return this.runJob(jobId, input, 'estate_runtime_status', 'Property analysis or rendering failed');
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
    await this.activeJob(jobId);
    const epoch = randomToken(); await this.ctx.storage.put('epoch', epoch);
    await this.setOutboundByHost('office.internal', 'estate', { jobId, epoch });
    await beforeDeadline(this.startAndWaitForPorts({ ports: [8080], startOptions: { envVars: { OFFICE_RUNTIME_MODE: 'estate', OFFICE_GATEWAY: 'http://office.internal' } } }), deadlineAt);
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new Error('CRM property rendering exceeded its durable alarm budget');
    const response = await this.containerFetch('http://container/job', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...(input as object), jobId }), signal: AbortSignal.timeout(remaining) }, 8080);
    console.log(JSON.stringify({ event, jobId, status: response.status }));
    if (!response.ok) {
      const detail = await response.json().catch(() => ({})) as { error?: string; retryable?: boolean };
      const permanent = detail.retryable === false || [400, 413, 422].includes(response.status);
      throw new Error(`${permanent ? 'Permanent job failure: ' : ''}${detail.error?.slice(0, 1000) || fallbackError}`);
    }
    return response.json();
  }
  async cancel(): Promise<void> {
    for (const request of this.providerRequests) request.abort();
    this.providerRequests.clear();
    try { await this.ctx.storage.delete('epoch'); }
    finally { await this.destroy(); }
  }
  private async activeJob(jobId: string): Promise<{ organisation_id: string }> {
    let job = await this.env.DB.prepare(`SELECT j.organisation_id FROM estate_jobs j JOIN memberships m ON m.organisation_id=j.organisation_id AND m.user_id=j.actor_user_id JOIN organisations o ON o.id=j.organisation_id JOIN estate_settings es ON es.organisation_id=j.organisation_id WHERE j.id=? AND j.status='running' AND m.status='active' AND o.deleted_at IS NULL AND es.enabled=1`).bind(jobId).first<{ organisation_id: string }>();
    job ??= await this.env.DB.prepare(`SELECT r.agency_id AS organisation_id FROM crm_brochure_reservations r JOIN memberships m ON m.organisation_id=r.agency_id AND m.user_id=r.actor_user_id JOIN organisations o ON o.id=r.agency_id JOIN estate_settings es ON es.organisation_id=r.agency_id WHERE r.job_id=? AND r.status='running' AND m.status='active' AND o.deleted_at IS NULL AND es.enabled=1`).bind(jobId).first<{ organisation_id: string }>();
    if (!job) throw new Error('Property job access revoked');
    return job;
  }
  async model(request: Request, jobId: string, epoch: string): Promise<Response> {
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
    try { raw = JSON.parse(new TextDecoder().decode(await boundedBody(request, 32 * 1024 * 1024))); }
    catch { return Response.json({ error: 'The selected sources exceed the model processing limit or contain an invalid request' }, { status: 422 }); }
    const parsed = modelInput.safeParse(raw);
    if (!parsed.success) return Response.json({ error: 'The selected sources exceed the model processing limit; select fewer source files' }, { status: 422 });
    const input = parsed.data;
    const providerRequest = new AbortController();
    this.providerRequests.add(providerRequest);
    try {
      if (epoch !== await this.ctx.storage.get('epoch') || providerRequest.signal.aborted) return new Response('Stale job', { status: 403 });
      const quotaAvailable = await consumeModelRequest(this.env, job.organisation_id);
      if (epoch !== await this.ctx.storage.get('epoch') || providerRequest.signal.aborted) return new Response('Stale job', { status: 403 });
      if (!quotaAvailable) return new Response('Daily model limit reached', { status: 429 });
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
        return Response.json({ error: 'The model provider returned an unexpected redirect' }, { status: 422 });
      }
      if (!response.ok) {
        const permanent = [400, 401, 402, 403, 404, 422].includes(response.status);
        const error = response.status === 402 ? 'The model provider account needs credit before this job can continue' : [401, 403].includes(response.status) ? 'The model provider rejected the configured credentials' : permanent ? 'The model provider rejected the configured model or request' : response.status === 429 ? 'The model provider rate limit was reached; retry later' : 'The model provider could not complete this job';
        return Response.json({ error }, { status: permanent ? 422 : response.status === 429 ? 429 : 502 });
      }
      const result = await boundedProviderJson(response) as { choices?: { finish_reason?: string; message?: { content?: string } }[]; content?: { type: string; text?: string }[]; stop_reason?: string; usage?: Record<string, unknown> };
      const usage = Object.fromEntries(Object.entries(result.usage ?? {}).filter(([key, value]) => ['input_tokens','output_tokens','prompt_tokens','completion_tokens','total_tokens'].includes(key) && typeof value === 'number' && Number.isFinite(value)));
      console.log(JSON.stringify({ event: 'estate_model_usage', jobId, kind: input.kind, budget: maxTokens, usage }));
      if (result.stop_reason === 'max_tokens' || result.choices?.[0]?.finish_reason === 'length') return Response.json({ error: 'Model output exceeded its budget; reduce the input or increase the configured budget' }, { status: 422 });
      const text = input.kind === 'vision' ? result.choices?.[0]?.message?.content : result.content?.filter(item => item.type === 'text').map(item => item.text ?? '').join('');
      if (!text) return Response.json({ error: 'Model returned no usable content' }, { status: 502 });
      await this.activeJob(jobId);
      if (epoch !== await this.ctx.storage.get('epoch') || providerRequest.signal.aborted) return new Response('Stale job', { status: 403 });
      return Response.json({ text }, { headers: { 'cache-control': 'no-store' } });
    } catch (error) {
      if (providerRequest.signal.aborted) return new Response('Stale job', { status: 403 });
      throw error;
    } finally { this.providerRequests.delete(providerRequest); }
  }
  static { this.outboundHandlers = { estate: async (request: Request, env: Env, context: { containerId: string; params?: unknown }) => {
    const { jobId, epoch } = z.object({ jobId: z.string(), epoch: z.string() }).parse(context.params);
    const stub = env.ESTATE_CONTAINERS.getByName(jobId);
    if (stub.id.toString() !== context.containerId) return new Response('Container identity mismatch', { status: 403 });
    try { return await stub.model(request, jobId, epoch); } catch (error) { console.error(JSON.stringify({ event: 'estate_broker_error', jobId, category: error instanceof Error ? error.name : 'Unknown', frames: error instanceof Error ? error.stack?.split('\n').slice(1, 4) : [] })); return Response.json({ error: 'Property job is unavailable' }, { status: 503 }); }
  } }; }
}
