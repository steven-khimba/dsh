import { describe, expect, it, vi } from 'vitest';
import { EstateContainer } from '../apps/gateway/src/estate-container.js';
import type { Env } from '../apps/gateway/src/types.js';
function setup() {
  const values = new Map<string, unknown>([['jobId','job-a'],['epoch','epoch-a']]);
  let active = true;
  const prepare = vi.fn((sql: string) => ({ bind: () => ({ first: async () => sql.includes('estate_jobs') ? active ? { organisation_id: 'org-a' } : null : { requests: 1 }, run: async () => ({ success: true }) }) }));
  const env = { DB: { prepare }, OPENROUTER_API_KEY: 'test-secret', MODEL_PROVIDER: 'openrouter', DEEPSEEK_MODEL: 'deepseek-flash', OPENROUTER_MODEL: 'deepseek/example', DAILY_MODEL_REQUEST_LIMIT: '100' } as unknown as Env;
  const ctx = { storage: { get: async (key: string) => values.get(key) } } as unknown as DurableObjectState<object>;
  const container = new EstateContainer(ctx, env);
  return { container, revoke: () => { active = false; } };
}
const request = (body: unknown) => new Request('http://office.internal/model', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body) });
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
  it('marks billing failures permanent and preserves a useful message', async () => {
    const { container } = setup(); vi.stubGlobal('fetch', vi.fn(async () => new Response('private provider detail', { status: 402 })));
    const response = await container.model(request({kind:'vision',system:'s',prompt:'p'}),'job-a','epoch-a');
    expect(response.status).toBe(422); expect(await response.json()).toEqual({error:'The model provider account needs credit before this job can continue'});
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
});
