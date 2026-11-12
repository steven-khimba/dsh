import { describe, expect, it } from 'vitest';
import { TraceArchive, TraceArchiveBacklogError } from '../apps/gateway/src/trace-archive.js';

class MemoryStorage {
  data = new Map<string, unknown>();
  async get<T>(key: string) { return this.data.get(key) as T | undefined; }
  async put(key: string, value: unknown) { this.data.set(key, value); }
  async delete(key: string | string[]) { for (const item of Array.isArray(key) ? key : [key]) this.data.delete(item); }
  async list<T>({ prefix = '', limit }: { prefix?: string; limit?: number } = {}) {
    return new Map([...this.data].filter(([key]) => key.startsWith(prefix)).slice(0, limit).map(([key, value]) => [key, value as T]));
  }
  async transaction<T>(callback: (storage: MemoryStorage) => Promise<T>) { return callback(this); }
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
    await archive.captureRequest('session', { id: 'r', provider: 'p', model: 'm', body: {} });
    await archive.retryPending('session');
    await archive.completeRequest('session', 'r', { status: 'completed' });
    const kinds = (await gunzip(await archive.exportSession('session'))).trim().split('\n').map(line => JSON.parse(line).kind);
    expect(kinds).toEqual(['session_manifest', 'session_event', 'model_request', 'model_request_terminal']);
  });

  it('fences deletion before removing objects and never recreates the archive', async () => {
    const { archive, bucket } = setup(); await archive.prepare('session', 0, header);
    await archive.captureRequest('session', { provider: 'p', model: 'm', body: {} }); await archive.deleteSession('session');
    expect([...bucket.objects.keys()].filter(key => key.includes('/session/'))).toEqual([]);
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
});
