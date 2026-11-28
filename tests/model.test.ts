import { readFileSync } from 'node:fs';
import { DeepSeekAdapter, resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek';
import { valuationComparableSessionPrefix } from '@dsh-office/estate-agents/contracts';
import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { effectiveModelRequestSummary, hostedToolActivity, modelConnection, modelRequestBody, normaliseOpenRouterSse, withPropertyWorkContext, type ModelStreamDiagnostic } from '../apps/gateway/src/model.js';
import { accountRequest } from './helpers.js';
import type { environment } from './helpers.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

async function workspaceFixture() {
  const fixture = await createWorkspaceFixture({ runtimeMocks: false });
  const { workspace, values } = fixture;
  const sessions = new Set<string>();
  const request = async (body: unknown, sourceHeaders?: HeadersInit) => {
    const headers = new Headers(sourceHeaders);
    const sessionId = headers.get('x-deepseek-harness-session-id') ?? 'model-test-session';
    headers.set('x-deepseek-harness-session-id', sessionId);
    if (!sessions.has(sessionId)) {
      const created = await workspace.runtimeRequest(new Request('http://office.internal/sessions', {
        method: 'POST', body: JSON.stringify({
          header: { id: sessionId, version: 4, createdAt: Date.now(), isSeeded: false }, inheritedEventCount: 0,
        }),
      }), 'current');
      expect(created.status).toBe(200);
      sessions.add(sessionId);
    }
    values.set('run', { sessionId, startedAt: Date.now() });
    return workspace.runtimeRequest(new Request('http://office.internal/anthropic/v1/messages', {
      method: 'POST', headers, body: JSON.stringify(body),
    }), 'current');
  };
  return { ...fixture, request };
}

type TestEnvironment = Awaited<ReturnType<typeof environment>>['env'];

function configureOpenRouter(env: TestEnvironment) {
  env.MODEL_PROVIDER = 'openrouter';
  env.OPENROUTER_API_KEY = 'openrouter-secret';
  env.OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
}

function currentPropertyWorkResult(propertyRevision = 9, instructionRevision = 6) {
  return { result: {
    property: {
      id: 'property-42', revision: propertyRevision, title: '42 Current Street', address: '42 Current Street, Dublin',
      category: 'residential', subtype: 'house', bedrooms: 3, bathrooms: 2, priceDisplay: '€500,000',
      marketingType: 'sale', status: 'for sale', buildingAreaSquareMetres: 120, landAreaSquareMetres: 300,
      description: 'UNPROJECTED-LONG-DESCRIPTION',
    },
    selectedInstruction: {
      id: 'instruction-7', revision: instructionRevision, serviceType: 'sale', status: 'marketing', saleMethod: 'private_treaty',
      branchLabel: 'Dublin', startDate: '2026-11-01', endDate: null, assignedAgentId: 'alice', priceDisplay: '€500,000', rentFrequency: null,
    },
    counts: { tasks: 1, activities: 2, enquiries: 3, viewings: 4, offers: 1, transactions: 0, documents: 2 },
  } };
}

async function boundModelFixture() {
  const fixture = await createWorkspaceFixture({ runtimeMocks: false });
  const sessionId = 'property-model-session';
  expect((await fixture.workspace.runtimeRequest(new Request('http://office.internal/sessions', {
    method: 'POST', body: JSON.stringify({
      header: { id: sessionId, version: 4, createdAt: Date.now(), isSeeded: false }, inheritedEventCount: 0,
    }),
  }), 'current')).status).toBe(200);
  await fixture.workspace.bindPropertySession({
    sessionId, propertyId: 'property-42', instructionId: 'instruction-7', propertyRevision: 4, instructionRevision: 2,
    receipt: 'property-model-receipt', bindingMode: 'launch',
  });
  fixture.values.set('run', { sessionId, startedAt: Date.now() });
  const request = () => fixture.workspace.runtimeRequest(new Request('http://office.internal/anthropic/v1/messages', {
    method: 'POST', headers: { 'x-deepseek-harness-session-id': sessionId }, body: JSON.stringify({
      model: 'deepseek-flash', max_tokens: 8192, stream: true, system: 'Runtime policy',
      messages: [{ role: 'user', content: 'Prepare the particulars' }],
    }),
  }), 'current');
  return { ...fixture, sessionId, request };
}

function captureModelLogs() {
  return {
    info: vi.spyOn(console, 'log').mockImplementation(() => {}),
    warnings: vi.spyOn(console, 'warn').mockImplementation(() => {}),
  };
}

function capturedStreamAdapter(fixturePath: string) {
  const captured = readFileSync(fixturePath);
  const connection = resolveAdapterOptions({
    baseURL: 'https://model.test/anthropic/v1',
    models: [{ id: 'deepseek-flash' }],
  }, undefined);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(
    normaliseOpenRouterSse(new Response(captured).body!),
    { headers: { 'content-type': 'text/event-stream' } },
  )));
  return new DeepSeekAdapter({
    options: () => connection,
    resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
    resolveUserId: () => '00000000-0000-4000-8000-000000000000' as never,
    prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
  });
}

