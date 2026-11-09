import type { Context } from '@deepseek-ai/cordis';
import { SessionLogOffset, type SessionEvent, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session';
import { SessionPersistence, SessionPersistenceRevision, materializeCreateHeader, materializeAppendBatch, validateStoredEvents,
  assertVersion, SessionAlreadyOwnedError, SessionPersistenceNotFoundError, SessionReadOnlyError, SessionHandleClosedError,
  type SessionHandle, type SessionAccess, type SessionPersistenceCreateOptions, type SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence';
import { rpc } from './client.js';

interface Stored { header: SessionHeader; inheritedEventCount: number; eventCount: number; revision: string; }
const snapshot = (s: Stored): SessionPersistenceSnapshot => ({ ...s, revision: SessionPersistenceRevision(s.revision) });
export class RemotePersistence extends SessionPersistence {
  private writers = new Map<string, RemoteHandle>();
  constructor(ctx: Context) {
    super(ctx);
    ctx.on('session/event', (session, event) => {
      const writer = this.writers.get(session.id);
      if (writer) { writer.enqueue(event); void writer.flush().catch(() => ctx.logger.warn('Office session write pending; the next checkpoint will retry.')); }
    });
    ctx.on('session/flush', session => this.writers.get(session.id)?.flush());
    ctx.on('session/disposed', session => { this.writers.get(session.id)?.close().catch(() => ctx.logger.error('Office session close failed.')); });
    ctx.effect(() => async () => { await this.flush(); });
  }
  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted();
    const clean = materializeCreateHeader(header); assertVersion(clean);
    const inherited = options?.inheritedEventCount ?? 0;
    if (Boolean(header.isSeeded) !== (inherited > 0)) throw new Error('Invalid inherited session prefix');
    const stored = await rpc<Stored>('/sessions', { header: clean, inheritedEventCount: inherited }, options?.signal);
    return this.handle(stored, 'write');
  }
  async open(id: SessionId, access: SessionAccess, options?: { signal?: AbortSignal }): Promise<SessionHandle> {
    if (access === 'write' && this.writers.has(id)) throw new SessionAlreadyOwnedError(id);
    const stored = await rpc<Stored | null>(`/sessions/${encodeURIComponent(id)}`, undefined, options?.signal);
    if (!stored) throw new SessionPersistenceNotFoundError(id);
    assertVersion(stored.header);
    return this.handle(stored, access);
  }
  private handle(stored: Stored, access: SessionAccess) {
    if (access === 'write' && this.writers.has(stored.header.id)) throw new SessionAlreadyOwnedError(stored.header.id);
    const handle = new RemoteHandle(stored, access, () => { if (this.writers.get(stored.header.id) === handle) this.writers.delete(stored.header.id); });
    if (access === 'write') this.writers.set(handle.id, handle);
    return handle;
  }
  async flush(options?: { signal?: AbortSignal }) { const results = await Promise.allSettled([...this.writers.values()].map(h => h.flush(options))); const failures = results.filter(r => r.status === 'rejected'); if (failures.length) throw new AggregateError(failures.map(r => r.reason), 'Office durability checkpoint failed'); }
  async stat(id: SessionId, options?: { signal?: AbortSignal }) { const s = await rpc<Stored | null>(`/sessions/${encodeURIComponent(id)}`, undefined, options?.signal); return s ? snapshot(s) : undefined; }
  async list(options?: { signal?: AbortSignal }) { return (await rpc<Stored[]>('/sessions', undefined, options?.signal)).map(snapshot); }
}

export class RemoteHandle implements SessionHandle {
  readonly id: SessionId; readonly header: SessionHeader; readonly inheritedEventCount: SessionLogOffset;
  private pending: SessionEvent[] = []; private chain: Promise<void> = Promise.resolve(); private closed = false; private closing?: Promise<void>;
  constructor(stored: Stored, readonly access: SessionAccess, private release: () => void) {
    this.id = stored.header.id; this.header = stored.header; this.inheritedEventCount = SessionLogOffset(stored.inheritedEventCount);
  }
  private check(write = false) { if (this.closed) throw new SessionHandleClosedError(this.id, 'use'); if (write && this.access !== 'write') throw new SessionReadOnlyError(this.id, 'write'); }
  enqueue(event: SessionEvent) { this.check(true); this.pending.push(...materializeAppendBatch([event])); }
  async append(events: readonly SessionEvent[], options?: { signal?: AbortSignal }) { this.check(true); options?.signal?.throwIfAborted(); this.pending.push(...materializeAppendBatch(events)); await this.flush(); }
  async flush(options?: { signal?: AbortSignal }): Promise<void> {
    this.check(true); options?.signal?.throwIfAborted();
    const work = this.chain.catch(() => {}).then(async () => {
      while (this.pending.length) {
        // A stable prefix is retained until the server acknowledges it. Identical retries are idempotent.
        const batch: SessionEvent[] = []; let bytes = 0;
        for (const event of this.pending) { const size = Buffer.byteLength(JSON.stringify(event)); if (batch.length && (bytes + size > 2 * 1024 * 1024 || batch.length === 1000)) break; batch.push(event); bytes += size; }
        await rpc(`/sessions/${encodeURIComponent(this.id)}/append`, batch, options?.signal);
        this.pending.splice(0, batch.length);
      }
    });
    this.chain = work; return work;
  }
  async read(offset = 0, length = Number.MAX_SAFE_INTEGER, options?: { signal?: AbortSignal }) {
    this.check(); if (this.access === 'write') await this.flush();
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) throw new Error('Invalid event slice');
    const events: SessionEvent[] = [];
    while (events.length < length) {
      const limit = Math.min(length - events.length, 1000);
      const page = await rpc<SessionEvent[]>(`/sessions/${encodeURIComponent(this.id)}/events?offset=${offset + events.length}&limit=${limit}`, undefined, options?.signal);
      events.push(...page); if (page.length < limit) break;
    }
    return { eventState: 'shared-frozen' as const, events: validateStoredEvents(this.header, events) };
  }
  close() {
    if (this.closing) return this.closing;
    this.closing = (async () => { if (this.closed) return; if (this.access === 'write') await this.flush(); this.closed = true; this.release(); })().catch((error: unknown) => { this.closing = undefined; throw error; });
    return this.closing;
  }
  [Symbol.asyncDispose]() { return this.close(); }
}
