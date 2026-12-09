import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TraceArchive } from '../apps/gateway/src/trace-archive.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

class MemoryR2 {
  readonly objects = new Map<string, Uint8Array>();
  failPuts = false;
  failPutSession?: string;
  failDeletes = false;
  readonly put = vi.fn(async (key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>) => {
    if (this.failPuts || (this.failPutSession && key.includes(`/${this.failPutSession}/`))) throw new Error('R2 unavailable');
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

  it('archives only declared native attachment blocks, not digest-shaped message text', async () => {
    const fixture = await createWorkspaceFixture();
    enableTraceStorage(fixture);
    const saved = await fixture.workspace.putArtifact(
      '__attachments__/declared.txt', new TextEncoder().encode('exact bytes'), 'text/plain', 'attachment',
    );
    (fixture.files as any).get = vi.fn(async () => ({ body: new Blob(['exact bytes']).stream() }));
    await runtimeRequest(fixture.workspace, '/sessions', { header: { id: 'typed-attachment-chat', createdAt: 1000 } });
    await runtimeRequest(fixture.workspace, '/sessions/typed-attachment-chat/append', [{
      seq: 0, time: 2000, type: 'user/message',
      data: { content: [{ type: 'text', text: `A checksum in prose: sha256:${saved.digest}` }] },
    }]);

    let lines = await exportedLines(await fixture.workspace.traceDownload('typed-attachment-chat'));
    expect(lines[0].manifest.attachments).toEqual([]);

    await runtimeRequest(fixture.workspace, '/sessions/typed-attachment-chat/append', [{
      seq: 1, time: 3000, type: 'user/message', data: { content: [{
        type: 'file', attachment: {
          attachmentId: `sha256:${saved.digest}`, name: 'declared.txt', mediaType: 'text/plain', bytes: saved.bytes,
        },
      }] },
    }]);
    lines = await exportedLines(await fixture.workspace.traceDownload('typed-attachment-chat'));
    expect(lines[0].manifest.attachments).toEqual([
      expect.objectContaining({ digest: saved.digest, available: true, source: { artifactId: saved.id, filename: '__attachments__/declared.txt' } }),
    ]);
  });

  it('waits for a pending attachment publication before completing the export', async () => {
    const fixture = await createWorkspaceFixture();
    enableTraceStorage(fixture);
    const bytes = new TextEncoder().encode('publishing bytes');
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
      .map(value => value.toString(16).padStart(2, '0')).join('');
    let uploadStarted!: () => void;
    let finishUpload!: () => void;
    const started = new Promise<void>(resolve => { uploadStarted = resolve; });
    const paused = new Promise<void>(resolve => { finishUpload = resolve; });
    fixture.files.put.mockImplementationOnce(async () => { uploadStarted(); await paused; });
    (fixture.files as any).get = vi.fn(async () => ({ body: new Blob([bytes]).stream() }));
    const saving = fixture.workspace.putArtifact('__attachments__/publishing.txt', bytes, 'text/plain', 'attachment');
    await started;

    const sessionId = 'pending-attachment-chat';
    await runtimeRequest(fixture.workspace, '/sessions', { header: { id: sessionId, createdAt: 1000 } });
    await runtimeRequest(fixture.workspace, `/sessions/${sessionId}/append`, [{
      seq: 0, time: 2000, type: 'user/message', data: { content: [{
        type: 'file', attachment: {
          attachmentId: `sha256:${digest}`, name: 'publishing.txt', mediaType: 'text/plain', bytes: bytes.byteLength,
        },
      }] },
    }]);

    expect((await fixture.workspace.traceDownload(sessionId)).status).toBe(409);
    expect((fixture.values.get(`trace:v1:state:${sessionId}`) as { attachmentsThrough?: number }).attachmentsThrough).toBeUndefined();

    finishUpload();
    const saved = await saving;
    const lines = await exportedLines(await fixture.workspace.traceDownload(sessionId));
    expect(lines[0].manifest.attachments).toEqual([
      expect.objectContaining({ digest, available: true, source: { artifactId: saved.id, filename: '__attachments__/publishing.txt' } }),
    ]);
    expect((fixture.values.get(`trace:v1:state:${sessionId}`) as { attachmentsThrough?: number }).attachmentsThrough).toBe(1);
  });

  it('records an unknown declared attachment as unavailable without blocking valid history', async () => {
    const fixture = await createWorkspaceFixture();
    enableTraceStorage(fixture);
    const digest = 'd'.repeat(64), sessionId = 'unknown-attachment-chat';
    await runtimeRequest(fixture.workspace, '/sessions', { header: { id: sessionId, createdAt: 1000 } });
    await runtimeRequest(fixture.workspace, `/sessions/${sessionId}/append`, [{
      seq: 0, time: 2000, type: 'user/message', data: { content: [{
        type: 'file', attachment: {
          attachmentId: `sha256:${digest}`, name: 'missing.txt', mediaType: 'text/plain', bytes: 12,
        },
      }] },
    }]);

    const lines = await exportedLines(await fixture.workspace.traceDownload(sessionId));
    expect(lines[0].manifest.attachments).toEqual([{
      digest, contentType: 'application/octet-stream', available: false, unavailableReason: 'source_missing',
    }]);
    expect((fixture.values.get(`trace:v1:state:${sessionId}`) as { attachmentsThrough?: number }).attachmentsThrough).toBe(1);
  });

  it('abandons an interrupted stale upload instead of blocking its trace indefinitely', async () => {
    const fixture = await createWorkspaceFixture();
    enableTraceStorage(fixture);
    const digest = 'e'.repeat(64), sessionId = 'stale-pending-attachment-chat';
    (fixture.workspace as any).ctx.storage.sql.exec(`INSERT INTO office_artifacts
      (id,filename,key,bytes,content_type,digest,status,kind,created_at,created_at_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?)`, crypto.randomUUID(), '__attachments__/interrupted.txt',
    `${fixture.row.id}/artifacts/interrupted`, 12, 'text/plain', digest, 'pending', 'attachment', 1, 1000);
    await runtimeRequest(fixture.workspace, '/sessions', { header: { id: sessionId, createdAt: 1000 } });
    await runtimeRequest(fixture.workspace, `/sessions/${sessionId}/append`, [{
      seq: 0, time: 2000, type: 'message', data: { attachment: `sha256:${digest}` },
    }]);

    const lines = await exportedLines(await fixture.workspace.traceDownload(sessionId));
    expect(lines[0].manifest.attachments).toEqual([expect.objectContaining({
      digest, available: false, unavailableReason: 'source_missing',
    })]);
    expect(fixture.files.delete).toHaveBeenCalledWith(`${fixture.row.id}/artifacts/interrupted`);
    expect((fixture.workspace as any).ctx.storage.sql.exec(
      'SELECT id FROM office_artifacts WHERE digest=?', digest,
    ).toArray()).toEqual([]);
  });

  it('waits for a live same-digest upload and preserves both source identities', async () => {
    const fixture = await createWorkspaceFixture();
    enableTraceStorage(fixture);
    const bytes = new TextEncoder().encode('shared live bytes');
    const first = await fixture.workspace.putArtifact('__attachments__/first-live.txt', bytes, 'text/plain', 'attachment');
    let uploadStarted!: () => void;
    let finishUpload!: () => void;
    const started = new Promise<void>(resolve => { uploadStarted = resolve; });
    const paused = new Promise<void>(resolve => { finishUpload = resolve; });
    fixture.files.put.mockImplementationOnce(async () => { uploadStarted(); await paused; });
    (fixture.files as any).get = vi.fn(async () => ({ body: new Blob([bytes]).stream() }));
    const saving = fixture.workspace.putArtifact('__attachments__/second-live.txt', bytes, 'text/plain', 'attachment');
    await started;
    const sessionId = 'same-digest-live-chat';
    await runtimeRequest(fixture.workspace, '/sessions', { header: { id: sessionId, createdAt: 1000 } });
    await runtimeRequest(fixture.workspace, `/sessions/${sessionId}/append`, [{
      seq: 0, time: 2000, type: 'message', data: { attachment: `sha256:${first.digest}` },
    }]);

    expect((await fixture.workspace.traceDownload(sessionId)).status).toBe(409);
    finishUpload();
    const second = await saving;
    const lines = await exportedLines(await fixture.workspace.traceDownload(sessionId));
    expect(lines[0].manifest.attachments.map((item: any) => item.source.artifactId).sort()).toEqual(
      [first.id, second.id].sort(),
    );
  });

  it('rejects a stale event append that resumes after trace preparation', async () => {
    const fixture = await createWorkspaceFixture();
    enableTraceStorage(fixture);
    const sessionId = 'stale-append-chat';
    await runtimeRequest(fixture.workspace, '/sessions', { header: { id: sessionId, createdAt: 1000 } });
    const prepare = TraceArchive.prototype.prepare;
    let prepared!: () => void;
    let resume!: () => void;
    const ready = new Promise<void>(resolve => { prepared = resolve; });
    const paused = new Promise<void>(resolve => { resume = resolve; });
    vi.spyOn(TraceArchive.prototype, 'prepare').mockImplementation(async function (this: TraceArchive, ...args) {
      await prepare.apply(this, args);
      prepared();
      await paused;
    });

    const append = runtimeRequest(fixture.workspace, `/sessions/${sessionId}/append`, [
      { seq: 0, time: 2000, type: 'session/title', data: { title: 'Old runtime' } },
    ]);
    await ready;
    await fixture.workspace.stopWorkspace();
    resume();

    expect((await append).status).toBe(403);
    expect((fixture.workspace as any).store.session(sessionId).eventCount).toBe(0);
  });

  it('exports a caught-up session when an unrelated session drain fails', async () => {
    const fixture = await createWorkspaceFixture();
    const r2 = enableTraceStorage(fixture);
    for (const id of ['broken-chat', 'healthy-chat']) {
      await runtimeRequest(fixture.workspace, '/sessions', { header: { id, createdAt: 1000 } });
      await runtimeRequest(fixture.workspace, `/sessions/${id}/append`, [
        { seq: 0, time: 2000, type: 'session/title', data: { title: id } },
      ]);
    }
    r2.failPutSession = 'broken-chat';

    const response = await fixture.workspace.traceDownload('healthy-chat');
    const lines = await exportedLines(response);
    expect(lines.some(line => line.event?.data?.title === 'healthy-chat')).toBe(true);
    expect((await fixture.workspace.traceDownload('broken-chat')).status).toBe(409);
  });

  it('exports an explicit unavailable reference when exact attachment bytes are missing', async () => {
    const fixture = await createWorkspaceFixture();
    const r2 = enableTraceStorage(fixture);
    (fixture.files as any).get = vi.fn(async () => null);
    const saved = await fixture.workspace.putArtifact(
      '__attachments__/missing.txt', new TextEncoder().encode('exact bytes'), 'text/plain', 'attachment',
    );
    await runtimeRequest(fixture.workspace, '/sessions', { header: { id: 'missing-attachment-chat', createdAt: 1000 } });
    await runtimeRequest(fixture.workspace, '/sessions/missing-attachment-chat/append', [
      { seq: 0, time: 2000, type: 'message', data: { attachment: `sha256:${saved.digest}` } },
    ]);

    const lines = await exportedLines(await fixture.workspace.traceDownload('missing-attachment-chat'));
    expect(lines[0]).toMatchObject({
      kind: 'session_manifest',
      manifest: {
        attachments: [{
          digest: saved.digest,
          contentType: 'text/plain',
          available: false,
          unavailableReason: 'source_missing',
          source: { artifactId: saved.id, filename: '__attachments__/missing.txt' },
        }],
      },
    });

    r2.failPuts = true;
    const repeated = await exportedLines(await fixture.workspace.traceDownload('missing-attachment-chat'));
    expect(repeated[0]).toMatchObject({
      manifest: { attachments: [expect.objectContaining({ digest: saved.digest, available: false })] },
    });
  });

  it('reuses an archived attachment reference when later manifest writes are unavailable', async () => {
    const fixture = await createWorkspaceFixture();
    const r2 = enableTraceStorage(fixture);
    const saved = await fixture.workspace.putArtifact(
      '__attachments__/available.txt', new TextEncoder().encode('exact bytes'), 'text/plain', 'attachment',
    );
    const getSource = vi.fn(async () => ({ body: new Blob(['exact bytes']).stream() }));
    (fixture.files as any).get = getSource;
    (fixture.files as any).get = vi.fn(async () => ({ body: new Blob(['exact bytes']).stream() }));
    await runtimeRequest(fixture.workspace, '/sessions', { header: { id: 'available-attachment-chat', createdAt: 1000 } });
    await runtimeRequest(fixture.workspace, '/sessions/available-attachment-chat/append', [
      { seq: 0, time: 2000, type: 'message', data: { attachment: `sha256:${saved.digest}` } },
    ]);

    const lines = await exportedLines(await fixture.workspace.traceDownload('available-attachment-chat'));
    expect(lines[0]).toMatchObject({
      manifest: { attachments: [expect.objectContaining({ digest: saved.digest, available: true })] },
    });

    const putCount = r2.put.mock.calls.length;
    r2.failPuts = true;
    const response = await fixture.workspace.traceDownload('available-attachment-chat');
    expect(r2.put.mock.calls.slice(putCount).map(([key]) => key)).toEqual([]);
    const repeated = await exportedLines(response);
    expect(repeated[0]).toMatchObject({
      manifest: { attachments: [expect.objectContaining({ digest: saved.digest, available: true })] },
    });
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

  it('purges only unreferenced attachments with a bounded structural history scan', async () => {
    const fixture = await createWorkspaceFixture();
    enableTraceStorage(fixture);
    const retained = await fixture.workspace.putArtifact(
      '__attachments__/retained.txt', new TextEncoder().encode('retained'), 'text/plain', 'attachment',
    );
    const proseOnly = await fixture.workspace.putArtifact(
      '__attachments__/prose-only.txt', new TextEncoder().encode('prose only'), 'text/plain', 'attachment',
    );
    const deletedSessionOnly = await fixture.workspace.putArtifact(
      '__attachments__/deleted-session.txt', new TextEncoder().encode('deleted session'), 'text/plain', 'attachment',
    );
    await runtimeRequest(fixture.workspace, '/sessions', { header: { id: 'attachment-survivor', createdAt: 1000 } });
    await runtimeRequest(fixture.workspace, '/sessions/attachment-survivor/append', Array.from({ length: 101 }, (_, seq) => ({
      seq, time: 2000 + seq, type: 'user/message',
      data: { content: [{ type: 'text', text: seq === 0 ? `Checksum sha256:${proseOnly.digest}` : `Message ${seq}` }] },
    })));
    await runtimeRequest(fixture.workspace, '/sessions/attachment-survivor/append', [{
      seq: 101, time: 2200, type: 'user/message', data: { content: [{
        type: 'file', attachment: { attachmentId: `sha256:${retained.digest}`, name: 'retained.txt', mediaType: 'text/plain', bytes: retained.bytes },
      }] },
    }]);
    await runtimeRequest(fixture.workspace, '/sessions', { header: { id: 'attachment-deleted', createdAt: 3000 } });
    await runtimeRequest(fixture.workspace, '/sessions/attachment-deleted/append', [{
      seq: 0, time: 4000, type: 'user/message', data: { content: [{
        type: 'file', attachment: {
          attachmentId: `sha256:${deletedSessionOnly.digest}`, name: 'deleted-session.txt', mediaType: 'text/plain', bytes: deletedSessionOnly.bytes,
        },
      }] },
    }]);
    const exec = vi.spyOn((fixture.workspace as any).ctx.storage.sql, 'exec');

    await fixture.workspace.deleteHistory('attachment-deleted');

    expect(await fixture.workspace.listArtifacts()).toEqual([
      expect.objectContaining({ id: retained.id, status: 'ready' }),
    ]);
    expect(fixture.files.delete).toHaveBeenCalledTimes(2);
    const historyQueries = exec.mock.calls.filter(([query]) => String(query).includes('SELECT rowid AS row_id,event FROM office_events'));
    expect(historyQueries.length).toBeGreaterThanOrEqual(2);
    expect(historyQueries.every(([query]) => String(query).includes('LIMIT 16'))).toBe(true);
  });

  it('preserves local history when archive deletion fails and removes it after retry', async () => {
    const fixture = await createWorkspaceFixture();
    const r2 = enableTraceStorage(fixture);
    const { workspace } = fixture;
    await runtimeRequest(workspace, '/sessions', { header: { id: 'retry-delete-chat', createdAt: 1000 } });
    await runtimeRequest(workspace, '/sessions/retry-delete-chat/append', [
      { seq: 0, time: 2000, type: 'session/title', data: { title: 'Keep until archive purge succeeds' } },
    ]);
    await runtimeRequest(workspace, '/sessions', { header: { id: 'healthy-during-delete-retry', createdAt: 3000 } });
    await runtimeRequest(workspace, '/sessions/healthy-during-delete-retry/append', [
      { seq: 0, time: 4000, type: 'session/title', data: { title: 'Independent export' } },
    ]);
    await workspace.drainTraceArchive();
    r2.failDeletes = true;

    await expect(workspace.deleteHistory('retry-delete-chat')).rejects.toThrow('R2 delete unavailable');
    expect((await workspace.status()).conversations).toEqual(expect.arrayContaining([
      expect.objectContaining({ header: expect.objectContaining({ id: 'retry-delete-chat' }) }),
    ]));
    expect(fixture.values.get('trace:v1:tombstone:retry-delete-chat')).toEqual(expect.objectContaining({ deletedAt: expect.any(Number) }));

    expect((await workspace.traceDownload('healthy-during-delete-retry')).status).toBe(200);

    r2.failDeletes = false;
    await workspace.deleteHistory('retry-delete-chat');

    expect((await workspace.status()).conversations).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ header: expect.objectContaining({ id: 'retry-delete-chat' }) }),
    ]));
    expect([...r2.objects.keys()].some(key => key.includes('/retry-delete-chat/'))).toBe(false);
    expect([...r2.objects.keys()].some(key => key.includes('/healthy-during-delete-retry/'))).toBe(true);
    expect(fixture.values.get('trace:v1:tombstone:retry-delete-chat')).toEqual(expect.objectContaining({ purgedAt: expect.any(Number) }));
  });

  it('treats missing and repeated conversation deletion as a no-op without stopping the runtime or creating tombstones', async () => {
    const fixture = await createWorkspaceFixture();
    enableTraceStorage(fixture);
    const stop = vi.spyOn(fixture.workspace, 'stopWorkspace');

    await fixture.workspace.deleteHistory('never-created');
    expect(stop).not.toHaveBeenCalled();
    expect([...fixture.values.keys()].some(key => key.includes('never-created'))).toBe(false);
    expect((fixture.workspace as any).ctx.storage.sql.exec(
      "SELECT id FROM office_tombstones WHERE kind='session' AND id=?", 'never-created',
    ).toArray()).toEqual([]);

    const sessionId = 'repeat-delete-chat';
    await runtimeRequest(fixture.workspace, '/sessions', { header: { id: sessionId, createdAt: 1000 } });
    await fixture.workspace.deleteHistory(sessionId);
    expect(stop).toHaveBeenCalledTimes(1);
    const keysAfterDelete = [...fixture.values.keys()].sort();

    stop.mockClear();
    await fixture.workspace.deleteHistory(sessionId);
    expect(stop).not.toHaveBeenCalled();
    expect([...fixture.values.keys()].sort()).toEqual(keysAfterDelete);
  });

  it('holds the launch gate after runtime stop until conversation deletion finishes', async () => {
    const fixture = await createWorkspaceFixture();
    enableTraceStorage(fixture);
    const sessionId = 'maintenance-gated-chat';
    await runtimeRequest(fixture.workspace, '/sessions', { header: { id: sessionId, createdAt: 1000 } });
    let deletionReached!: () => void;
    let finishDeletion!: () => void;
    const reached = new Promise<void>(resolve => { deletionReached = resolve; });
    const paused = new Promise<void>(resolve => { finishDeletion = resolve; });
    const original = TraceArchive.prototype.deleteSession;
    vi.spyOn(TraceArchive.prototype, 'deleteSession').mockImplementation(async function (this: TraceArchive, ...args) {
      deletionReached();
      await paused;
      return original.apply(this, args);
    });
    const startRuntime = vi.spyOn(fixture.workspace as any, 'startRuntime').mockResolvedValue(undefined);

    const deletion = fixture.workspace.deleteHistory(sessionId);
    await reached;

    await expect(fixture.workspace.launch()).rejects.toThrow('Workspace is unavailable');
    expect((await fixture.workspace.proxy(new Request('http://office.internal/'), 'a'.repeat(43), 'b'.repeat(43))).status).toBe(409);
    await fixture.workspace.prewarm('signed-in-session');
    expect(await fixture.workspace.listSchedules('warmAfterSignIn')).toEqual([]);
    expect(startRuntime).not.toHaveBeenCalled();

    finishDeletion();
    await deletion;
    await expect(fixture.workspace.launch()).resolves.toBeUndefined();
    expect(startRuntime).toHaveBeenCalledOnce();
  });

  it('scans new attachment history once per session and leaves caught-up sessions idle', async () => {
    const fixture = await createWorkspaceFixture();
    const r2 = enableTraceStorage(fixture);
    const getSource = vi.fn(async () => ({ body: new Blob(['exact bytes']).stream() }));
    (fixture.files as any).get = getSource;
    const attachments = [];
    for (let index = 0; index < 12; index += 1) attachments.push(await fixture.workspace.putArtifact(
      `__attachments__/source-${index}.txt`, new TextEncoder().encode(`bytes ${index}`), 'text/plain', 'attachment',
    ));
    for (let index = 0; index < 4; index += 1) {
      await runtimeRequest(fixture.workspace, '/sessions', { header: { id: `scale-${index}`, createdAt: 1000 } });
      await runtimeRequest(fixture.workspace, `/sessions/scale-${index}/append`, [
        { seq: 0, time: 2000, type: 'message', data: { attachment: `sha256:${attachments[index]!.digest}` } },
      ]);
    }
    const exec = vi.spyOn((fixture.workspace as any).ctx.storage.sql, 'exec');
    await fixture.workspace.drainTraceArchive();
    const scanQueries = () => exec.mock.calls.filter(([query]) => String(query).includes('SELECT seq,event FROM office_events'));
    expect(scanQueries()).toHaveLength(4);
    expect(exec.mock.calls.some(([query]) => String(query).includes('instr(event'))).toBe(false);
    expect(getSource).toHaveBeenCalledTimes(4);

    exec.mockClear();
    r2.get.mockClear();
    r2.put.mockClear();
    await fixture.workspace.drainTraceArchive();
    expect(scanQueries()).toHaveLength(0);
    expect(getSource).toHaveBeenCalledTimes(4);
    expect(r2.get).not.toHaveBeenCalled();
    expect(r2.put).not.toHaveBeenCalled();

    await runtimeRequest(fixture.workspace, '/sessions/scale-0/append', [
      { seq: 1, time: 3000, type: 'message', data: { attachment: `sha256:${attachments[0]!.digest}` } },
    ]);
    await fixture.workspace.drainTraceArchive();
    expect(scanQueries()).toHaveLength(1);
    expect(scanQueries()[0]!.slice(1, 4)).toEqual(['scale-0', 1, 2]);
    expect(getSource).toHaveBeenCalledTimes(4);
  });

  it('retries an interrupted attachment scan without losing same-digest source identities', async () => {
    const fixture = await createWorkspaceFixture();
    enableTraceStorage(fixture);
    const bytes = new TextEncoder().encode('identical bytes');
    const first = await fixture.workspace.putArtifact('__attachments__/first.txt', bytes, 'text/plain', 'attachment');
    const second = await fixture.workspace.putArtifact('__attachments__/second.txt', bytes, 'text/plain', 'attachment');
    let calls = 0;
    const getSource = vi.fn(async () => {
      if (++calls === 2) throw new Error('Transient source failure');
      return { body: new Blob([bytes]).stream() };
    });
    (fixture.files as any).get = getSource;
    await runtimeRequest(fixture.workspace, '/sessions', { header: { id: 'retry-attachments', createdAt: 1000 } });
    await runtimeRequest(fixture.workspace, '/sessions/retry-attachments/append', [
      { seq: 0, time: 2000, type: 'message', data: { attachment: `sha256:${first.digest}` } },
    ]);
    expect(await fixture.workspace.drainTraceArchive()).toEqual(new Set(['retry-attachments']));
    const state = () => fixture.values.get('trace:v1:state:retry-attachments') as { attachmentsThrough?: number };
    expect(state().attachmentsThrough).toBeUndefined();

    const lines = await exportedLines(await fixture.workspace.traceDownload('retry-attachments'));
    expect(lines[0].manifest.attachments.map((item: any) => item.source.artifactId)).toEqual([first.id, second.id]);
    expect(state().attachmentsThrough).toBe(1);
    expect(getSource).toHaveBeenCalledTimes(3);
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

  it.each(['stopped', 'replaced', 'revoked'] as const)('does not dispatch a model request %s while its trace snapshot was saving', async state => {
    const fixture = await modelFixture();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const capture = TraceArchive.prototype.captureRequest;
    let snapshotSaved!: () => void;
    let resume!: () => void;
    const saved = new Promise<void>(resolve => { snapshotSaved = resolve; });
    const paused = new Promise<void>(resolve => { resume = resolve; });
    vi.spyOn(TraceArchive.prototype, 'captureRequest').mockImplementation(async function (this: TraceArchive, ...args) {
      const id = await capture.apply(this, args);
      snapshotSaved();
      await paused;
      return id;
    });
    const provider = vi.fn(async () => new Response('unexpected provider call'));
    vi.stubGlobal('fetch', provider);

    const request = fixture.request();
    await saved;
    if (state === 'stopped') await fixture.workspace.stopWorkspace();
    else if (state === 'replaced') fixture.values.set('epoch', 'replacement');
    else await fixture.env.DB.prepare("UPDATE memberships SET status='removed' WHERE user_id='alice' AND organisation_id='org-a'").run();
    resume();

    expect((await request).status).toBe(403);
    await Promise.all(fixture.pending);
    expect(provider).not.toHaveBeenCalled();
    if (state === 'revoked') await fixture.env.DB.prepare("UPDATE memberships SET status='active' WHERE user_id='alice' AND organisation_id='org-a'").run();
    const lines = await exportedLines(await fixture.workspace.traceDownload(fixture.sessionId));
    expect(lines.find(line => line.kind === 'model_request_terminal')).toMatchObject({ status: 'cancelled' });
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

  it('dispatches for a healthy session when unrelated pending metadata is corrupt', async () => {
    const fixture = await modelFixture();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await runtimeRequest(fixture.workspace, '/sessions', { header: { id: 'poisoned-pending-chat', createdAt: 2000 } });
    await runtimeRequest(fixture.workspace, '/sessions/poisoned-pending-chat/append', [
      { seq: 0, time: 3000, type: 'session/title', data: { title: 'Unrelated' } },
    ]);
    fixture.values.set('trace:v1:pending:poisoned-pending-chat:request:bad:meta', null);
    const events = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    const provider = vi.fn(async () => new Response(events, { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', provider);

    const response = await fixture.request();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(events);
    await Promise.all(fixture.pending);
    expect(provider).toHaveBeenCalledOnce();
  });

  it('counts every local event when an unrelated archive boundary is corrupt', async () => {
    const fixture = await modelFixture();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await runtimeRequest(fixture.workspace, '/sessions', { header: { id: 'corrupt-boundary-chat', createdAt: 2000 } });
    await runtimeRequest(fixture.workspace, '/sessions/corrupt-boundary-chat/append', [
      { seq: 0, time: 3000, type: 'message', data: { text: 'first local event' } },
      { seq: 1, time: 4000, type: 'message', data: { text: 'second local event' } },
    ]);
    const stateKey = 'trace:v1:state:corrupt-boundary-chat';
    fixture.values.set(stateKey, { ...(fixture.values.get(stateKey) as object), archivedThrough: 'invalid' });
    const localEventBytes = ((fixture.workspace as any).ctx.storage.sql.exec(
      'SELECT COALESCE(SUM(LENGTH(CAST(event AS BLOB))),0) AS bytes FROM office_events WHERE session_id=?',
      'corrupt-boundary-chat',
    ).toArray()[0] as { bytes: number }).bytes;
    const capacity = vi.spyOn(TraceArchive.prototype, 'assertCapacity');
    let providerBodyBytes = 0;
    const events = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      providerBodyBytes = new TextEncoder().encode(String(init?.body ?? '')).length;
      return new Response(events, { headers: { 'content-type': 'text/event-stream' } });
    }));

    const response = await fixture.request();
    expect(await response.text()).toBe(events);
    await Promise.all(fixture.pending);
    expect(capacity).toHaveBeenCalledWith(localEventBytes + providerBodyBytes);
  });

  it('fails model admission closed when the global backlog counter is corrupt', async () => {
    const fixture = await modelFixture();
    fixture.values.set('trace:v1:pending-bytes', null);
    const provider = vi.fn();
    vi.stubGlobal('fetch', provider);

    await expect(fixture.request()).rejects.toThrow('backlog accounting is invalid');
    expect(provider).not.toHaveBeenCalled();
  });
});
