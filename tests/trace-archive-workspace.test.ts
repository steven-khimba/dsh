import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceFixture } from './workspace-fixture.js';

class MemoryR2 {
  readonly objects = new Map<string, Uint8Array>();
  failPuts = false;
  failDeletes = false;
  readonly put = vi.fn(async (key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>) => {
    if (this.failPuts) throw new Error('R2 unavailable');
    const bytes = typeof value === 'string'
      ? new TextEncoder().encode(value)
      : new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
    this.objects.set(key, bytes);
    return {};
  });
  readonly get = vi.fn(async (key: string) => {
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    return {
      body: new Blob([bytes]).stream(),
      arrayBuffer: async () => bytes.slice().buffer,
    };
  });
  readonly head = vi.fn(async (key: string) => this.objects.has(key) ? { key } : null);
  readonly list = vi.fn(async ({ prefix = '', limit = 1000 }: { prefix?: string; limit?: number } = {}) => ({
    objects: [...this.objects.keys()].filter(key => key.startsWith(prefix)).slice(0, limit).map(key => ({ key })),
    truncated: false,
  }));
  readonly delete = vi.fn(async (keys: string | string[]) => {
    if (this.failDeletes) throw new Error('R2 delete unavailable');
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  });
}

function enableTraceStorage(fixture: Awaited<ReturnType<typeof createWorkspaceFixture>>) {
  const r2 = new MemoryR2();
  fixture.env.TRACE_ARCHIVE = r2 as unknown as R2Bucket;
  const storage = (fixture.workspace as any).ctx.storage;
  storage.list = async ({ prefix = '', limit }: { prefix?: string; limit?: number } = {}) => new Map(
    [...fixture.values.entries()].filter(([key]) => key.startsWith(prefix)).slice(0, limit),
  );
  storage.delete = async (keys: string | string[]) => {
    for (const key of Array.isArray(keys) ? keys : [keys]) fixture.values.delete(key);
  };
  return r2;
}

function runtimeRequest(workspace: Awaited<ReturnType<typeof createWorkspaceFixture>>['workspace'], path: string, body: unknown) {
  return workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
  }), 'current');
}

async function exportedLines(response: Response) {
  expect(response.status).toBe(200);
  const compressed = new Uint8Array(await response.arrayBuffer());
  return gunzipSync(compressed).toString('utf8').trim().split('\n').map(line => JSON.parse(line));
}

