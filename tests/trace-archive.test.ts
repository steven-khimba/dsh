import { describe, expect, it } from 'vitest';
import { TraceArchive, TraceArchiveBacklogError } from '../apps/gateway/src/trace-archive.js';

class MemoryStorage {
  data = new Map<string, unknown>();
  failCommits = 0;
  async get<T>(key: string) { return this.data.get(key) as T | undefined; }
  async put(key: string, value: unknown) { this.data.set(key, value); }
  async delete(key: string | string[]) {
    const keys = Array.isArray(key) ? key : [key];
    if (keys.length > 128) throw new Error('Durable Object delete supports at most 128 keys');
    for (const item of keys) this.data.delete(item);
  }
  async list<T>({ prefix = '', startAfter = '', limit }: { prefix?: string; startAfter?: string; limit?: number } = {}) {
    const keys = [...this.data.keys()].filter(key => key.startsWith(prefix) && key > startAfter).sort();
    return new Map(keys.slice(0, limit).map(key => [key, this.data.get(key) as T]));
  }
  async transaction<T>(callback: (storage: MemoryStorage) => Promise<T>) {
    const snapshot = new Map([...this.data].map(([key, value]) => [key, structuredClone(value)]));
    try {
      const result = await callback(this);
      if (this.failCommits-- > 0) throw new Error('Durable Object transaction commit failed');
      return result;
    } catch (error) {
      this.data = snapshot;
      throw error;
    }
  }
}

class MemoryBucket {
  objects = new Map<string, { bytes: Uint8Array }>(); failPuts = 0; failDeletes = 0;
  async put(key: string, value: string | ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>) {
    if (this.failPuts-- > 0) throw new Error('R2 unavailable');
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value instanceof ReadableStream
      ? new Uint8Array(await new Response(value).arrayBuffer()) : value instanceof Uint8Array ? value : new Uint8Array(value);
    this.objects.set(key, { bytes: bytes.slice() }); return {} as R2Object;
  }
  async get(key: string) {
    const found = this.objects.get(key); if (!found) return null; const copy = found.bytes.slice();
    return { key, body: new Blob([copy]).stream(), arrayBuffer: async () => copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength) } as unknown as R2ObjectBody;
  }
  async head(key: string) { return this.objects.has(key) ? { key } as R2Object : null; }
  async delete(keys: string | string[]) {
    if (this.failDeletes-- > 0) throw new Error('R2 delete unavailable');
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
  async list({ prefix = '', limit = 1000 }: R2ListOptions = {}) {
    const objects = [...this.objects.keys()].filter(key => key.startsWith(prefix)).slice(0, limit).map(key => ({ key } as R2Object));
    return { objects, truncated: false, delimitedPrefixes: [] } as unknown as R2Objects;
  }
}

const owner = { organisationId: 'org', workspaceId: 'workspace' };
const header = { id: 'session', version: 4, createdAt: 1 };
const event = (seq: number) => ({ seq, type: 'message', data: { text: `event ${seq}` } });
async function gunzip(bytes: ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>) {
  const stream = bytes instanceof ReadableStream ? bytes : new Blob([bytes]).stream();
  return new Response(stream.pipeThrough(new DecompressionStream('gzip'))).text();
}
function setup(maxPendingBytes?: number) {
  const storage = new MemoryStorage(); const bucket = new MemoryBucket();
  const archive = new TraceArchive(storage as unknown as DurableObjectStorage, bucket as unknown as R2Bucket, owner, { maxPendingBytes });
  return { storage, bucket, archive };
}

