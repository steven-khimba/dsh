import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import {
  mergeProviderUsage, organisationUsage, pruneModelUserUsage, recordUserModelUsage,
  usagePeriodRange, usageCounts,
} from '../apps/gateway/src/model-usage.js';
import { normaliseOpenRouterSse, type ModelStreamDiagnostic } from '../apps/gateway/src/model.js';
import { observeAnthropicSse } from '../apps/gateway/src/workspace-runtime-support.js';
import { createWorkspaceFixture } from './workspace-fixture.js';
import { accountRequest, environment } from './helpers.js';

async function streamUsage(source: string, openRouter: boolean): Promise<ModelStreamDiagnostic | undefined> {
  const diagnostics: ModelStreamDiagnostic[] = [];
  const bytes = new TextEncoder().encode(source);
  const stream = openRouter
    ? normaliseOpenRouterSse(new Response(bytes).body!, diagnostic => diagnostics.push(diagnostic))
    : observeAnthropicSse(new Response(bytes).body!, diagnostic => diagnostics.push(diagnostic));
  await new Response(stream).text();
  return diagnostics.find(diagnostic => diagnostic.type === 'usage_observed');
}

describe('model usage accounting', () => {
  it('merges Anthropic message_start and message_delta usage without resetting input fields', () => {
    const first = mergeProviderUsage(undefined, { input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 });
    const merged = mergeProviderUsage(first, { output_tokens: 40 });
    expect(merged).toEqual({ inputTokens: 100, outputTokens: 40, cacheReadTokens: 20, cacheWriteTokens: 5, reasoningTokens: 0 });
    expect(usageCounts(1, merged)).toEqual({
      requests: 1, inputTokens: 100, outputTokens: 40, cacheReadTokens: 20, cacheWriteTokens: 5,
      reasoningTokens: 0, totalTokens: 165,
    });
  });

  it('merges OpenAI-style cached and reasoning token details', () => {
    expect(mergeProviderUsage(undefined, {
      prompt_tokens: 100, completion_tokens: 30,
      prompt_tokens_details: { cached_tokens: 60 },
      completion_tokens_details: { reasoning_tokens: 12 },
    })).toEqual({ inputTokens: 40, outputTokens: 30, cacheReadTokens: 60, cacheWriteTokens: 0, reasoningTokens: 12 });
  });

  it('ignores missing, malformed and non-token usage fields', () => {
    expect(mergeProviderUsage(undefined, {})).toBeUndefined();
    expect(mergeProviderUsage(undefined, { server_tool_use: { web_search_requests: 2 } })).toBeUndefined();
    const previous = mergeProviderUsage(undefined, { input_tokens: 5 });
    expect(mergeProviderUsage(previous, { server_tool_use: { web_search_requests: 2 } })).toBe(previous);
    expect(mergeProviderUsage(undefined, { input_tokens: Number.NaN, output_tokens: -4 }))
      .toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
  });

  it('keeps earlier token counts when a later delta reports null fields', () => {
    const start = mergeProviderUsage(undefined, { input_tokens: 120, cache_read_input_tokens: 30, output_tokens: 1 });
    const delta = mergeProviderUsage(start, { input_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null, output_tokens: 40, completion_tokens_details: { reasoning_tokens: null } });
    expect(delta).toEqual({ inputTokens: 120, outputTokens: 40, cacheReadTokens: 30, cacheWriteTokens: 0, reasoningTokens: 0 });
  });

  it('observes usage from both native Anthropic and normalised OpenRouter streams', async () => {
    const anthropic = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":1}}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":7},"delta":{"stop_reason":"end_turn"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    expect(await streamUsage(anthropic, false)).toMatchObject({ type: 'usage_observed', usage: { inputTokens: 12, outputTokens: 7 } });
    expect(await streamUsage(anthropic, true)).toMatchObject({ type: 'usage_observed', usage: { inputTokens: 12, outputTokens: 7 } });
  });

  it('uses calendar day, ISO week and calendar month ranges in UTC', () => {
    expect(usagePeriodRange('day', '2026-12-08')).toEqual({ startDay: '2026-12-08', endDay: '2026-12-08' });
    expect(usagePeriodRange('week', '2026-12-08')).toEqual({ startDay: '2026-12-07', endDay: '2026-12-08' });
    expect(usagePeriodRange('month', '2026-12-08')).toEqual({ startDay: '2026-12-01', endDay: '2026-12-08' });
    expect(usagePeriodRange('week', '2026-01-01')).toEqual({ startDay: '2025-12-29', endDay: '2026-01-01' });
  });

  it('accumulates per-user daily rows and prunes old rows', async () => {
    const { env, db } = await environment();
    await recordUserModelUsage(env, { organisationId: 'org-a', userId: 'alice', day: '2026-12-08', requests: 1 });
    await recordUserModelUsage(env, { organisationId: 'org-a', userId: 'alice', day: '2026-12-08', usage: {
      inputTokens: 100, outputTokens: 40, cacheReadTokens: 20, cacheWriteTokens: 5, reasoningTokens: 8,
    } });
    await recordUserModelUsage(env, { organisationId: 'org-a', userId: 'system', day: '2026-12-08', requests: 1 });
    await recordUserModelUsage(env, { organisationId: 'org-a', userId: 'alice', day: '2024-01-01', requests: 1 });
    expect(db.raw.prepare("SELECT requests,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens FROM model_usage_user_daily WHERE user_id='alice' AND day='2026-12-08'").get())
      .toEqual({ requests: 1, input_tokens: 100, output_tokens: 40, cache_read_tokens: 20, cache_write_tokens: 5, reasoning_tokens: 8 });
    expect(await pruneModelUserUsage(env.DB, '2026-12-08')).toBe(1);
    expect(db.raw.prepare("SELECT count(*) AS count FROM model_usage_user_daily WHERE day='2024-01-01'").get()).toEqual({ count: 0 });
  });

  it('records request and token usage through the email AI reply route', async () => {
    const { env, db } = await environment();
    const fetch = vi.fn(async () => Response.json({
      content: [{ type: 'text', text: 'A review draft is ready.' }], stop_reason: 'end_turn',
      usage: { input_tokens: 15, output_tokens: 9, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
    }));
    vi.stubGlobal('fetch', fetch);
    const response = await app.fetch(accountRequest('/api/email/ai-reply', 'POST', {
      subject: 'Viewing', from: [{ address: 'aoife@example.test' }], to: [], date: '', text: 'Can I view it?', truncated: false,
    }), env);
    expect(response.status).toBe(200);
    expect(db.raw.prepare("SELECT requests,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens FROM model_usage_user_daily WHERE user_id='alice'").get())
      .toEqual({ requests: 1, input_tokens: 15, output_tokens: 9, cache_read_tokens: 3, cache_write_tokens: 2 });
  });

  it('records a workspace chat stream against the owning user with provider usage', async () => {
    const fixture = await createWorkspaceFixture({ runtimeMocks: false });
    const sessionId = 'usage-stream-session';
    expect((await fixture.workspace.runtimeRequest(new Request('http://office.internal/sessions', {
      method: 'POST', body: JSON.stringify({
        header: { id: sessionId, version: 4, createdAt: Date.now(), isSeeded: false }, inheritedEventCount: 0,
      }),
    }), 'current')).status).toBe(200);
    fixture.values.set('run', { sessionId, startedAt: Date.now() });
    fixture.env.MODEL_PROVIDER = 'deepseek';
    const stream = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":11,"cache_read_input_tokens":2}}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":6},"delta":{"stop_reason":"end_turn"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } })));
    try {
      const response = await fixture.workspace.runtimeRequest(new Request('http://office.internal/anthropic/v1/messages', {
        method: 'POST', headers: { 'x-deepseek-harness-session-id': sessionId },
        body: JSON.stringify({ model: 'deepseek-flash', max_tokens: 8192, stream: true, messages: [{ role: 'user', content: 'Hello' }] }),
      }), 'current');
      expect(response.status).toBe(200);
      await response.text();
      await Promise.resolve();
      expect(fixture.db.raw.prepare("SELECT requests,input_tokens,output_tokens,cache_read_tokens FROM model_usage_user_daily WHERE user_id='alice'").get())
        .toEqual({ requests: 1, input_tokens: 11, output_tokens: 6, cache_read_tokens: 2 });
    } finally { vi.unstubAllGlobals(); }
  });

  it('keeps message_start tokens when a workspace chat stream is cancelled mid-flight', async () => {
    const fixture = await createWorkspaceFixture({ runtimeMocks: false });
    const sessionId = 'usage-cancel-session';
    expect((await fixture.workspace.runtimeRequest(new Request('http://office.internal/sessions', {
      method: 'POST', body: JSON.stringify({
        header: { id: sessionId, version: 4, createdAt: Date.now(), isSeeded: false }, inheritedEventCount: 0,
      }),
    }), 'current')).status).toBe(200);
    fixture.values.set('run', { sessionId, startedAt: Date.now() });
    fixture.env.MODEL_PROVIDER = 'deepseek';
    const partial = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":900,"cache_read_input_tokens":50}}}\n\n';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(partial, { headers: { 'content-type': 'text/event-stream' } })));
    try {
      const response = await fixture.workspace.runtimeRequest(new Request('http://office.internal/anthropic/v1/messages', {
        method: 'POST', headers: { 'x-deepseek-harness-session-id': sessionId },
        body: JSON.stringify({ model: 'deepseek-flash', max_tokens: 8192, stream: true, messages: [{ role: 'user', content: 'Long task' }] }),
      }), 'current');
      expect(response.status).toBe(200);
      const reader = response.body?.getReader();
      await reader?.read();
      await reader?.cancel();
      await Promise.resolve();
      await Promise.resolve();
      expect(fixture.db.raw.prepare("SELECT requests,input_tokens,cache_read_tokens FROM model_usage_user_daily WHERE user_id='alice'").get())
        .toEqual({ requests: 1, input_tokens: 900, cache_read_tokens: 50 });
    } finally { vi.unstubAllGlobals(); }
  });

  it('serves an organisation-scoped admin usage report with separate Automation row', async () => {
    const { env, db } = await environment();
    for (const [day, user, requests, input, output] of [
      ['2026-12-08', 'alice', 2, 100, 40],
      ['2026-12-07', 'alice', 1, 50, 20],
      ['2026-12-08', 'system', 1, 30, 10],
      ['2026-11-05', 'alice', 1, 400, 200],
    ] as const) {
      await recordUserModelUsage(env, { organisationId: 'org-a', userId: user, day, requests, usage: {
        inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      } });
    }
    await recordUserModelUsage(env, { organisationId: 'org-b', userId: 'bob', day: '2026-12-08', requests: 3 });
    const report = await organisationUsage(env, 'org-a', 'month', '2026-12-08');
    expect(report.startDay).toBe('2026-12-01');
    expect(report.users).toHaveLength(2);
    expect(report.users.find(row => row.role === 'system')).toMatchObject({ name: 'Automation', requests: 1, totalTokens: 40 });
    expect(report.users.find(row => row.email === 'alice@example.com')).toMatchObject({ requests: 3, totalTokens: 210 });
    expect(report.totals.requests).toBe(4);
    expect(report.dailySeries).toHaveLength(2);
    expect(db.raw.prepare("SELECT count(*) AS count FROM model_usage_user_daily WHERE organisation_id='org-b'").get()).toEqual({ count: 1 });

    const admin = await app.fetch(accountRequest('/api/usage?period=week'), env);
    expect(admin.status).toBe(200);
    env.WORKSPACE_ROUTING = 'shared';
    expect((await app.fetch(accountRequest('/api/usage?period=week'), env)).status).toBe(200);
    expect(admin.headers.get('cache-control')).toContain('no-store');
    const body = await admin.json() as { organisationId: string; period: string; totals: { requests: number } };
    expect(body.organisationId).toBe('org-a');
    expect(body.period).toBe('week');
    expect(body.totals.requests).toBe(4);
    const memberEnv = await environment();
    memberEnv.db.raw.prepare("UPDATE memberships SET role='member' WHERE user_id='alice'").run();
    expect((await app.fetch(accountRequest('/api/usage'), memberEnv.env)).status).toBe(403);
    expect((await app.fetch(new Request('https://office.example.com/api/usage'), env)).status).toBe(401);
    expect((await app.fetch(accountRequest('/api/usage?period=year'), env)).status).toBe(400);
  });
});
