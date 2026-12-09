import { describe, expect, it, vi } from 'vitest';
import { EstateContainer } from '../apps/gateway/src/estate-container.js';
import type { Env } from '../apps/gateway/src/types.js';
function deferred() {
  let resolve!:()=>void;
  const promise=new Promise<void>(done=>{resolve=done;});
  return{promise,resolve};
}
function setup(options:{pauseConsumption?:boolean;pauseActiveJob?:boolean;quotaExhausted?:boolean}={}) {
  const values = new Map<string, unknown>([['jobId','job-a'],['epoch','epoch-a']]);
  let active = true;
  const consumptionStarted=deferred(),consumptionReleased=deferred(),activeJobStarted=deferred(),activeJobReleased=deferred();
  const runs: Array<{ sql: string; values: unknown[] }> = [];
  const prepare = vi.fn((sql: string) => ({ bind: (...values: unknown[]) => ({ first: async () => {
    if(sql.includes('estate_jobs')){if(options.pauseActiveJob){activeJobStarted.resolve();await activeJobReleased.promise;}return active ? { organisation_id: 'org-a', actor_user_id: 'alice' } : null;}
    if(sql.includes('dsh_brochure_reservations'))return null;
    if(options.pauseConsumption){consumptionStarted.resolve();await consumptionReleased.promise;}
    return options.quotaExhausted ? null : {requests:1};
  }, run: async () => { runs.push({ sql, values }); return { success: true }; } }) }));
  const env = { DB: { prepare }, OPENROUTER_API_KEY: 'test-secret', MODEL_PROVIDER: 'openrouter', DEEPSEEK_MODEL: 'deepseek-flash', OPENROUTER_MODEL: 'deepseek/example' } as unknown as Env;
  const ctx = { storage: { get: async (key: string) => values.get(key), put: async (key: string, value: unknown) => { values.set(key, value); }, delete: async (key:string) => values.delete(key) } } as unknown as DurableObjectState<object>;
  const container = new EstateContainer(ctx, env);
  return { container, runs, revoke: () => { active = false; }, consumptionStarted:consumptionStarted.promise, releaseConsumption:consumptionReleased.resolve, activeJobStarted:activeJobStarted.promise, releaseActiveJob:activeJobReleased.resolve };
}
const request = (body: unknown) => new Request('http://office.internal/model', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body) });
describe.each([
  ['run', 'estate_runtime_status', 'Property analysis or rendering failed'],
  ['runCrm', 'crm_estate_runtime_status', 'CRM property rendering failed'],
] as const)('estate container %s RPC', (method, event, fallbackError) => {
  it('preserves its telemetry and fallback error while sharing the job lifecycle', async () => {
    const { container } = setup();
    const setOutboundByHost = vi.fn(async () => undefined);
    const startAndWaitForPorts = vi.fn(async () => undefined);
    const containerFetch = vi.fn(async () => Response.json({}, { status: 500 }));
    Object.defineProperties(container, {
      setOutboundByHost: { value: setOutboundByHost },
      startAndWaitForPorts: { value: startAndWaitForPorts },
      containerFetch: { value: containerFetch },
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await expect(container[method]('job-a', { propertyId: 'property-a' })).rejects.toThrow(fallbackError);

    expect(setOutboundByHost).toHaveBeenCalledWith('office.internal', 'estate', expect.objectContaining({ jobId: 'job-a' }));
    expect(startAndWaitForPorts).toHaveBeenCalledWith({ ports: [8080], startOptions: { envVars: { OFFICE_RUNTIME_MODE: 'estate', OFFICE_GATEWAY: 'http://office.internal' } } });
    const [url, options, port] = containerFetch.mock.calls[0] as unknown as [string, RequestInit, number];
    expect(url).toBe('http://container/job');
    expect(port).toBe(8080);
    expect(JSON.parse(options.body as string)).toEqual({ propertyId: 'property-a', jobId: 'job-a' });
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event, jobId: 'job-a', status: 500 }));
    log.mockRestore();
  });
});
describe('CRM brochure alarm deadline', () => {
  it('bounds container startup by the absolute remaining alarm budget', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    try {
      const { container } = setup();
      const startAndWaitForPorts = vi.fn(() => new Promise<void>(() => {}));
      const containerFetch = vi.fn();
      Object.defineProperties(container, {
        setOutboundByHost: { value: vi.fn(async () => undefined) },
        startAndWaitForPorts: { value: startAndWaitForPorts },
        containerFetch: { value: containerFetch },
      });
      const run = container.runCrm('job-a', {}, Date.now() + 1_000);
      const rejected = expect(run).rejects.toThrow('durable alarm budget');
      await vi.advanceTimersByTimeAsync(1_001);
      await rejected;
      expect(startAndWaitForPorts).toHaveBeenCalledOnce();
      expect(containerFetch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
describe('social video receipt cleanup',()=>{
  it('retains receipts until failed R2 deletion is durably queued',async()=>{
    const receipt={id:'receipt-a',key:'estate/org-a/video-a',filename:'video.mp4',kind:'video',contentType:'video/mp4',bytes:123,digest:'a'.repeat(64),epoch:'epoch-a',verified:true};
    const values=new Map<string,unknown>([['jobId','job-a'],['sv:receipt:receipt-a',receipt]]);
    let queueFails=true;
    const queued:Array<unknown[]>=[];
    const prepare=vi.fn((sql:string)=>({bind:(...args:unknown[])=>({
      first:async()=>sql.includes('SELECT organisation_id')?{organisation_id:'org-a'}:null,
      run:async()=>{if(sql.includes('estate_storage_deletions')){queued.push(args);if(queueFails)throw new Error('D1 unavailable');}return{success:true};},
    })}));
    const deleteAll=vi.fn(async()=>{values.clear();});
    const storage={
      get:async(key:string)=>values.get(key),
      list:async({prefix}:{prefix:string})=>new Map([...values].filter(([key])=>key.startsWith(prefix))),
      deleteAll,
    };
    const filesDelete=vi.fn(async()=>{throw new Error('R2 unavailable');});
    const container=new EstateContainer({storage} as any,{DB:{prepare},FILES:{delete:filesDelete}} as any);

    await expect(container.svCleanupReceipts()).rejects.toThrow('D1 unavailable');
    expect(values.get('sv:receipt:receipt-a')).toEqual(receipt);
    expect(deleteAll).not.toHaveBeenCalled();

    queueFails=false;
    await container.svCleanupReceipts();
    expect(deleteAll).toHaveBeenCalledOnce();
    expect(queued.at(-1)?.slice(0,3)).toEqual([receipt.key,'org-a',receipt.bytes]);
    expect(queued.at(-1)?.[3]).toBeLessThan(100_000_000_000);
  });
  it('retires succeeded receipt metadata while preserving committed objects',async()=>{
    const committed={id:'receipt-a',key:'estate/org-a/video-a',filename:'video.mp4',kind:'video',contentType:'video/mp4',bytes:123,digest:'a'.repeat(64),epoch:'epoch-a',verified:true};
    const superseded={...committed,id:'receipt-b',key:'estate/org-a/old-video',digest:'b'.repeat(64)};
    const values=new Map<string,unknown>([
      ['jobId','job-a'],['sv:receipt:receipt-a',committed],['sv:receipt:receipt-b',superseded],
      [`sv:identity:${committed.digest}:${committed.filename}`,'receipt-a'],
    ]);
    const prepare=vi.fn((sql:string)=>({bind:()=>({
      first:async()=>sql.includes("status='succeeded'")?{organisation_id:'org-a',target_id:'campaign-a'}:null,
      all:async()=>({results:sql.includes('estate_campaign_files')?[{storage_key:committed.key}]:[]}),
      run:async()=>({success:true}),
    })}));
    const deleteAll=vi.fn(async()=>{values.clear();});
    const storage={
      get:async(key:string)=>values.get(key),
      list:async({prefix}:{prefix:string})=>new Map([...values].filter(([key])=>key.startsWith(prefix))),
      deleteAll,
    };
    const filesDelete=vi.fn(async()=>undefined);
    const container=new EstateContainer({storage} as any,{DB:{prepare},FILES:{delete:filesDelete}} as any);

    await container.svCommitReceipts('job-a');

    expect(filesDelete).toHaveBeenCalledOnce();
    expect(filesDelete).toHaveBeenCalledWith(superseded.key);
    expect(filesDelete).not.toHaveBeenCalledWith(committed.key);
    expect(deleteAll).toHaveBeenCalledOnce();
    expect(values.size).toBe(0);
  });
});
describe('isolated estate model broker', () => {
  it('rejects stale container epochs before calling the provider', async () => {
    const { container } = setup(); const provider = vi.fn(); vi.stubGlobal('fetch', provider);
    expect((await container.model(request({}), 'job-a','old')).status).toBe(403); expect(provider).not.toHaveBeenCalled();
  });
  it('rejects jobs after membership or feature access is revoked', async () => {
    const { container, revoke } = setup(); revoke();
    await expect(container.model(request({}), 'job-a','epoch-a')).rejects.toThrow('revoked');
  });
  it('uses a fixed vision model and never forwards runtime credentials or web tools', async () => {
    const { container } = setup(); const provider = vi.fn(async () => Response.json({ choices:[{ message:{content:'{"colours":[]}'},finish_reason:'stop' }] })); vi.stubGlobal('fetch', provider);
    const response = await container.model(request({kind:'vision',system:'Read assets',prompt:'Analyse',images:[{mimeType:'image/png',data:'aGVsbG8='}]}),'job-a','epoch-a');
    expect(await response.json()).toEqual({text:'{"colours":[]}'});
    const [url, options] = provider.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions'); const body=JSON.parse(options.body as string);
    expect(options.redirect).toBe('manual'); expect(body.model).toBe('google/gemini-2.5-flash'); expect(body.tools).toBeUndefined(); expect(body.max_tokens).toBe(16384);
  });
  it('records cached and reasoning tokens from the full provider usage payload', async () => {
    const { container, runs } = setup();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      choices: [{ message: { content: '{"colours":[]}' }, finish_reason: 'stop' }],
      usage: { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 10, cache_creation_input_tokens: 4,
        completion_tokens_details: { reasoning_tokens: 7 } },
    })));
    const response = await container.model(request({ kind: 'vision', system: 's', prompt: 'p' }), 'job-a', 'epoch-a');
    expect(response.status).toBe(200);
    const inserts = runs.filter(run => run.sql.includes('model_usage_user_daily'));
    expect(inserts).toHaveLength(2);
    expect(inserts[0]?.values.slice(0, 4)).toEqual(['org-a', 'alice', expect.any(String), 1]);
    expect(inserts[1]?.values.slice(4)).toEqual([50, 20, 10, 4, 7]);
  });
  it('marks billing failures permanent and preserves a useful message', async () => {
    const { container } = setup(); vi.stubGlobal('fetch', vi.fn(async () => new Response('private provider detail', { status: 402 })));
    const response = await container.model(request({kind:'vision',system:'s',prompt:'p'}),'job-a','epoch-a');
    expect(response.status).toBe(422); expect(await response.json()).toEqual({error:'The model provider account needs credit before this job can continue'});
  });
  it('stops the job at the agency daily cap before sending any provider request', async () => {
    const { container } = setup({ quotaExhausted: true });
    const provider = vi.fn();
    vi.stubGlobal('fetch', provider);

    const response = await container.model(request({ kind: 'copy', system: 's', prompt: 'p' }), 'job-a', 'epoch-a');

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: { code: 'unprocessable', message: 'Your agency has reached its daily model request limit. Retry after midnight UTC.' } });
    expect(provider).not.toHaveBeenCalled();
  });
  it.each([[429, 429], [504, 502]])('keeps upstream HTTP %i retryable', async (upstreamStatus, status) => {
    const { container } = setup();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('private provider detail', { status: upstreamStatus })));

    const response = await container.model(request({ kind: 'copy', system: 's', prompt: 'p' }), 'job-a', 'epoch-a');

    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain('private provider detail');
  });
  it('rejects oversized model prompts permanently before charging or calling a provider', async () => {
    const { container } = setup(); const provider = vi.fn(); vi.stubGlobal('fetch', provider);
    const response = await container.model(request({kind:'copy',system:'s',prompt:'a'.repeat(300001)}),'job-a','epoch-a');
    expect(response.status).toBe(422); expect(provider).not.toHaveBeenCalled();
  });
  it('rejects provider redirects without forwarding credentials to another host', async () => {
    const { container } = setup(); const provider = vi.fn(async () => new Response(null,{status:302,headers:{location:'https://untrusted.invalid/'}})); vi.stubGlobal('fetch',provider);
    const response = await container.model(request({kind:'vision',system:'s',prompt:'p'}),'job-a','epoch-a');
    expect(response.status).toBe(422); expect(provider).toHaveBeenCalledTimes(1);
    expect((provider.mock.calls[0] as unknown as [string,RequestInit])[1].redirect).toBe('manual');
  });
  it('fails visibly when output is truncated', async () => {
    const { container }=setup(); vi.stubGlobal('fetch',vi.fn(async()=>Response.json({choices:[{finish_reason:'length',message:{content:'partial'}}]})));
    expect((await container.model(request({kind:'vision',system:'s',prompt:'p'}),'job-a','epoch-a')).status).toBe(422);
  });
  it('bounds successful provider responses before parsing them', async () => {
    const { container } = setup();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('x'.repeat(4 * 1024 * 1024 + 1), {
      status: 200, headers: { 'content-type': 'application/json' },
    })));

    await expect(container.model(request({ kind: 'vision', system: 's', prompt: 'p' }), 'job-a', 'epoch-a'))
      .rejects.toThrow('File or response is too large');
  });
  it('fences provider dispatch when cancellation happens while usage is being consumed',async()=>{
    const {container,consumptionStarted,releaseConsumption}=setup({pauseConsumption:true}),provider=vi.fn();
    vi.stubGlobal('fetch',provider);Object.defineProperty(container,'destroy',{value:vi.fn(async()=>undefined)});
    const pending=container.model(request({kind:'vision',system:'s',prompt:'p'}),'job-a','epoch-a');
    await consumptionStarted;await container.cancel();releaseConsumption();
    expect((await pending).status).toBe(403);expect(provider).not.toHaveBeenCalled();
  });
  it('aborts an in-flight provider request and reports a stable stale-job response',async()=>{
    const {container}=setup(),providerStarted=deferred();let providerSignal:AbortSignal|undefined;
    const provider=vi.fn(async (_url:string,options:RequestInit)=>new Promise<Response>((_resolve,reject)=>{
      providerSignal=options.signal as AbortSignal;providerStarted.resolve();
      providerSignal.addEventListener('abort',()=>reject(providerSignal?.reason),{once:true});
    }));
    vi.stubGlobal('fetch',provider);Object.defineProperty(container,'destroy',{value:vi.fn(async()=>undefined)});
    const pending=container.model(request({kind:'vision',system:'s',prompt:'p'}),'job-a','epoch-a');
    await providerStarted.promise;await container.cancel();
    expect(providerSignal?.aborted).toBe(true);expect((await pending).status).toBe(403);
  });
  it('drains an estate request that is still awaiting its initial authorisation',async()=>{
    const {container,activeJobStarted,releaseActiveJob}=setup({pauseActiveJob:true});
    Object.defineProperty(container,'destroy',{value:vi.fn(async()=>undefined)});
    const pending=container.model(new Request('http://office.internal/estate/progress',{method:'POST',body:'{}'}),'job-a','epoch-a');
    await activeJobStarted;
    let cancelled=false;
    const cancel=container.cancel().then(()=>{cancelled=true;});
    await Promise.resolve();
    expect(cancelled).toBe(false);
    releaseActiveJob();
    expect((await pending).status).toBe(403);
    await cancel;
  });
});
