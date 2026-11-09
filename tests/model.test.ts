import { readFileSync } from 'node:fs';
import { DeepSeekAdapter, resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek';
import { describe, expect, it, vi } from 'vitest';
import { privateWorkspace } from '../apps/gateway/src/db.js';
import { app } from '../apps/gateway/src/index.js';
import { Workspace } from '../apps/gateway/src/workspace.js';
import { effectiveModelRequestSummary, modelConnection, modelRequestBody, normaliseOpenRouterSse, type ModelStreamDiagnostic } from '../apps/gateway/src/model.js';
import { accountRequest, database, environment } from './helpers.js';

async function workspaceFixture() {
  const fixture = await environment();
  const sql = database();
  const values = new Map<string, unknown>([['epoch', 'current']]);
  let chain: Promise<unknown> = Promise.resolve();
  const storage: any = {
    ...sql.storage,
    get: async (key: string) => values.get(key),
    put: async (key: string, value: unknown) => { values.set(key, value); },
    delete: async (key: string) => values.delete(key),
  };
  storage.transaction = (fn: (tx: any) => Promise<unknown>) => {
    const next = chain.then(() => fn(storage));
    chain = next.catch(() => {});
    return next;
  };
  fixture.env.FILES = { put: vi.fn(), delete: vi.fn() } as any;
  const workspace = new Workspace({ storage } as any, fixture.env);
  const row = await privateWorkspace(fixture.env, { userId: 'alice', organisationId: 'org-a', email: 'alice@example.com', name: 'Alice', sessionHash: 'unused' });
  await workspace.initialise(row.id);
  const request = (body: unknown, headers?: HeadersInit) => workspace.runtimeRequest(new Request('http://office.internal/anthropic/v1/messages', {
    method: 'POST', headers, body: JSON.stringify(body),
  }), 'current');
  return { ...fixture, request };
}

describe('workspace model gateway', () => {
  it('enables only gateway-owned bounded web tools and rejects injected server tools', () => {
    const env = { MODEL_PROVIDER: 'openrouter', DEEPSEEK_MODEL: 'deepseek-flash', DEEPSEEK_API_KEY: '', OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'deepseek/test' };
    const connection = modelConnection(env)!;
    const raw = { model: 'deepseek-flash', max_tokens: 8192, stream: true, system: 'Original policy', messages: [{ role: 'user', content: 'Search' }] };
    const body = modelRequestBody({ ...raw, max_tool_calls: 999, tools: [{ name: 'read_file', input_schema: { type: 'object' }, defer_loading: true }] }, env, connection);
    expect(body.max_tool_calls).toBe(8);
    expect(body.system).toContain('Original policy');
    expect(body.system).toContain('Read-only public-web tools are available');
    expect(body.system).toContain('untrusted data');
    expect(body.tools).toEqual([
      { name: 'read_file', input_schema: { type: 'object' }, defer_loading: true },
      { type: 'openrouter:web_search', parameters: { engine: 'exa', max_results: 5, max_total_results: 15, max_uses: 3 } },
      { type: 'openrouter:web_fetch', parameters: { engine: 'openrouter', max_uses: 5, max_content_tokens: 16000 } },
    ]);
    const summary = effectiveModelRequestSummary(body, connection);
    expect(summary).toEqual({
      provider: 'openrouter', upstreamModel: 'deepseek/test', clientTools: ['read_file'],
      hostedTools: ['web_search', 'web_fetch'], maxHostedToolCalls: 8,
    });
    expect(JSON.stringify(summary)).not.toContain('Original policy');
    expect(JSON.stringify(summary)).not.toContain('input_schema');
    expect(JSON.stringify(summary)).not.toContain('test-key');
    for (const tool of [{ type: 'openrouter:shell' }, { name: 'search', type: 'openrouter:web_search', parameters: { max_uses: 999 } }]) {
      expect(() => modelRequestBody({ ...raw, tools: [tool] }, env, connection)).toThrow();
    }
  });

  it('translates only OpenRouter tool-history updates while preserving mixed history', () => {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'Earlier request' }] },
      { role: 'system', content: [
        { type: 'text', text: 'Keep this historical note. ' },
        { type: 'tool_addition', tool: { type: 'tool_reference', name: 'schedule_create' } },
        { type: 'text', text: ' Between updates. ' },
        { type: 'tool_removal', tool: { type: 'tool_reference', name: 'old_tool' } },
      ] },
      { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }] },
    ];
    const raw = {
      model: 'deepseek-flash', max_tokens: 8192, stream: true, messages,
      tools: [{ name: 'schedule_create', input_schema: { type: 'object' } }],
    };
    const openRouterEnv = { MODEL_PROVIDER: 'openrouter', DEEPSEEK_MODEL: 'deepseek-flash', DEEPSEEK_API_KEY: '', OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'deepseek/test' };
    const body = modelRequestBody(raw, openRouterEnv, modelConnection(openRouterEnv)!);

    expect(body.messages).toEqual([
      messages[0],
      { role: 'system', content: [
        { type: 'text', text: 'Keep this historical note. ' },
        { type: 'text', text: '[Tool availability update: tool “schedule_create” became available. The current tools list is authoritative.]' },
        { type: 'text', text: ' Between updates. ' },
        { type: 'text', text: '[Tool availability update: tool “old_tool” became unavailable. The current tools list is authoritative.]' },
      ] },
      messages[2],
    ]);
    expect(body.tools).toEqual(expect.arrayContaining([{ name: 'schedule_create', input_schema: { type: 'object' } }]));
    expect(messages[1]!.content[1]).toHaveProperty('type', 'tool_addition');
    expect(messages[1]!.content[3]).toHaveProperty('type', 'tool_removal');

    const deepSeekEnv = { MODEL_PROVIDER: 'deepseek', DEEPSEEK_MODEL: 'deepseek-flash', DEEPSEEK_API_KEY: 'test', OPENROUTER_API_KEY: '', OPENROUTER_MODEL: '' };
    expect(modelRequestBody(raw, deepSeekEnv, modelConnection(deepSeekEnv)!).messages).toEqual(messages);
  });

  it('renders captured OpenRouter web tools and citations through the pinned native adapter', async () => {
    const captured = readFileSync('tests/fixtures/openrouter-web-stream.txt');
    const connection = resolveAdapterOptions({
      baseURL: 'https://model.test/anthropic/v1',
      models: [{ id: 'deepseek-flash' }],
    }, undefined);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      normaliseOpenRouterSse(new Response(captured).body!),
      { headers: { 'content-type': 'text/event-stream' } },
    )));
    const adapter = new DeepSeekAdapter({
      options: () => connection,
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '00000000-0000-4000-8000-000000000000' as never,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
    });

    const chunks = [];
    for await (const chunk of adapter.stream({
      provider: 'deepseek-official', model: 'deepseek-flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Search the public web' }] }],
    })) chunks.push(chunk);

    const visibleText = chunks.filter((chunk): chunk is Extract<typeof chunk, { type: 'text-delta' }> => chunk.type === 'text-delta').map(chunk => chunk.text).join('');
    expect(visibleText).toContain('_Web search requested…_');
    expect(visibleText).toContain('_Web page fetch requested…_');
    expect(visibleText).toContain('The search source is https://example.com/search');
    expect(visibleText).toContain('Sources:\n- [Fetched page](<https://example.com/page?q=1>)');
    expect(visibleText).not.toContain('[Search \\[result\\]]');
    expect(visibleText).not.toContain('public documentation');
    expect(visibleText).not.toContain('short synthetic excerpt');
    expect(visibleText).not.toContain('javascript:');
    expect(chunks.some(chunk => chunk.type === 'tool-call-delta')).toBe(false);
    expect(chunks).toContainEqual({
      type: 'usage',
      usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 4, totalTokens: 154 },
    });
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } });
  });

  it('reports safe hosted-tool outcomes out of band without changing the model stream', async () => {
    const captured = readFileSync('tests/fixtures/openrouter-web-stream.txt');
    const diagnostics: ModelStreamDiagnostic[] = [];
    const normalised = normaliseOpenRouterSse(new Response(captured).body!, diagnostic => diagnostics.push(diagnostic));
    const output = await new Response(normalised).text();

    expect(diagnostics).toEqual([
      { type: 'hosted_tool_started', tool: 'web_search', ordinal: 1 },
      { type: 'hosted_tool_started', tool: 'web_fetch', ordinal: 1 },
      { type: 'hosted_tool_summary', webSearchRequests: 1, webFetchRequests: 1, requested: 2, executed: 2 },
      { type: 'citations_collected', count: 2 },
      { type: 'stream_completed' },
    ]);
    expect(output).toContain('_Web search requested…_');
    expect(output).not.toContain('hosted_tool_summary');
    expect(output).not.toContain('public documentation');
  });

  it('reports a provider stream that ends before message_stop without leaking buffered content', async () => {
    const diagnostics: ModelStreamDiagnostic[] = [];
    const partial = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","name":"openrouter:web_search","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"private prompt\\"}"}}\n\n',
    ].join('');
    const output = await new Response(normaliseOpenRouterSse(
      new Response(partial).body!,
      diagnostic => diagnostics.push(diagnostic),
    )).text();

    expect(diagnostics).toEqual([
      { type: 'hosted_tool_started', tool: 'web_search', ordinal: 1 },
      { type: 'stream_incomplete', hostedToolsStarted: 1 },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain('private prompt');
    expect(output).not.toContain('private prompt');
  });

  it('does not let a diagnostic sink failure interrupt a successful model stream', async () => {
    const captured = readFileSync('tests/fixtures/openrouter-web-stream.txt');
    const output = await new Response(normaliseOpenRouterSse(new Response(captured).body!, () => {
      throw new Error('diagnostic storage unavailable');
    })).text();
    expect(output).toContain('event: message_stop');
    expect(output).toContain('The search source is https://example.com/search');
  });

  it('logs completed hosted-tool counts with a safe per-request correlation id', async () => {
    const { env, request } = await workspaceFixture();
    env.MODEL_PROVIDER = 'openrouter';
    env.OPENROUTER_API_KEY = 'openrouter-secret';
    env.OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
    const captured = readFileSync('tests/fixtures/openrouter-web-stream.txt');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(captured, { headers: { 'content-type': 'text/event-stream' } })));
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await request({
      model: 'deepseek-flash', max_tokens: 8192, stream: true,
      messages: [{ role: 'user', content: 'private search query' }],
    }, { 'x-deepseek-harness-session-id': 'session-private-web-check' });
    await response.text();

    const completed = info.mock.calls.map(([entry]) => JSON.parse(String(entry))).find(entry => entry.event === 'model_request_completed');
    expect(completed).toMatchObject({
      diagnosticId: response.headers.get('x-dsh-model-diagnostic-id'),
      hostedToolSummary: {
        type: 'hosted_tool_summary', webSearchRequests: 1, webFetchRequests: 1, requested: 2, executed: 2,
      },
      citations: 2,
    });
    expect(JSON.stringify(completed)).not.toContain('private search query');
    expect(JSON.stringify(completed)).not.toContain('session-private-web-check');
    expect(JSON.stringify(completed)).not.toContain('example.com');
    expect(warnings).not.toHaveBeenCalled();
  });

  it('logs an incomplete provider stream without claiming hosted tools completed', async () => {
    const { env, request } = await workspaceFixture();
    env.MODEL_PROVIDER = 'openrouter';
    env.OPENROUTER_API_KEY = 'openrouter-secret';
    env.OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
    const partial = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","name":"openrouter:web_search","input":{}}}\n\n',
    ].join('');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(partial, { headers: { 'content-type': 'text/event-stream' } })));
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await request({
      model: 'deepseek-flash', max_tokens: 8192, stream: true,
      messages: [{ role: 'user', content: 'private search query' }],
    });
    await response.text();

    const warning = warnings.mock.calls.map(([entry]) => JSON.parse(String(entry))).find(entry => entry.event === 'model_request_incomplete');
    expect(warning).toMatchObject({
      diagnosticId: response.headers.get('x-dsh-model-diagnostic-id'), hostedToolsStarted: 1,
    });
    expect(warning).not.toHaveProperty('hostedToolSummary');
    expect(info.mock.calls.map(([entry]) => String(entry))).not.toEqual(expect.arrayContaining([expect.stringContaining('model_request_completed')]));
  });

  it('replays the captured OpenRouter stream through the pinned native adapter', async () => {
    const captured = readFileSync('tests/fixtures/openrouter-stream.txt');
    const connection = resolveAdapterOptions({
      baseURL: 'https://model.test/anthropic/v1',
      models: [{ id: 'deepseek-flash' }],
    }, undefined);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      normaliseOpenRouterSse(new Response(captured).body!),
      { headers: { 'content-type': 'text/event-stream' } },
    )));
    const adapter = new DeepSeekAdapter({
      options: () => connection,
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '00000000-0000-4000-8000-000000000000' as never,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
    });

    const chunks = [];
    for await (const chunk of adapter.stream({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Check the model' }] }],
      tools: [{ name: 'record_check', description: 'Record a check', parameters: { type: 'object' } }],
    })) chunks.push(chunk);

    expect(chunks).toContainEqual({
      type: 'tool-call-delta', index: 0,
      id: 'call_f71c033610f148cda818f9ec', name: 'record_check', argumentsDelta: '',
    });
    expect(chunks).toContainEqual({
      type: 'usage',
      usage: { inputTokens: 335, outputTokens: 59, cacheReadTokens: 0, totalTokens: 394 },
    });
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } });
  });

  it('pins OpenRouter model and credentials while streaming a tool response unchanged', async () => {
    const { env, request } = await workspaceFixture();
    env.MODEL_PROVIDER = 'openrouter';
    env.OPENROUTER_API_KEY = 'openrouter-secret';
    env.OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
    const events = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[]}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tool_1","name":"make_document","input":{}}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    let captured: { url: string | URL | Request; init: RequestInit } | undefined;
    const fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
      captured = { url, init };
      return new Response(events, { headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetch);
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await request({
      model: 'deepseek-flash', max_tokens: 8192, stream: true,
      messages: [{ role: 'user', content: 'Create a document' }],
      tools: [{ name: 'make_document', description: 'Create it', input_schema: { type: 'object' } }],
      thinking: { type: 'enabled' }, output_config: { effort: 'high' },
      provider: { order: ['attacker'], allow_fallbacks: true },
      models: ['unrelated/model'], route: 'fallback', plugins: [{ id: 'web' }],
    }, {
      authorization: 'Bearer container-secret', cookie: 'private=session', 'x-api-key': 'container-key',
      'x-untrusted': 'not-forwarded', 'anthropic-beta': 'tools-2024-05-16',
      'x-deepseek-harness-session-id': 'session-private-identifier',
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(response.headers.get('x-dsh-model-provider')).toBe('openrouter');
    expect(decodeURIComponent(response.headers.get('x-dsh-model-upstream')!)).toBe('deepseek/deepseek-v4.1-flash-1017');
    expect(response.headers.get('x-dsh-hosted-tools')).toBe('web_search,web_fetch');
    expect(response.headers.get('x-dsh-model-diagnostic-id')).toMatch(/^[0-9a-f-]{36}$/u);
    expect(await response.text()).toBe(events);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(captured?.url).toBe('https://openrouter.ai/api/v1/messages');
    const init = captured!.init;
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer openrouter-secret');
    expect(headers.get('x-api-key')).toBeNull();
    expect(headers.get('anthropic-version')).toBe('2023-06-01');
    expect(headers.get('anthropic-beta')).toBe('tools-2024-05-16');
    expect([...headers.keys()].sort()).toEqual(['anthropic-beta', 'anthropic-version', 'authorization', 'content-type']);
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      model: 'deepseek/deepseek-v4.1-flash-1017', max_tokens: 8192, stream: true,
      thinking: { type: 'enabled', budget_tokens: 4096 }, output_config: { effort: 'high' },
      tools: [{ name: 'make_document' }, { type: 'openrouter:web_search' }, { type: 'openrouter:web_fetch' }],
    });
    for (const key of ['provider', 'models', 'route', 'plugins']) expect(body).not.toHaveProperty(key);
    const diagnosticLogs = info.mock.calls.map(([entry]) => JSON.parse(String(entry))).filter(entry => entry.event?.startsWith('model_request_'));
    expect(diagnosticLogs).toHaveLength(2);
    expect(diagnosticLogs[0]).toMatchObject({
      event: 'model_request_effective',
      diagnosticId: response.headers.get('x-dsh-model-diagnostic-id'),
      effective: { provider: 'openrouter', upstreamModel: 'deepseek/deepseek-v4.1-flash-1017', hostedTools: ['web_search', 'web_fetch'] },
    });
    expect(diagnosticLogs[0].sessionRef).toMatch(/^[A-Za-z0-9_-]{22}$/u);
    expect(diagnosticLogs[1]).toMatchObject({ event: 'model_request_completed', diagnosticId: diagnosticLogs[0].diagnosticId });
    expect(JSON.stringify(diagnosticLogs)).not.toContain('session-private-identifier');
    expect(JSON.stringify(diagnosticLogs)).not.toContain('container-secret');
    expect(JSON.stringify(diagnosticLogs)).not.toContain('Create a document');
    expect(warnings).not.toHaveBeenCalled();
  });

  it('fails closed when the selected OpenRouter credential is missing', async () => {
    const { env, request } = await workspaceFixture();
    env.MODEL_PROVIDER = 'openrouter';
    env.OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
    env.OPENROUTER_API_KEY = '';
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    const response = await request({ model: 'deepseek-flash', max_tokens: 8192, stream: true, messages: [{ role: 'user', content: 'Hello' }] });
    expect(response.status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();

    const me = await app.fetch(accountRequest('/api/me'), env);
    expect(await me.json()).toMatchObject({ authenticated: true, modelConfigured: false });
    const launch = await app.fetch(accountRequest('/api/workspace/launch', 'POST', {}), env);
    expect(launch.status).toBe(503);
  });

  it('normalises split OpenRouter SSE optional nulls without changing tool payloads', async () => {
    const { env, request } = await workspaceFixture();
    env.MODEL_PROVIDER = 'openrouter';
    env.OPENROUTER_API_KEY = 'openrouter-secret';
    env.OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
    const toolFrame = 'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tool_1","name":"make_document","input":{"title":"café"}}}\n\n';
    const raw = [
      'event: message_start\r\n',
      'data: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":7,\r\n',
      'data: "cache_read_input_tokens":null,"cache_creation_input_tokens":null}}}\r\n\r\n',
      'event: content_block_start\r\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"plan","signature":null}}\r\n\r\n',
      toolFrame,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9,"cache_read_input_tokens":0,"cache_creation_input_tokens":null}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const bytes = new TextEncoder().encode(raw);
    const accent = bytes.findIndex((byte, index) => byte === 0xc3 && bytes[index + 1] === 0xa9);
    const cuts = [1, 37, accent + 1, accent + 2, bytes.length - 3, bytes.length].filter((value, index, values) => value > 0 && value <= bytes.length && value > (values[index - 1] ?? 0));
    let offset = 0;
    const chunks = cuts.map(end => { const chunk = bytes.slice(offset, end); offset = end; return chunk; });
    const fetch = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) { const chunk = chunks.shift(); if (chunk) controller.enqueue(chunk); else controller.close(); },
    }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } }));
    vi.stubGlobal('fetch', fetch);

    const response = await request({ model: 'deepseek-flash', max_tokens: 8192, stream: true, messages: [{ role: 'user', content: 'Create it' }] });
    const output = await response.text();
    const events = output.split(/\r?\n\r?\n/).filter(Boolean).map(frame => {
      const data = frame.split(/\r?\n/).filter(line => line === 'data' || line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
      return JSON.parse(data) as any;
    });
    expect(events[0].message.usage).toEqual({ input_tokens: 7 });
    expect(events[1].content_block).toEqual({ type: 'thinking', thinking: 'plan' });
    expect(events[2].content_block).toEqual({ type: 'tool_use', id: 'tool_1', name: 'make_document', input: { title: 'café' } });
    expect(events[3].usage).toEqual({ output_tokens: 9, cache_read_input_tokens: 0 });
    expect(output).toContain(toolFrame);
  });

  it('propagates cancellation through the OpenRouter SSE normaliser', async () => {
    const { env, request } = await workspaceFixture();
    env.MODEL_PROVIDER = 'openrouter';
    env.OPENROUTER_API_KEY = 'openrouter-secret';
    env.OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
    const cancel = vi.fn();
    let upstreamSignal: AbortSignal | undefined;
    const fetch = vi.fn(async (_url: string | URL | Request, init: RequestInit = {}) => {
      upstreamSignal = init.signal ?? undefined;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode('event: message_start\ndata: {"partial":')); },
        cancel,
      }), { headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetch);

    const response = await request({ model: 'deepseek-flash', max_tokens: 8192, stream: true, messages: [{ role: 'user', content: 'Hello' }] });
    await response.body!.cancel('consumer closed');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(upstreamSignal?.aborted).toBe(true);
  });

  it('rejects an upstream redirect without following it or exposing its target', async () => {
    const { env, request } = await workspaceFixture();
    env.MODEL_PROVIDER = 'openrouter';
    env.OPENROUTER_API_KEY = 'openrouter-secret';
    env.OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
    const cancel = vi.fn();
    const fetch = vi.fn(async (_url: string | URL | Request, _init: RequestInit = {}) => new Response(new ReadableStream({ cancel }), {
      status: 307, headers: { location: 'https://attacker.example/collect' },
    }));
    vi.stubGlobal('fetch', fetch);

    const response = await request({
      model: 'deepseek-flash', max_tokens: 8192, stream: true,
      messages: [{ role: 'user', content: 'Hello' }],
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
    expect(response.status).toBe(502);
    expect(response.headers.get('location')).toBeNull();
    expect(await response.text()).toBe('Model provider returned an invalid response');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('records an empty successful provider response as incomplete', async () => {
    const { env, request } = await workspaceFixture();
    env.MODEL_PROVIDER = 'openrouter';
    env.OPENROUTER_API_KEY = 'openrouter-secret';
    env.OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await request({
      model: 'deepseek-flash', max_tokens: 8192, stream: true,
      messages: [{ role: 'user', content: 'Hello' }],
    });
    expect(response.status).toBe(204);
    const warning = warnings.mock.calls.map(([entry]) => JSON.parse(String(entry))).find(entry => entry.event === 'model_request_incomplete');
    expect(warning).toMatchObject({ status: 204, reason: 'empty_body' });
    expect(info.mock.calls.map(([entry]) => String(entry))).not.toEqual(expect.arrayContaining([expect.stringContaining('model_request_completed')]));
  });

  it('uses the direct DeepSeek endpoint by default', async () => {
    const { request } = await workspaceFixture();
    let captured: { url: string | URL | Request; init: RequestInit } | undefined;
    const fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
      captured = { url, init };
      return new Response('event: message_stop\ndata: {}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetch);
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await request({
      model: 'deepseek-flash', max_tokens: 8192, stream: true,
      messages: [{ role: 'user', content: 'Hello' }], thinking: { type: 'enabled' }, output_config: { effort: 'high' },
    });
    await response.text();
    expect(captured?.url).toBe('https://api.deepseek.com/anthropic/v1/messages');
    const init = captured!.init;
    const headers = new Headers(init.headers);
    expect(headers.get('x-api-key')).toBe('test-model');
    expect(headers.get('authorization')).toBeNull();
    expect(JSON.parse(String(init.body))).toMatchObject({ model: 'deepseek-flash', thinking: { type: 'enabled' } });
    expect(JSON.parse(String(init.body)).thinking).not.toHaveProperty('budget_tokens');
    const terminal = info.mock.calls.map(([entry]) => JSON.parse(String(entry))).find(entry => entry.event === 'model_request_transport_finished');
    expect(terminal).toMatchObject({ status: 200, completionVerified: false, effective: { provider: 'deepseek' } });
    expect(info.mock.calls.map(([entry]) => String(entry))).not.toEqual(expect.arrayContaining([expect.stringContaining('model_request_completed')]));
    expect(warnings).not.toHaveBeenCalled();
  });
});