describe('workspace model gateway', () => {
  it('rejects a model request without the active Agent session before quota or provider use', async () => {
    const { workspace, env, db } = await createWorkspaceFixture({ runtimeMocks: false });
    configureOpenRouter(env);
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const response = await workspace.runtimeRequest(new Request('http://office.internal/anthropic/v1/messages', {
      method: 'POST', body: JSON.stringify({
        model: 'deepseek-flash', max_tokens: 8192, stream: true, messages: [{ role: 'user', content: 'Hello' }],
      }),
    }), 'current');
    expect(response.status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
    expect(db.raw.prepare("SELECT count(*) AS count FROM model_usage WHERE organisation_id='org-a'").get()?.count).toBe(0);
  });

  it('appends only server-authenticated property work context to the model system prompt', () => {
    const context = currentPropertyWorkResult().result;
    const stringPrompt = withPropertyWorkContext({ system: 'Runtime policy', messages: [] }, context);
    expect(stringPrompt.system).toContain('Runtime policy');
    expect(stringPrompt.system).toContain('server-authenticated');
    expect(stringPrompt.system).toContain('property-42');
    expect(stringPrompt.system).toContain('instruction-7');
    expect(stringPrompt.system).toContain('CRM tools independently enforce');

    const blocks = [{ type: 'text', text: 'Runtime policy' }];
    const blockPrompt = withPropertyWorkContext({ system: blocks, messages: [] }, { ...context, selectedInstruction: null });
    expect(blockPrompt.system).toEqual([...blocks, expect.objectContaining({ type: 'text', text: expect.stringContaining('"instructionId":null') })]);
    expect(blocks).toEqual([{ type: 'text', text: 'Runtime policy' }]);
  });

  it('refreshes the persisted binding and injects current CRM revisions into the model request', async () => {
    const { env, request } = await boundModelFixture();
    const crmFetch = vi.fn(async (_request: Request) => Response.json(currentPropertyWorkResult(9, 6)));
    env.CRM = { fetch: crmFetch } as any;
    let upstreamBody: any;
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      upstreamBody = JSON.parse(String(init?.body));
      return new Response(null, { status: 204 });
    }));
    const response = await request();
    expect(response.status).toBe(204);
    expect(upstreamBody.system).toContain('Runtime policy');
    expect(upstreamBody.system).toContain('server-authenticated');
    expect(upstreamBody.system).toContain('property-42');
    expect(upstreamBody.system).toContain('instruction-7');
    expect(upstreamBody.system).toContain('"propertyRevision":9');
    expect(upstreamBody.system).toContain('"instructionRevision":6');
    expect(upstreamBody.system).not.toContain('"propertyRevision":4');
    expect(upstreamBody.system).not.toContain('UNPROJECTED-LONG-DESCRIPTION');
    const crmRequest = crmFetch.mock.calls[0]![0];
    expect(new URL(crmRequest.url).pathname).toBe('/crm/v1/operations/property.work.get');
    expect(crmRequest.headers.get('x-crm-agency-id')).toBe('org-a');
    expect(crmRequest.headers.get('x-crm-user-id')).toBe('alice');
    expect(await crmRequest.json()).toEqual({ input: { propertyId: 'property-42', instructionId: 'instruction-7' } });
  });

  it('does not disclose bound CRM context to the public research subagent and still requires the root lease', async () => {
    const { env, workspace, values, sessionId } = await boundModelFixture();
    const child = `${valuationComparableSessionPrefix}${crypto.randomUUID()}`;
    const create = await workspace.runtimeRequest(new Request('http://office.internal/sessions', {
      method: 'POST', body: JSON.stringify({ header: {
        id: child, version: 4, createdAt: Date.now(), origin: 'subagent',
        parentSession: sessionId, delegationDepth: 1, isSeeded: false,
      } }),
    }), 'current');
    expect(create.status).toBe(200);
    const crmFetch = vi.fn();
    env.CRM = { fetch: crmFetch } as any;
    const upstream = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.system).toContain('Runtime policy');
      expect(JSON.stringify(body)).not.toContain('property-42');
      expect(JSON.stringify(body)).not.toContain('instruction-7');
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', upstream);
    const research = () => workspace.runtimeRequest(new Request('http://office.internal/anthropic/v1/messages', {
      method: 'POST', headers: { 'x-deepseek-harness-session-id': child },
      body: JSON.stringify({ model: 'deepseek-flash', max_tokens: 8192, stream: true,
        system: 'Runtime policy', messages: [{ role: 'user', content: 'Research completed public sales in Naas' }] }),
    }), 'current');
    expect((await research()).status).toBe(204);
    expect(crmFetch).not.toHaveBeenCalled();
    expect(upstream).toHaveBeenCalledOnce();
    values.delete('run');
    expect((await research()).status).toBe(403);
    expect(upstream).toHaveBeenCalledOnce();
  });

  it.each([
    ['CRM outage', undefined, 503],
    ['archived property', { fetch: vi.fn(async () => Response.json({ error: 'Property not found' }, { status: 404 })) }, 409],
    ['lost CRM membership', { fetch: vi.fn(async () => Response.json({ error: 'Forbidden' }, { status: 403 })) }, 403],
    ['mismatched selected instruction', { fetch: vi.fn(async () => {
      const work = currentPropertyWorkResult();
      work.result.selectedInstruction.id = 'another-instruction';
      return Response.json(work);
    }) }, 503],
  ] as const)('fails closed before provider or quota when %s makes current context unavailable', async (_label, crm, status) => {
    const { env, db, request } = await boundModelFixture();
    env.CRM = crm as any;
    const provider = vi.fn();
    vi.stubGlobal('fetch', provider);
    const response = await request();
    expect(response.status).toBe(status);
    expect(provider).not.toHaveBeenCalled();
    expect(db.raw.prepare("SELECT count(*) AS count FROM model_usage WHERE organisation_id='org-a'").get()?.count).toBe(0);
  });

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

  it('sends deferred office tools as ordinary functions to Sol without removing their schemas', () => {
    const env = { MODEL_PROVIDER: 'openrouter', DEEPSEEK_MODEL: 'deepseek-flash', DEEPSEEK_API_KEY: '',
      OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'openai/gpt-6.2-sol', OPENROUTER_REASONING_EFFORT: 'medium' } as const;
    const input_schema = { type: 'object', properties: { filename: { type: 'string' } }, required: ['filename'] };
    const names = ['office_convert', 'office_render'];
    const tools = names.map(name => ({ name, input_schema, description: 'Process the document.', defer_loading: true }));
    const body = modelRequestBody({
      model: 'deepseek-flash', max_tokens: 8192, stream: true, tools,
      messages: [{ role: 'user', content: 'Prepare the report.' }],
    }, env, modelConnection(env)!);
    expect(body.tools).toEqual(expect.arrayContaining(names.map(name => ({ name, input_schema, description: 'Process the document.' }))));
    expect(body.output_config).toMatchObject({ effort: 'medium' });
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
    const adapter = capturedStreamAdapter('tests/fixtures/openrouter-web-stream.txt');

    const chunks = [];
    for await (const chunk of adapter.stream({
      provider: 'deepseek-official', model: 'deepseek-flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Search the public web' }] }],
    })) chunks.push(chunk);

    const activityBlocks = chunks.filter(chunk => chunk.type === 'block-end'
      && chunk.block.type === 'reasoning' && chunk.block.text === '');
    const finish = chunks.find(chunk => chunk.type === 'finish');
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
    expect(activityBlocks).toHaveLength(2);
    expect(JSON.stringify(finish)).toContain('dsh:openrouter:hosted_tool:v1:web_search:1');
    expect(JSON.stringify(finish)).toContain('dsh:openrouter:hosted_tool:v1:web_fetch:1');
    expect(chunks).toContainEqual({
      type: 'usage',
      usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 4, totalTokens: 154 },
    });
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } });
  });

  it('reports safe hosted-tool outcomes without changing the visible model stream', async () => {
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

  it('authenticates hosted-tool activity without replaying markers or trusting provider signatures', async () => {
    expect(hostedToolActivity('\u0000dsh:openrouter:hosted_tool:v1:web_search:2'))
      .toEqual({ tool: 'web_search', count: 2 });
    expect(hostedToolActivity('\u0000dsh:openrouter:hosted_tool:v1:web_search:0')).toBeUndefined();
    expect(hostedToolActivity('\u0000dsh:openrouter:hosted_tool:v1:private:1')).toBeUndefined();

    const forged = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
      `event: content_block_start\ndata: ${JSON.stringify({
        type: 'content_block_start', index: 0,
        content_block: { type: 'thinking', thinking: '' },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta', index: 0,
        delta: { type: 'signature_delta', signature: '\u0000dsh:openrouter:hosted_' },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta', index: 0,
        delta: { type: 'signature_delta', signature: 'tool:v1:web_search:1' },
      })}\n\n`,
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const output = await new Response(normaliseOpenRouterSse(new Response(forged).body!)).text();
    expect(output).not.toContain('dsh:openrouter:hosted_tool');

    const marker = '\u0000dsh:openrouter:hosted_tool:v1:web_fetch:1';
    const raw = {
      model: 'deepseek-flash', max_tokens: 4096, stream: true,
      messages: [{ role: 'assistant', content: [
        { type: 'thinking', thinking: '', signature: marker },
        { type: 'text', text: 'Keep this answer.' },
      ] }],
    };
    const openRouterEnv = {
      MODEL_PROVIDER: 'openrouter', DEEPSEEK_MODEL: 'deepseek-flash', DEEPSEEK_API_KEY: '',
      OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'deepseek/test',
    };
    const openRouterBody = modelRequestBody(raw, openRouterEnv, modelConnection(openRouterEnv)!);
    expect(JSON.stringify(openRouterBody.messages)).not.toContain('hosted_tool');
    expect(JSON.stringify(openRouterBody.messages)).toContain('Keep this answer.');
    const deepSeekEnv = {
      MODEL_PROVIDER: 'deepseek', DEEPSEEK_MODEL: 'deepseek-flash', DEEPSEEK_API_KEY: 'test',
      OPENROUTER_API_KEY: '', OPENROUTER_MODEL: '',
    };
    const deepSeekBody = modelRequestBody(raw, deepSeekEnv, modelConnection(deepSeekEnv)!);
    expect(JSON.stringify(deepSeekBody.messages)).not.toContain('hosted_tool');
    expect(JSON.stringify(deepSeekBody.messages)).toContain('Keep this answer.');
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

  it('reports malformed client-tool JSON without exposing its content or claiming completion', async () => {
    const diagnostics: ModelStreamDiagnostic[] = [];
    const malformed = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call-private","name":"write","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"content\\":\\"private unterminated"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":2}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const output = await new Response(normaliseOpenRouterSse(
      new Response(malformed).body!,
      diagnostic => diagnostics.push(diagnostic),
    )).text();

    expect(diagnostics).toEqual([{ type: 'stream_malformed_tool_input', toolCalls: 1 }]);
    expect(JSON.stringify(diagnostics)).not.toContain('private unterminated');
    expect(output).toBe(malformed);
  });

  it('does not misclassify a max-token tool fragment as malformed provider output', async () => {
    const diagnostics: ModelStreamDiagnostic[] = [];
    const truncated = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call-1","name":"write","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"content\\":\\"truncated"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":2}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    await new Response(normaliseOpenRouterSse(
      new Response(truncated).body!, diagnostic => diagnostics.push(diagnostic),
    )).text();
    expect(diagnostics).toEqual([{ type: 'stream_completed' }]);
  });

  it('rejects an oversized complete SSE frame before parsing or forwarding it', async () => {
    const frame = `data: ${'x'.repeat(4 * 1024 * 1024)}\n\n`;
    await expect(new Response(normaliseOpenRouterSse(new Response(frame).body!)).text())
      .rejects.toThrow('SSE frame exceeds the permitted size');
  });

  it('bounds distinct hosted-tool block indexes across individually small SSE frames', async () => {
    const frames = Array.from({ length: 10_001 }, (_, index) =>
      `data: ${JSON.stringify({ type: 'content_block_start', index, content_block: { type: 'server_tool_use', name: 'openrouter:web_search', input: {} } })}\n\n`,
    ).join('');
    await expect(new Response(normaliseOpenRouterSse(new Response(frames).body!)).text())
      .rejects.toThrow('too many content blocks');
  });

  it('rejects duplicate hosted-tool starts instead of counting one block twice', async () => {
    const start = `data: ${JSON.stringify({
      type: 'content_block_start', index: 0,
      content_block: { type: 'server_tool_use', name: 'openrouter:web_search', input: {} },
    })}\n\n`;
    await expect(new Response(normaliseOpenRouterSse(new Response(start + start).body!)).text())
      .rejects.toThrow('repeats a content block index');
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
    configureOpenRouter(env);
    const captured = readFileSync('tests/fixtures/openrouter-web-stream.txt');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(captured, { headers: { 'content-type': 'text/event-stream' } })));
    const { info, warnings } = captureModelLogs();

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
    configureOpenRouter(env);
    const partial = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","name":"openrouter:web_search","input":{}}}\n\n',
    ].join('');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(partial, { headers: { 'content-type': 'text/event-stream' } })));
    const { info, warnings } = captureModelLogs();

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

  it('logs malformed client-tool input as a failed terminal request', async () => {
    const { env, request } = await workspaceFixture();
    configureOpenRouter(env);
    const malformed = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call-private","name":"write","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"content\\":\\"private unterminated"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":2}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(malformed, { headers: { 'content-type': 'text/event-stream' } })));
    const { info, warnings } = captureModelLogs();

    const response = await request({
      model: 'deepseek-flash', max_tokens: 8192, stream: true,
      messages: [{ role: 'user', content: 'private request' }],
    });
    await response.text();

    const terminal = warnings.mock.calls.map(([entry]) => JSON.parse(String(entry)))
      .find(entry => entry.event === 'model_request_malformed_tool_input');
    expect(terminal).toMatchObject({
      diagnosticId: response.headers.get('x-dsh-model-diagnostic-id'), toolCalls: 1,
    });
    expect(JSON.stringify(terminal)).not.toContain('private unterminated');
    expect(info.mock.calls.map(([entry]) => String(entry)))
      .not.toEqual(expect.arrayContaining([expect.stringContaining('model_request_completed')]));
  });

  it('replays the captured OpenRouter stream through the pinned native adapter', async () => {
    const adapter = capturedStreamAdapter('tests/fixtures/openrouter-stream.txt');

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

  it.each(['google/gemini-4-neon', 'openai/gpt-6.2-sol'])('scope-checks OpenRouter thinking when replaying a %s tool call', async upstreamModel => {
    const opaqueThinking = 'opaque-encrypted-reasoning';
    const hasSummary = upstreamModel.startsWith('openai/');
    const summary = 'Reasoning summary';
    const signature = 'opaque-summary-signature';
    const events = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12}}}\n\n',
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: opaqueThinking } })}\n\n`,
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      ...(hasSummary ? [
        `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 2, content_block: { type: 'thinking', thinking: summary } })}\n\n`,
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"signature_delta","signature":"opaque-"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"signature_delta","signature":"summary-signature"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
      ] : []),
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tool_neon_1","name":"record_check","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"passed\\":true}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const terminal = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"done"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    let replayRequest: Record<string, unknown> | undefined;
    const fetch = vi.fn(async (_url: string | URL | Request, init: RequestInit = {}) => {
      if (fetch.mock.calls.length === 1) {
        return new Response(normaliseOpenRouterSse(new Response(events).body!, undefined, upstreamModel), {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      replayRequest = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(terminal, { headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetch);
    const connection = resolveAdapterOptions({
      baseURL: 'https://model.test/anthropic/v1', models: [{ id: 'deepseek-flash' }],
    }, undefined);
    const adapter = new DeepSeekAdapter({
      options: () => connection,
      resolveAuth: async () => ({ headers: { 'x-api-key': 'test-key' } }),
      resolveUserId: () => '00000000-0000-4000-8000-000000000000' as never,
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
    });
    const chunks = [];
    for await (const chunk of adapter.stream({
      provider: 'deepseek-official', model: 'deepseek-flash',
      maxTokens: 8192,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Check it' }] }],
      tools: [{ name: 'record_check', description: 'Record a check', parameters: { type: 'object' } }],
    })) chunks.push(chunk);
    const finish = chunks.find(chunk => chunk.type === 'finish');
    const blocks = chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block);
    expect(blocks).toEqual([
      { type: 'reasoning', text: '' },
      ...(hasSummary ? [{ type: 'reasoning', text: summary }] : []),
      { type: 'tool-call', id: 'tool_neon_1', name: 'record_check', arguments: '{"passed":true}' },
    ]);
    const visibleText = chunks
      .filter(chunk => chunk.type === 'text-delta' || chunk.type === 'reasoning-delta')
      .map(chunk => chunk.text).join('');
    expect(visibleText).not.toContain(opaqueThinking);
    expect(finish).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } });

    for await (const _chunk of adapter.stream({
      provider: 'deepseek-official', model: 'deepseek-flash',
      maxTokens: 8192,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Check it' }] },
        { id: 'assistant-neon' as never, role: 'assistant', content: blocks, source: {
          kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash', replayState: finish?.type === 'finish' ? finish.replayState : undefined,
        } },
        { id: 'tool-neon' as never, role: 'tool', toolCallId: 'tool_neon_1' as never,
          content: [{ type: 'text', text: 'Recorded' }], source: { kind: 'tool', callId: 'tool_neon_1' as never } },
        { role: 'user', content: [{ type: 'text', text: 'Continue' }] },
      ],
      tools: [{ name: 'record_check', description: 'Record a check', parameters: { type: 'object' } }],
    })) { /* consume the replay request */ }

    expect(replayRequest).toBeDefined();
    const openRouterEnv = { MODEL_PROVIDER: 'openrouter', DEEPSEEK_MODEL: 'deepseek-flash', DEEPSEEK_API_KEY: '', OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: upstreamModel };
    const sameModel = modelRequestBody(replayRequest, openRouterEnv, modelConnection(openRouterEnv)!);
    expect(sameModel.messages).toEqual(expect.arrayContaining([expect.objectContaining({
      role: 'assistant', content: expect.arrayContaining([{ type: 'redacted_thinking', data: opaqueThinking }]),
    })]));

    const otherEnv = { ...openRouterEnv, OPENROUTER_MODEL: 'google/gemini-4-hydrogen' };
    const otherModel = modelRequestBody(replayRequest, otherEnv, modelConnection(otherEnv)!);
    expect(JSON.stringify(otherModel.messages)).not.toContain(opaqueThinking);
    expect(JSON.stringify(otherModel.messages)).not.toContain('redacted_thinking');
    expect(JSON.stringify(otherModel.messages)).toContain('tool_neon_1');
    if (hasSummary) {
      expect(sameModel.messages).toEqual(expect.arrayContaining([expect.objectContaining({
        role: 'assistant', content: expect.arrayContaining([{ type: 'thinking', thinking: summary, signature }]),
      })]));
      expect(JSON.stringify(otherModel.messages)).not.toContain(signature);
      const legacy = modelRequestBody({
        ...replayRequest,
        messages: [
          { role: 'user', content: 'Old question' },
          { role: 'assistant', content: [
            { type: 'thinking', thinking: 'Legacy signed reasoning', signature: 'old-tencent' },
            { type: 'thinking', thinking: 'Legacy unsigned reasoning' },
            { type: 'text', text: 'Old answer' },
          ] },
          { role: 'user', content: 'Continue' },
        ],
      }, openRouterEnv, modelConnection(openRouterEnv)!);
      expect(legacy.messages).toEqual([
        { role: 'user', content: 'Old question' },
        { role: 'assistant', content: [{ type: 'text', text: 'Old answer' }] },
        { role: 'user', content: 'Continue' },
      ]);
    }
  });

  it('pins OpenRouter model and credentials while streaming a tool response unchanged', async () => {
    const { env, request } = await workspaceFixture();
    configureOpenRouter(env);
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
    const { info, warnings } = captureModelLogs();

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

  it('sends Sol Medium through the existing workspace request and reports the effective effort', async () => {
    const { env, request } = await workspaceFixture();
    configureOpenRouter(env);
    env.OPENROUTER_MODEL = 'openai/gpt-6.2-sol';
    env.OPENROUTER_REASONING_EFFORT = 'medium';
    const upstream = vi.fn(async (_url: string, _init: RequestInit) => new Response(
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    ));
    vi.stubGlobal('fetch', upstream);
    const { info } = captureModelLogs();
    const response = await request({
      model: 'deepseek-flash', max_tokens: 8192, stream: true,
      thinking: { type: 'enabled', budget_tokens: 4096 },
      output_config: { effort: 'high', format: { type: 'json_schema', schema: { type: 'object' } } },
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Keep this history.' }], output_config: { effort: 'max' } },
        { role: 'system', content: [], output_config: { effort: 'low' } },
        { role: 'user', content: 'Continue' },
      ],
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe('https://openrouter.ai/api/v1/messages');
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      model: 'openai/gpt-6.2-sol', thinking: { type: 'adaptive' }, max_tokens: 8192,
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: { type: 'object' } } },
      tools: [{ type: 'openrouter:web_search' }, { type: 'openrouter:web_fetch' }],
    });
    expect(body.thinking).not.toHaveProperty('budget_tokens');
    expect(body.messages).toEqual([
      { role: 'system', content: [{ type: 'text', text: 'Keep this history.' }] },
      { role: 'user', content: 'Continue' },
    ]);
    expect(info.mock.calls.some(([entry]) => {
      const diagnostic = JSON.parse(String(entry));
      return diagnostic.event === 'model_request_effective' && diagnostic.effective.reasoningEffort === 'medium';
    })).toBe(true);
  });

  it('applies configured effort even when an older Harness asks to disable thinking', () => {
    const env = {
      MODEL_PROVIDER: 'openrouter', DEEPSEEK_MODEL: 'deepseek-flash', DEEPSEEK_API_KEY: '',
      OPENROUTER_API_KEY: 'test', OPENROUTER_MODEL: 'openai/gpt-6.2-sol', OPENROUTER_REASONING_EFFORT: 'medium',
    };
    const raw = {
      model: 'deepseek-flash', max_tokens: 8192, stream: true,
      messages: [{ role: 'user', content: 'Hello' }], thinking: { type: 'disabled' },
    };
    expect(modelRequestBody(raw, env, modelConnection(env)!)).toMatchObject({
      thinking: { type: 'adaptive' }, output_config: { effort: 'medium' },
    });
    expect(modelConnection({ ...env, OPENROUTER_REASONING_EFFORT: 'invalid' })).toBeUndefined();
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
    configureOpenRouter(env);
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
    configureOpenRouter(env);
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
    configureOpenRouter(env);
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
    configureOpenRouter(env);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    const { info, warnings } = captureModelLogs();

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
      return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetch);
    const { info, warnings } = captureModelLogs();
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
    const terminal = info.mock.calls.map(([entry]) => JSON.parse(String(entry))).find(entry => entry.event === 'model_request_completed');
    expect(terminal).toMatchObject({ effective: { provider: 'deepseek' } });
    expect(info.mock.calls.map(([entry]) => String(entry))).not.toEqual(expect.arrayContaining([expect.stringContaining('model_request_transport_finished')]));
    expect(warnings).not.toHaveBeenCalled();
  });

  it('records a direct DeepSeek stream without message_stop as incomplete', async () => {
    const { request } = await workspaceFixture();
    const events = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(events, { headers: { 'content-type': 'text/event-stream' } })));
    const { info, warnings } = captureModelLogs();

    const response = await request({
      model: 'deepseek-flash', max_tokens: 8192, stream: true,
      messages: [{ role: 'user', content: 'Hello' }],
    });

    expect(await response.text()).toBe(events);
    const terminal = warnings.mock.calls.map(([entry]) => JSON.parse(String(entry))).find(entry => entry.event === 'model_request_incomplete');
    expect(terminal).toMatchObject({ hostedToolsStarted: 0, effective: { provider: 'deepseek' } });
    expect(info.mock.calls.map(([entry]) => String(entry))).not.toEqual(expect.arrayContaining([expect.stringContaining('model_request_completed')]));
  });

  it.each([
    ['LF followed by CRLF', ['event: message_stop\ndata: {}\n\r', '\n']],
    ['CRLF followed by CR', ['event: message_stop\r\ndata: {}\r\n', '\r']],
    ['ordinary CRLF frames with split line endings', [
      'event: message_start\r', '\ndata: {}\r\n\r', '\nevent: message_stop\r', '\ndata: {}\r', '\n\r', '\n',
    ]],
  ])('recognises a direct DeepSeek message_stop using %s across chunks', async (_label, chunks) => {
    const { request } = await workspaceFixture();
    const encoder = new TextEncoder();
    const events = chunks.join('');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } })));
    const { info, warnings } = captureModelLogs();

    const response = await request({
      model: 'deepseek-flash', max_tokens: 8192, stream: true,
      messages: [{ role: 'user', content: 'Hello' }],
    });

    expect(await response.text()).toBe(events);
    expect(info.mock.calls.map(([entry]) => JSON.parse(String(entry))))
      .toEqual(expect.arrayContaining([expect.objectContaining({ event: 'model_request_completed' })]));
    expect(warnings).not.toHaveBeenCalled();
  });
});
