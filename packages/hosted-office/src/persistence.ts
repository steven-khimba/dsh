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
  private atomicPresentations = new Set<string>();
  constructor(ctx: Context) {
    super(ctx);
    ctx.on('session/event', (session, event) => {
      const writer = this.writers.get(session.id);
      if (writer) {
        writer.enqueue(event);
        // rc.2 publishes a batch only after committing every member. Wait for
        // the final publication so the remote append preserves that batch and
        // does not allocate one redundant flush chain per event.
        const batchComplete = session.currentBatchPublication === undefined || event.seq === session.seq - 1;
        if (batchComplete && !this.atomicPresentations.has(session.id)) {
          void writer.flush().catch(() => ctx.logger.warn('Office session write pending; the next checkpoint will retry.'));
        }
      }
    });
    ctx.on('session/flush', session => this.atomicPresentations.has(session.id) ? undefined : this.writers.get(session.id)?.flush());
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
  async flush(options?: { signal?: AbortSignal }) {
    const writers = [...this.writers].filter(([id]) => !this.atomicPresentations.has(id)).map(([, handle]) => handle);
    const results = await Promise.allSettled(writers.map(handle => handle.flush(options)));
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason as unknown), 'Office durability checkpoint failed');
  }
  async stat(id: SessionId, options?: { signal?: AbortSignal }) { const s = await rpc<Stored | null>(`/sessions/${encodeURIComponent(id)}`, undefined, options?.signal); return s ? snapshot(s) : undefined; }
  async list(options?: { signal?: AbortSignal }) { return (await rpc<Stored[]>('/sessions', undefined, options?.signal)).map(snapshot); }
  prepareAtomicPresentation(sessionId: string) {
    const writer = this.writers.get(sessionId);
    if (!writer) throw new Error('Exact presentation requires the active writable conversation');
    if (this.atomicPresentations.has(sessionId)) throw new Error('Another exact presentation is already being committed');
    this.atomicPresentations.add(sessionId);
    const pendingBefore = writer.pendingCount;
    let used = false;
    const terminate = () => {
      this.ctx.logger.error('Exact presentation could not be committed; restarting the private runtime before accepting more events.');
      if (process.env.NODE_ENV !== 'test') setTimeout(() => process.kill(process.pid, 'SIGTERM'), 0).unref();
    };
    const commit = async (event: SessionEvent, artifacts: readonly unknown[], signal?: AbortSignal) => {
      if (used) throw new Error('Exact presentation commit may only run once');
      used = true;
      try {
        await writer.commitAtomicPresentation(event, artifacts, signal);
      } catch (error) {
        writer.failAtomicPresentation(event);
        terminate();
        throw error;
      } finally {
        this.atomicPresentations.delete(sessionId);
        if (!writer.failed) {
          void writer.flush().catch(() => this.ctx.logger.warn('Office session write pending; the next checkpoint will retry.'));
        }
      }
    };
    return { commit, abandon: () => {
      if (used) return;
      used = true;
      this.atomicPresentations.delete(sessionId);
      if (writer.pendingCount === pendingBefore) {
        void writer.flush().catch(() => this.ctx.logger.warn('Office session write pending; the next checkpoint will retry.'));
      } else {
        writer.failAtomicPreparation();
        terminate();
      }
    } };
  }
}

export class RemoteHandle implements SessionHandle {
  readonly id: SessionId; readonly header: SessionHeader; readonly inheritedEventCount: SessionLogOffset;
  private pending: SessionEvent[] = []; private chain: Promise<void> = Promise.resolve(); private closed = false; private fatal = false; private closing?: Promise<void>;
  constructor(stored: Stored, readonly access: SessionAccess, private release: () => void) {
    this.id = stored.header.id; this.header = stored.header; this.inheritedEventCount = SessionLogOffset(stored.inheritedEventCount);
  }
  get failed() { return this.fatal; }
  get pendingCount() { return this.pending.length; }
  private check(write = false) { if (this.closed || this.fatal) throw new SessionHandleClosedError(this.id, 'use'); if (write && this.access !== 'write') throw new SessionReadOnlyError(this.id, 'write'); }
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
  async commitAtomicPresentation(event: SessionEvent, artifacts: readonly unknown[], signal?: AbortSignal): Promise<void> {
    this.check(true); signal?.throwIfAborted();
    const exact = materializeAppendBatch([event])[0]!;
    const work = this.chain.catch(() => {}).then(async () => {
      const pending = this.pending[0];
      if (!pending || JSON.stringify(pending) !== JSON.stringify(exact)) {
        throw new Error('Exact presentation is not the next pending conversation event');
      }
      let failure: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await rpc('/result-refs/present', { sessionId: this.id, event: exact, artifacts }, signal);
          this.pending.shift();
          return;
        } catch (error) {
          failure = error;
          signal?.throwIfAborted();
        }
      }
      throw failure;
    });
    this.chain = work;
    await work;
  }
  failAtomicPresentation(event: SessionEvent) {
    const exact = materializeAppendBatch([event])[0]!;
    if (this.pending[0] && JSON.stringify(this.pending[0]) === JSON.stringify(exact)) this.pending.shift();
    this.pending.length = 0;
    this.fatal = true;
  }
  failAtomicPreparation() {
    this.pending.length = 0;
    this.fatal = true;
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