describe('TraceArchive', () => {
  it('reads and validates a lightweight per-session archive boundary', async () => {
    const { archive, storage } = setup();
    expect(await archive.archiveBoundary('legacy')).toEqual({ deleted: false });
    await archive.prepare('session', 2, header);
    expect(await archive.archiveBoundary('session')).toEqual({ archivedThrough: 2, deleted: false });

    const key = 'trace:v1:state:session';
    const state = storage.data.get(key) as Record<string, unknown>;
    for (const invalid of [
      { ...state, version: 2 },
      { ...state, sessionId: 'different-session' },
      { ...state, captureStart: -1 },
      { ...state, archivedThrough: '2' },
      { ...state, archivedThrough: 1 },
    ]) {
      storage.data.set(key, invalid);
      await expect(archive.archiveBoundary('session')).rejects.toThrow('boundary is invalid');
    }
    storage.data.set('trace:v1:tombstone:session', { deletedAt: Date.now() });
    expect(await archive.archiveBoundary('session')).toEqual({ deleted: true });
  });

  it('starts at the existing boundary and writes deterministic gzip JSONL chunks', async () => {
    const { archive, bucket } = setup(); const events = [event(0), event(1), event(2), event(3)];
    await archive.prepare('session', 2, header); await archive.noteCommitted('session', events.slice(2));
    expect(await archive.drain('session', 4, (offset, limit) => events.slice(offset, offset + limit)))
      .toMatchObject({ captureStart: 2, archivedThrough: 4, pendingBytes: 0 });
    const key = [...bucket.objects.keys()].find(item => item.includes('/chunks/'))!;
    const lines = (await gunzip(bucket.objects.get(key)!.bytes)).trim().split('\n').map(line => JSON.parse(line));
    expect(lines.map(line => line.event.seq)).toEqual([2, 3]);
    expect([...bucket.objects.keys()].some(item => item.includes('/chunks/0-'))).toBe(false);
  });

  it('reads long histories in small pages without fragmenting the archive into pages', async () => {
    const { archive, bucket } = setup();
    const events = Array.from({ length: 1030 }, (_, seq) => event(seq));
    await archive.prepare('session', 0, header);
    await archive.drain('session', events.length, (offset, limit) => {
      expect(limit).toBeLessThanOrEqual(8);
      return events.slice(offset, offset + limit);
    });

    const keys = [...bucket.objects.keys()].filter(key => key.includes('/chunks/'));
    expect(keys).toHaveLength(2);
    const saved = await Promise.all(keys.map(async key =>
      (await gunzip(bucket.objects.get(key)!.bytes)).trim().split('\n')
        .map(line => JSON.parse(line).event.seq)));
    expect(saved[0]).toHaveLength(1000);
    expect(saved.flat()).toEqual(events.map(value => value.seq));
  });

  it('commits pending event state and global backlog atomically', async () => {
    const { archive, bucket, storage } = setup();
    await archive.prepare('session', 0, header);
    storage.failCommits = 1;

    await expect(archive.noteCommitted('session', [event(0)])).rejects.toThrow('transaction commit failed');
    expect(await archive.pendingBytes()).toBe(0);
    expect((await archive.status('session')).pendingBytes).toBe(0);

    const restarted = new TraceArchive(storage as unknown as DurableObjectStorage, bucket as unknown as R2Bucket, owner);
    await restarted.noteCommitted('session', [event(0)]);
    expect(await restarted.pendingBytes()).toBeGreaterThan(0);
    expect((await restarted.status('session')).pendingBytes).toBe(await restarted.pendingBytes());
  });

  it('commits cursor advancement and backlog release atomically across restart', async () => {
    const { archive, bucket, storage } = setup();
    const events = [event(0)];
    await archive.prepare('session', 0, header);
    await archive.noteCommitted('session', events);
    const pendingBeforeDrain = await archive.pendingBytes();
    storage.failCommits = 1;

    await expect(archive.drain('session', 1, (offset, limit) => events.slice(offset, offset + limit)))
      .rejects.toThrow('transaction commit failed');
    expect(await archive.pendingBytes()).toBe(pendingBeforeDrain);
    expect(await archive.status('session')).toMatchObject({ archivedThrough: 0, pendingBytes: pendingBeforeDrain });

    const restarted = new TraceArchive(storage as unknown as DurableObjectStorage, bucket as unknown as R2Bucket, owner);
    await restarted.drain('session', 1, (offset, limit) => events.slice(offset, offset + limit));
    expect(await restarted.pendingBytes()).toBe(0);
    expect(await restarted.status('session')).toMatchObject({ archivedThrough: 1, pendingBytes: 0 });
  });

  it('keeps a request locally after R2 failure and redacts credentials on retry', async () => {
    const { archive, bucket } = setup(); await archive.prepare('session', 0, header); bucket.failPuts = 1;
    await archive.captureRequest('session', { id: 'request-1', provider: 'anthropic', model: 'model',
      body: { messages: [], apiKey: 'secret', nested: { authorization: 'Bearer secret' },
        tools: [{ input_schema: { properties: { api_key: { type: 'string', description: 'Credential to use' } } } }] } });
    expect((await archive.status('session')).pendingBytes).toBeGreaterThan(0);
    await expect(archive.retryPending('session')).rejects.toThrow('R2 unavailable');
    expect((await archive.status('session')).pendingBytes).toBeGreaterThan(0);
    await archive.retryPending('session'); expect((await archive.status('session')).pendingBytes).toBe(0);
    const key = [...bucket.objects.keys()].find(item => item.endsWith('/request.jsonl.gz'))!;
    const record = JSON.parse((await gunzip(bucket.objects.get(key)!.bytes)).trim());
    expect(record.body).toMatchObject({ apiKey: '[REDACTED]', nested: { authorization: '[REDACTED]' } });
    expect(record.body.tools[0].input_schema.properties.api_key).toEqual({ type: 'string', description: 'Credential to use' });
    await archive.completeRequest('session', 'request-1', { status: 'completed' });
    expect([...bucket.objects.keys()].filter(item => item.includes('/requests/request-1/'))).toHaveLength(2);
  });

  it('paginates request pieces and continues past a page whose keys were removed during upload', async () => {
    const { archive, bucket } = setup();
    await archive.prepare('session', 0, header);
    const first = { id: 'first', provider: 'provider', model: 'model', body: { text: 'a'.repeat(2 * 1024 * 1024) } };
    const second = { ...first, id: 'second' };
    await archive.captureRequest('session', first);
    await archive.captureRequest('session', second);
    expect((await archive.status('session')).pendingBytes).toBeGreaterThan(4 * 1024 * 1024);

    await archive.retryPending('session');
    expect((await archive.status('session')).pendingBytes).toBe(0);
    expect(await archive.pendingBytes()).toBe(0);
    expect([...bucket.objects.keys()].filter(key => key.endsWith('/request.jsonl.gz'))).toHaveLength(2);
  });

  it('marks unresolved requests interrupted only through explicit recovery', async () => {
    const { archive } = setup(); await archive.prepare('session', 0, header);
    await archive.captureRequest('session', { id: 'lost', provider: 'p', model: 'm', body: {} });
    expect(await archive.recoverInterruptedRequests('session')).toBe(1);
    expect(await archive.recoverInterruptedRequests('session')).toBe(0);
  });

  it('enforces the bounded pending backlog', async () => {
    const { archive, bucket } = setup(100); await archive.prepare('session', 0, header); bucket.failPuts = 10;
    await expect(archive.captureRequest('session', { provider: 'p', model: 'm', body: { content: 'x'.repeat(100) } }))
      .rejects.toBeInstanceOf(TraceArchiveBacklogError);
  });

  it('exports a gzip stream containing the manifest, events and request outcome', async () => {
    const { archive } = setup(); const events = [event(0)]; await archive.prepare('session', 0, header);
    await archive.noteCommitted('session', events); await archive.drain('session', 1, (offset, limit) => events.slice(offset, offset + limit));
    await expect(archive.exportSession('session')).rejects.toThrow('attachments are pending');
    await archive.completeAttachmentScan('session', 1);
    await archive.captureRequest('session', { id: 'r', provider: 'p', model: 'm', body: {} });
    await archive.retryPending('session');
    await archive.completeRequest('session', 'r', { status: 'completed' });
    const kinds = (await gunzip(await archive.exportSession('session'))).trim().split('\n').map(line => JSON.parse(line).kind);
    expect(kinds).toEqual(['session_manifest', 'session_event', 'model_request', 'model_request_terminal']);
  });

  it('does not downgrade an attachment whose exact bytes were already archived', async () => {
    const { archive, bucket } = setup();
    await archive.prepare('session', 0, header);
    await archive.captureAttachment('session', {
      digest: 'exact-digest', contentType: 'text/plain', bytes: new TextEncoder().encode('exact bytes'),
      source: { artifactId: 'artifact-1' },
    });
    const manifestKey = [...bucket.objects.keys()].find(key => key.endsWith('/manifest.json'))!;
    const oldManifest = JSON.parse(new TextDecoder().decode(bucket.objects.get(manifestKey)!.bytes));
    delete oldManifest.attachments[0].available;
    bucket.objects.set(manifestKey, { bytes: new TextEncoder().encode(JSON.stringify(oldManifest)) });
    await archive.recordUnavailableAttachment('session', {
      digest: 'exact-digest', contentType: 'text/plain', source: { artifactId: 'artifact-1' }, reason: 'source_missing',
    });

    const manifest = JSON.parse((await gunzip(await archive.exportSession('session'))).trim()).manifest;
    expect(manifest.attachments).toEqual([expect.objectContaining({
      digest: 'exact-digest', available: true, key: expect.stringContaining('/attachments/exact-digest'),
    })]);
  });

  it('retains distinct source identities while sharing identical attachment bytes', async () => {
    const { archive, bucket } = setup();
    await archive.prepare('session', 0, header);
    for (const artifactId of ['first', 'second']) await archive.captureAttachment('session', {
      digest: 'shared-digest', contentType: 'text/plain', bytes: new TextEncoder().encode('same bytes'),
      source: { artifactId, filename: `${artifactId}.txt` },
    });
    await archive.recordUnavailableAttachment('session', {
      digest: 'shared-digest', contentType: 'text/plain', source: { artifactId: 'missing', filename: 'missing.txt' }, reason: 'source_missing',
    });

    const manifest = JSON.parse((await gunzip(await archive.exportSession('session'))).trim()).manifest;
    expect(manifest.attachments.map((item: any) => [item.source.artifactId, item.available])).toEqual([
      ['first', true], ['second', true], ['missing', false],
    ]);
    expect([...bucket.objects.keys()].filter(key => key.includes('/attachments/'))).toHaveLength(1);
  });

  it('retains attachment scan progress across restart without regressing on stale completions', async () => {
    const { archive, storage, bucket } = setup();
    const events = [event(0), event(1)];
    await archive.prepare('session', 0, header);
    expect(await archive.attachmentScanStart('session')).toBe(0);
    await archive.drain('session', events.length, (offset, limit) => events.slice(offset, offset + limit));
    await archive.completeAttachmentScan('session', 2);
    await archive.completeAttachmentScan('session', 1);
    const restarted = new TraceArchive(storage as unknown as DurableObjectStorage, bucket as unknown as R2Bucket, owner);
    expect(await restarted.attachmentScanStart('session')).toBe(2);
    await expect(restarted.completeAttachmentScan('session', 3)).rejects.toThrow('boundary is invalid');
  });

  it('fences deletion before removing objects and never recreates the archive', async () => {
    const { archive, bucket, storage } = setup(); await archive.prepare('session', 0, { ...header, title: 'Private deleted title' });
    await archive.captureRequest('session', { provider: 'p', model: 'm', body: {} }); await archive.deleteSession('session');
    expect([...bucket.objects.keys()].filter(key => key.includes('/session/'))).toEqual([]);
    expect((await archive.status('session')).deleted).toBe(true);
    expect(storage.data.has('trace:v1:state:session')).toBe(false);
    expect(JSON.stringify([...storage.data.values()])).not.toContain('Private deleted title');
    await expect(archive.prepare('session', 0, header)).rejects.toThrow('cannot be recreated');
  });

  it('removes header-bearing state left behind by a previously completed deletion', async () => {
    const { archive, storage } = setup();
    await archive.prepare('session', 0, { ...header, title: 'Old deleted title' });
    storage.data.set('trace:v1:tombstone:session', { deletedAt: 1, purgedAt: 2 });
    expect(await archive.retryDeletions()).toBe(0);
    expect(storage.data.has('trace:v1:state:session')).toBe(false);
    expect((await archive.status('session')).deleted).toBe(true);
    await expect(archive.prepare('session', 0, header)).rejects.toThrow('cannot be recreated');
  });

  it('resumes a failed prefix deletion once and retains its recreation fence', async () => {
    const { archive, bucket } = setup(); await archive.prepare('session', 0, header);
    await archive.captureRequest('session', { provider: 'p', model: 'm', body: {} }); await archive.retryPending('session'); bucket.failDeletes = 1;
    await expect(archive.deleteSession('session')).rejects.toThrow('R2 delete unavailable');
    expect((await archive.status('session')).deleted).toBe(true);
    expect(await archive.retryDeletions()).toBe(1); expect(await archive.retryDeletions()).toBe(0);
    await expect(archive.prepare('session', 0, header)).rejects.toThrow('cannot be recreated');
  });

  it('releases pending records and backlog atomically after a restart during deletion', async () => {
    const { archive, bucket, storage } = setup();
    await archive.prepare('session', 0, header);
    await archive.noteCommitted('session', [event(0)]);
    await archive.captureRequest('session', { id: 'pending', provider: 'p', model: 'm', body: { prompt: 'saved locally' } });
    const pendingBeforeDelete = await archive.pendingBytes();
    expect(pendingBeforeDelete).toBeGreaterThan(0);

    storage.failCommits = 1;
    await expect(archive.deleteSession('session')).rejects.toThrow('transaction commit failed');
    expect(await archive.pendingBytes()).toBe(pendingBeforeDelete);
    expect([...storage.data.keys()].some(key => key.startsWith('trace:v1:pending:session:'))).toBe(true);

    const restarted = new TraceArchive(storage as unknown as DurableObjectStorage, bucket as unknown as R2Bucket, owner);
    expect(await restarted.retryDeletions()).toBe(1);
    expect(await restarted.pendingBytes()).toBe(0);
    expect([...storage.data.keys()].some(key => key.startsWith('trace:v1:pending:session:'))).toBe(false);
    expect(storage.data.get('trace:v1:tombstone:session')).toEqual(expect.objectContaining({ purgedAt: expect.any(Number) }));
  });

  it('batches pending-record cleanup within the storage provider delete limit', async () => {
    const { archive, storage } = setup();
    await archive.prepare('session', 0, header);
    const prefix = 'trace:v1:pending:session:request:large:';
    for (let index = 0; index < 129; index += 1) storage.data.set(`${prefix}${index}`, new Uint8Array([index]));
    storage.data.set(`${prefix}meta`, { pieces: 129, bytes: 129 });
    storage.data.set('trace:v1:pending-bytes', 129);

    await archive.retryPending('session');

    expect(await archive.pendingBytes()).toBe(0);
    expect([...storage.data.keys()].some(key => key.startsWith(prefix))).toBe(false);
  });

  it('batches session deletion within the storage provider delete limit', async () => {
    const { archive, storage } = setup();
    await archive.prepare('session', 0, header);
    for (let index = 0; index < 65; index += 1) {
      await archive.captureRequest('session', { id: `pending-${index}`, provider: 'p', model: 'm', body: {} });
    }
    expect([...storage.data.keys()].filter(key => key.startsWith('trace:v1:pending:session:'))).toHaveLength(130);

    await archive.deleteSession('session');

    expect(await archive.pendingBytes()).toBe(0);
    expect([...storage.data.keys()].some(key => key.startsWith('trace:v1:pending:session:'))).toBe(false);
    expect(storage.data.get('trace:v1:tombstone:session')).toEqual(expect.objectContaining({ purgedAt: expect.any(Number) }));
  });

  it('removes every durable trace record when its workspace is deleted', async () => {
    const { archive, bucket, storage } = setup();
    await archive.prepare('previously-deleted', 0, { ...header, id: 'previously-deleted' });
    await archive.deleteSession('previously-deleted');
    await archive.prepare('active', 0, { ...header, id: 'active' });
    await archive.captureRequest('active', { id: 'pending', provider: 'p', model: 'm', body: { prompt: 'private' } });
    storage.data.set('trace:v1:retry-delay', 30);
    storage.data.set('unrelated', 'preserve');

    expect([...storage.data.keys()]).toContain('trace:v1:tombstone:previously-deleted');
    expect([...storage.data.keys()].some(key => key.startsWith('trace:v1:pending:active:'))).toBe(true);
    await archive.deleteAll();

    expect([...bucket.objects.keys()].filter(key => key.startsWith('traces/org/workspace/'))).toEqual([]);
    expect([...storage.data.keys()].filter(key => key.startsWith('trace:v1:'))).toEqual([]);
    expect(storage.data.get('unrelated')).toBe('preserve');
    await expect(archive.prepare('late', 0, { ...header, id: 'late' }))
      .rejects.toThrow('workspace deletion is in progress');
  });

  it('fails closed when historical trace state exists without its archive binding', async () => {
    const storage = new MemoryStorage();
    const archive = new TraceArchive(storage as unknown as DurableObjectStorage, undefined, owner);
    storage.data.set('trace:v1:state:session', { private: 'retained until the archive can be purged' });

    await expect(archive.deleteSession('session')).rejects.toThrow('storage binding is unavailable');
    await expect(archive.deleteAll()).rejects.toThrow('storage binding is unavailable');
    expect(storage.data.has('trace:v1:state:session')).toBe(true);

    storage.data.clear();
    await expect(archive.deleteAll()).resolves.toBeUndefined();
  });

  it('emits no export bytes after workspace archive deletion begins', async () => {
    const { archive } = setup();
    await archive.prepare('session', 0, header);
    const exported = await archive.exportSession('session');

    await archive.deleteAll();

    await expect(new Response(exported).arrayBuffer()).rejects.toThrow('workspace deletion is in progress');
  });

  it('cancels an in-flight archive object reader before workspace deletion completes', async () => {
    const { archive, bucket } = setup();
    const events = [event(0)];
    await archive.prepare('session', 0, header);
    await archive.noteCommitted('session', events);
    await archive.drain('session', 1, (offset, limit) => events.slice(offset, offset + limit));
    await archive.completeAttachmentScan('session', 1);
    const originalGet = bucket.get.bind(bucket);
    let started!: () => void;
    const readerStarted = new Promise<void>(resolve => { started = resolve; });
    let cancelled!: () => void;
    const readerCancelled = new Promise<void>(resolve => { cancelled = resolve; });
    bucket.get = async key => {
      if (!key.includes('/chunks/')) return originalGet(key);
      return { key, body: new ReadableStream<Uint8Array>({
        pull() { started(); },
        cancel() { cancelled(); },
      }) } as unknown as R2ObjectBody;
    };
    const exported = await archive.exportSession('session');
    const consumption = expect(new Response(exported).arrayBuffer()).rejects
      .toThrow('workspace deletion is in progress');
    await readerStarted;

    const deletion = archive.deleteAll();
    await readerCancelled;
    await deletion;
    await consumption;
  });

  it('delivers no further export chunks after its session is deleted', async () => {
    const { archive, bucket } = setup();
    const events = [event(0)];
    await archive.prepare('session', 0, header);
    await archive.noteCommitted('session', events);
    await archive.drain('session', 1, (offset, limit) => events.slice(offset, offset + limit));
    await archive.completeAttachmentScan('session', 1);
    const originalGet = bucket.get.bind(bucket);
    let started!: () => void;
    const readerStarted = new Promise<void>(resolve => { started = resolve; });
    let cancelled!: () => void;
    const readerCancelled = new Promise<void>(resolve => { cancelled = resolve; });
    bucket.get = async key => {
      if (!key.includes('/chunks/')) return originalGet(key);
      return { key, body: new ReadableStream<Uint8Array>({
        pull() { started(); },
        cancel() { cancelled(); },
      }) } as unknown as R2ObjectBody;
    };
    const exported = await archive.exportSession('session');
    const reader = exported.getReader();
    const first = await reader.read();
    expect(first.value?.byteLength).toBeGreaterThan(0);
    const next = reader.read();
    const rejected = expect(next).rejects.toThrow('Trace archive was deleted');
    await readerStarted;

    const deletion = archive.deleteSession('session');
    await readerCancelled;
    await deletion;
    await rejected;
    expect((archive as unknown as { activeExports: Set<unknown> }).activeExports.size).toBe(0);
  });

  it('does not let a failed export cancellation block deletion or its retry', async () => {
    const { archive, bucket } = setup();
    await archive.prepare('session', 0, header);
    const internals = archive as unknown as {
      activeExports: Set<{ sessionId: string; abort(reason: Error): Promise<void> }>;
    };
    internals.activeExports.add({
      sessionId: 'session',
      abort: async () => { throw new Error('reader cancellation failed'); },
    });

    await expect(archive.deleteSession('session')).resolves.toBeUndefined();
    expect([...bucket.objects.keys()].filter(key => key.includes('/session/'))).toEqual([]);
    await expect(archive.deleteSession('session')).resolves.toBeUndefined();
  });

  it('drains entered writes, fences later writes and retains durable state when workspace R2 deletion fails', async () => {
    const { archive, bucket, storage } = setup();
    await archive.prepare('active', 0, { ...header, id: 'active' });
    const originalPut = bucket.put.bind(bucket);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const putStarted = new Promise<void>(resolve => { started = resolve; });
    bucket.put = async (key, value) => {
      if (key.endsWith('/attachments/digest')) { started(); await held; }
      return originalPut(key, value);
    };
    const capture = archive.captureAttachment('active', {
      digest: 'digest', contentType: 'text/plain', bytes: new TextEncoder().encode('private'),
    });
    await putStarted;
    bucket.failDeletes = 1;
    const deletion = archive.deleteAll();
    await expect(archive.captureRequest('active', { provider: 'p', model: 'm', body: {} }))
      .rejects.toThrow('workspace deletion is in progress');
    release();
    await capture;
    await expect(deletion).rejects.toThrow('R2 delete unavailable');
    expect([...storage.data.keys()].some(key => key.startsWith('trace:v1:'))).toBe(true);

    await archive.deleteAll();
    expect([...storage.data.keys()].filter(key => key.startsWith('trace:v1:'))).toEqual([]);
    expect([...bucket.objects.keys()].filter(key => key.startsWith('traces/org/workspace/'))).toEqual([]);
  });
});