async function modelFixture(provider: 'deepseek' | 'openrouter' = 'openrouter') {
  const fixture = await createWorkspaceFixture();
  const r2 = enableTraceStorage(fixture);
  if (provider === 'openrouter') {
    fixture.env.MODEL_PROVIDER = 'openrouter';
    fixture.env.OPENROUTER_API_KEY = 'openrouter-secret';
    fixture.env.OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
  }
  const pending: Promise<unknown>[] = [];
  (fixture.workspace as any).ctx.waitUntil = (promise: Promise<unknown>) => { pending.push(promise); };
  const sessionId = 'model-trace-chat';
  await runtimeRequest(fixture.workspace, '/sessions', {
    header: { id: sessionId, version: 4, createdAt: 1000, isSeeded: false }, inheritedEventCount: 0,
  });
  fixture.values.set('run', { sessionId, startedAt: Date.now() });
  const request = () => fixture.workspace.runtimeRequest(new Request('http://office.internal/anthropic/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-deepseek-harness-session-id': sessionId,
      'x-office-trace-turn': '7',
      'x-office-trace-step': '0',
      'x-office-trace-attempt': '2',
    },
    body: JSON.stringify({
      model: 'deepseek-flash', max_tokens: 8192, stream: true,
      messages: [{ role: 'user', content: 'Prepare the report' }],
      tools: [{
        name: 'save_report', description: 'Save the report',
        input_schema: { type: 'object', properties: { api_key: { type: 'string' }, title: { type: 'string' } } },
      }],
    }),
  }), 'current');
  return { ...fixture, r2, pending, request, sessionId };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('workspace trace archive', () => {
  it('keeps session persistence available when trace storage is not configured', async () => {
    const { workspace } = await createWorkspaceFixture();
    await runtimeRequest(workspace, '/sessions', { header: { id: 'ordinary-chat', createdAt: 1000 } });
    await runtimeRequest(workspace, '/sessions/ordinary-chat/append', [
      { seq: 0, time: 2000, type: 'session/title', data: { title: 'Still durable' } },
    ]);

    expect(await (await workspace.traceStatus('ordinary-chat')).json()).toMatchObject({
      enabled: false, sessionId: 'ordinary-chat', pendingBytes: 0, deleted: false,
    });
    expect((await workspace.traceDownload('ordinary-chat')).status).toBe(409);
  });

  it('captures only new session events and exports ordered gzip JSONL', async () => {
    const fixture = await createWorkspaceFixture();
    const { workspace } = fixture;
    await runtimeRequest(workspace, '/sessions', { header: { id: 'captured-chat', createdAt: 1000 } });
    // Simulate a session persisted before archive capture was deployed. Going
    // through the current append endpoint would correctly initialise capture.
    const oldEvent = { seq: 0, time: 2000, type: 'session/title', data: { title: 'Before capture' } };
    const sql = (workspace as any).ctx.storage.sql;
    sql.exec('INSERT INTO office_events VALUES(?,?,?)', 'captured-chat', 0, JSON.stringify(oldEvent));
    sql.exec('UPDATE office_sessions SET next_seq=1 WHERE id=?', 'captured-chat');
    const r2 = enableTraceStorage(fixture);

    await runtimeRequest(workspace, '/sessions/captured-chat/append', [
      { seq: 1, time: 3000, type: 'session/title', data: { title: 'Captured' } },
      { seq: 2, time: 4000, type: 'session/title', data: { title: 'Captured again' } },
    ]);
    await workspace.drainTraceArchive();

    const status = await (await workspace.traceStatus('captured-chat')).json() as Record<string, unknown>;
    expect(status).toMatchObject({ enabled: true, sessionId: 'captured-chat', captureStart: 1, archivedThrough: 3, deleted: false });
    expect([...r2.objects.keys()]).toEqual(expect.arrayContaining([
      expect.stringMatching(/\/captured-chat\/manifest\.json$/u),
      expect.stringMatching(/\/captured-chat\/chunks\/1-2-[a-f0-9]{64}\.jsonl\.gz$/u),
    ]));

    const lines = await exportedLines(await workspace.traceDownload('captured-chat'));
    expect(lines[0]).toMatchObject({ kind: 'session_manifest', manifest: { captureStart: 1, archivedThrough: 3 } });
    expect(lines.slice(1).map(line => line.event.seq)).toEqual([1, 2]);
    expect(lines.some(line => line.event?.data?.title === 'Before capture')).toBe(false);
  });

  it('removes a session archive before deleting its conversation', async () => {
    const fixture = await createWorkspaceFixture();
    const r2 = enableTraceStorage(fixture);
    const { workspace } = fixture;
    await runtimeRequest(workspace, '/sessions', { header: { id: 'deleted-chat', createdAt: 1000 } });
    await runtimeRequest(workspace, '/sessions/deleted-chat/append', [
      { seq: 0, time: 2000, type: 'session/title', data: { title: 'Remove me' } },
    ]);
    await workspace.drainTraceArchive();
    expect(r2.objects.size).toBeGreaterThan(0);

    await workspace.deleteHistory('deleted-chat');

    expect([...r2.objects.keys()]).toEqual([]);
    expect((await workspace.traceStatus('deleted-chat')).status).toBe(404);
    expect(fixture.values.has('trace:v1:tombstone:deleted-chat')).toBe(true);
  });

  it('preserves local history when archive deletion fails and removes it after retry', async () => {
    const fixture = await createWorkspaceFixture();
    const r2 = enableTraceStorage(fixture);
    const { workspace } = fixture;
    await runtimeRequest(workspace, '/sessions', { header: { id: 'retry-delete-chat', createdAt: 1000 } });
    await runtimeRequest(workspace, '/sessions/retry-delete-chat/append', [
      { seq: 0, time: 2000, type: 'session/title', data: { title: 'Keep until archive purge succeeds' } },
    ]);
    await workspace.drainTraceArchive();
    r2.failDeletes = true;

    await expect(workspace.deleteHistory('retry-delete-chat')).rejects.toThrow('R2 delete unavailable');
    expect((await workspace.status()).conversations).toEqual(expect.arrayContaining([
      expect.objectContaining({ header: expect.objectContaining({ id: 'retry-delete-chat' }) }),
    ]));
    expect(fixture.values.get('trace:v1:tombstone:retry-delete-chat')).toEqual(expect.objectContaining({ deletedAt: expect.any(Number) }));

    r2.failDeletes = false;
    await workspace.deleteHistory('retry-delete-chat');

    expect((await workspace.status()).conversations).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ header: expect.objectContaining({ id: 'retry-delete-chat' }) }),
    ]));
    expect(r2.objects.size).toBe(0);
    expect(fixture.values.get('trace:v1:tombstone:retry-delete-chat')).toEqual(expect.objectContaining({ purgedAt: expect.any(Number) }));
  });

  it('archives the final provider request with correlation and a terminal record', async () => {
    const fixture = await modelFixture();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const events = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","content":[]}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const provider = vi.fn(async () => new Response(events, { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', provider);

    const response = await fixture.request();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(events);
    await Promise.all(fixture.pending);

    const lines = await exportedLines(await fixture.workspace.traceDownload(fixture.sessionId));
    const request = lines.find(line => line.kind === 'model_request');
    const terminal = lines.find(line => line.kind === 'model_request_terminal');
    expect(request).toMatchObject({
      sessionId: fixture.sessionId, turn: 7, step: 0, attempt: 2, provider: 'openrouter',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      body: {
        model: 'deepseek/deepseek-v4.1-flash-1017',
        messages: [{ role: 'user', content: 'Prepare the report' }],
      },
    });
    expect(request.body.tools[0]).toMatchObject({
      name: 'save_report', input_schema: { properties: { api_key: { type: 'string' } } },
    });
    expect(terminal).toMatchObject({ requestId: request.requestId, status: 'completed' });
    expect(JSON.stringify(lines)).not.toContain('openrouter-secret');
    expect(provider).toHaveBeenCalledOnce();
  });

  it('archives a direct DeepSeek message_stop as completed', async () => {
    const fixture = await modelFixture('deepseek');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const events = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(events, { headers: { 'content-type': 'text/event-stream' } })));

    const response = await fixture.request();
    expect(await response.text()).toBe(events);
    await Promise.all(fixture.pending);

    const lines = await exportedLines(await fixture.workspace.traceDownload(fixture.sessionId));
    expect(lines.find(line => line.kind === 'model_request')).toMatchObject({ provider: 'deepseek', model: 'deepseek-flash' });
    expect(lines.find(line => line.kind === 'model_request_terminal')).toMatchObject({ status: 'completed' });
  });

  it('continues the provider request while an R2 failure leaves a durable retry', async () => {
    const fixture = await modelFixture();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    fixture.r2.failPuts = true;
    const events = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    const provider = vi.fn(async () => new Response(events, { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', provider);

    const response = await fixture.request();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(events);
    await Promise.all(fixture.pending);

    expect(provider).toHaveBeenCalledOnce();
    const status = await (await fixture.workspace.traceStatus(fixture.sessionId)).json() as Record<string, unknown>;
    expect(status).toMatchObject({ enabled: true, sessionId: fixture.sessionId });
    expect(Number(status.pendingBytes)).toBeGreaterThan(0);
    expect(status.lastError).toBe('R2 unavailable');
    expect([...fixture.values.keys()].some(key => key.startsWith(`trace:v1:pending:${fixture.sessionId}:request:`))).toBe(true);
    expect([...fixture.values.keys()].some(key => key.startsWith(`trace:v1:pending:${fixture.sessionId}:terminal:`))).toBe(true);
  });
});
