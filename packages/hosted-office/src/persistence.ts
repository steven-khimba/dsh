import { AsyncLocalStorage } from 'node:async_hooks';
import type { Context } from '@deepseek-ai/cordis';
import { SessionLogOffset, type SessionEvent, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session';
import { SessionPersistence, SessionPersistenceRevision, materializeCreateHeader, materializeAppendBatch, validateStoredEvents,
  assertVersion, SessionAlreadyOwnedError, SessionPersistenceNotFoundError, SessionReadOnlyError, SessionHandleClosedError,
  type SessionHandle, type SessionAccess, type SessionPersistenceCreateOptions, type SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence';
import { rpc } from './client.js';

interface Stored { header: SessionHeader; inheritedEventCount: number; eventCount: number; revision: string; }
interface StoredSummary { header: SessionHeader; inheritedEventCount: number; eventCount: number; revision: string; title: string; }
interface ManagedWriteHandle extends SessionHandle {
  readonly pendingCount: number;
  readonly failed: boolean;
  enqueue(event: SessionEvent): void;
}
const reservedVolatileIdentity = /^voice-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export const isReservedVolatileIdentity = (id: string): boolean => reservedVolatileIdentity.test(id);
const MAX_VOICE_SOURCE_EVENTS = 256;
const MAX_VOLATILE_SESSION_BYTES = 8 * 1024 * 1024;
const MAX_REMOTE_BATCH_EVENTS = 1000;
const MAX_REMOTE_BATCH_BYTES = 2 * 1024 * 1024;
const snapshot = (s: Stored): SessionPersistenceSnapshot => ({ ...s, revision: SessionPersistenceRevision(s.revision) });
const nativeCreateAdmission = new AsyncLocalStorage<{ conversationId: SessionId; admissionId: string }>();

export function withNativeCreateAdmission<T>(conversationId: SessionId, admissionId: string, create: () => Promise<T>): Promise<T> {
  return nativeCreateAdmission.run({ conversationId, admissionId }, create);
}

export class RemotePersistence extends SessionPersistence {
  private writers = new Map<string, ManagedWriteHandle>();
  private atomicPresentations = new Set<string>();
  private volatileReservations = new Set<string>();
  private volatileSessions = new Set<string>();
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
    const reserved = this.volatileReservations.delete(clean.id);
    // The voice namespace is server-reserved. A browser-supplied identity that
    // merely looks like one must fail before the normal remote persistence path
    // can create a durable or publicly discoverable conversation.
    if (isReservedVolatileIdentity(clean.id) && !reserved) {
      throw new Error('Temporary voice session identity was not reserved by the runtime');
    }
    if (clean.parentSession !== undefined && isReservedVolatileIdentity(clean.parentSession)) {
      throw new Error('Temporary voice sessions cannot create descendants');
    }
    if (reserved) {
      this.volatileSessions.add(clean.id);
      const handle = new VolatileHandle(clean, SessionLogOffset(inherited), () => {
        if (this.writers.get(clean.id) === handle) this.writers.delete(clean.id);
        this.volatileSessions.delete(clean.id);
      });
      this.writers.set(handle.id, handle);
      return handle;
    }
    const admission = nativeCreateAdmission.getStore();
    if (admission && admission.conversationId !== clean.id) {
      throw new Error('Native conversation creation attempted a different session identity');
    }
    // The nonce travels on the owner command, never on the saved session header.
    const stored = await rpc<Stored>('/sessions', {
      header: clean, inheritedEventCount: inherited,
      ...(admission ? { nativeCreateAdmissionId: admission.admissionId } : {}),
    }, options?.signal);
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
  canFlushSession(id: SessionId): boolean {
    const writer = this.writers.get(id);
    return writer instanceof RemoteHandle && !writer.failed && !this.atomicPresentations.has(id);
  }
  /** Pin the writer before a synchronous native steer publishes its removal and insertion. */
  prepareNativeSteer(id: SessionId, start: number, itemId: string): (end: number) => boolean {
    const writer = this.writers.get(id);
    if (!(writer instanceof RemoteHandle) || !this.canFlushSession(id) || writer.eventCount + writer.pendingCount !== start) {
      throw new Error('Conversation writer is unavailable');
    }
    return end => {
      if (this.writers.get(id) !== writer) throw new Error('Conversation writer changed');
      if (end === start) return false;
      try { writer.groupNativeSteer(start, end, itemId); }
      catch (error) {
        // An incomplete live move cannot be rolled back in place or safely flushed.
        writer.failAtomicPreparation();
        this.ctx.logger.error('Native steer could not be grouped; restarting the private runtime before accepting more events.');
        if (process.env.NODE_ENV !== 'test') setTimeout(() => process.kill(process.pid, 'SIGTERM'), 0).unref();
        throw error;
      }
      return true;
    };
  }
  async flushSession(id: SessionId, signal?: AbortSignal): Promise<number> {
    const writer = this.writers.get(id);
    if (!(writer instanceof RemoteHandle) || !this.canFlushSession(id)) throw new Error('Conversation writer is unavailable');
    await writer.flush({ signal });
    return writer.eventCount;
  }
  async readDurableEvent(id: SessionId, sequence: number, signal: AbortSignal): Promise<SessionEvent | undefined> {
    const events = await rpc<SessionEvent[]>(`/sessions/${encodeURIComponent(id)}/events?offset=${sequence}&limit=1`, undefined, signal);
    return events[0];
  }
  async durableSummary(id: SessionId, signal: AbortSignal): Promise<StoredSummary | null> {
    return rpc(`/sessions/${encodeURIComponent(id)}/summary`, undefined, signal);
  }
  async stat(id: SessionId, options?: { signal?: AbortSignal }) { const s = await rpc<Stored | null>(`/sessions/${encodeURIComponent(id)}`, undefined, options?.signal); return s ? snapshot(s) : undefined; }
  async list(options?: { signal?: AbortSignal }) { return (await rpc<Stored[]>('/sessions', undefined, options?.signal)).map(snapshot); }
  /** Reserve one exact server-minted identity for memory-only agent creation. */
  reserveVolatileSession(id: SessionId): () => void {
    if (!isReservedVolatileIdentity(id)) throw new Error('Temporary voice session identity is invalid');
    if (this.volatileReservations.has(id) || this.volatileSessions.has(id) || this.writers.has(id)) {
      throw new Error('Temporary voice session identity is already in use');
    }
    this.volatileReservations.add(id);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.volatileReservations.delete(id);
    };
  }
  /** Process-local classification used by hosted lifecycle hooks. */
  isVolatileSession(id: string): boolean {
    return this.volatileSessions.has(id) || this.volatileReservations.has(id);
  }
  /** Whether the bounded in-memory log refused further events. */
  isVolatileSessionFailed(id: string): boolean {
    const writer = this.writers.get(id);
    return writer instanceof VolatileHandle && writer.failed;
  }
  /** Read a volatile log suffix for its owning runtime controller without exposing it to session queries. */
  async readVolatileEvents(id: string, offset = 0): Promise<readonly SessionEvent[]> {
    const writer = this.writers.get(id);
    if (!(writer instanceof VolatileHandle)) throw new Error('Temporary voice session is unavailable');
    return (await writer.read(offset)).events;
  }
  /** Read the current volatile log offset without copying or validating its retained events. */
  async volatileEventCount(id: string): Promise<number> {
    const writer = this.writers.get(id);
    if (!(writer instanceof VolatileHandle)) throw new Error('Temporary voice session is unavailable');
    return writer.eventCount;
  }
  /** Read the freshest saved source conversation before building temporary voice context. */
  async readSavedEvents(id: SessionId, signal?: AbortSignal): Promise<readonly SessionEvent[]> {
    const active = this.writers.get(id);
    if (active instanceof RemoteHandle) {
      await active.flush({ signal });
      const offset = Math.max(0, active.eventCount - MAX_VOICE_SOURCE_EVENTS);
      return (await active.read(offset, MAX_VOICE_SOURCE_EVENTS, { signal })).events;
    }
    if (active instanceof VolatileHandle) throw new Error('A temporary voice session cannot be used as saved context');
    const reader = await this.open(id, 'read', { signal });
    if (!(reader instanceof RemoteHandle)) {
      await reader.close();
      throw new Error('Saved conversation reader is unavailable');
    }
    const offset = Math.max(0, reader.eventCount - MAX_VOICE_SOURCE_EVENTS);
    try { return (await reader.read(offset, MAX_VOICE_SOURCE_EVENTS, { signal })).events; }
    finally { await reader.close(); }
  }
  prepareAtomicPresentation(sessionId: string) {
    const writer = this.writers.get(sessionId);
    if (!(writer instanceof RemoteHandle)) throw new Error('Exact presentation requires a saved writable conversation');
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

/** A bounded process-memory log. Closing it destroys the only retained copy. */
export class VolatileHandle implements ManagedWriteHandle {
  readonly access = 'write' as const;
  private events: SessionEvent[] = [];
  private bytes = 0;
  private overflowed = false;
  private closed = false;
  private closing?: Promise<void>;
  constructor(
    readonly header: SessionHeader,
    readonly inheritedEventCount: SessionLogOffset,
    private readonly release: () => void,
  ) {}
  get id() { return this.header.id; }
  get eventCount() { this.check(); return this.events.length; }
  get pendingCount() { return 0; }
  get failed() { return this.closed || this.overflowed; }
  private check(): void {
    if (this.closed) throw new SessionHandleClosedError(this.id, 'use');
    if (this.overflowed) throw new VolatileSessionLimitError();
  }
  private accept(batch: readonly SessionEvent[]): void {
    const bytes = batch.reduce((total, event) => total + Buffer.byteLength(JSON.stringify(event)), 0);
    if (this.bytes + bytes > MAX_VOLATILE_SESSION_BYTES) {
      this.overflowed = true;
      throw new VolatileSessionLimitError();
    }
    this.events.push(...batch);
    this.bytes += bytes;
  }
  enqueue(event: SessionEvent): void {
    this.check();
    const batch = materializeAppendBatch([event]);
    if (batch[0]?.seq !== this.events.length) throw new Error('Temporary voice event sequence is not contiguous');
    this.accept(batch);
  }
  async append(events: readonly SessionEvent[], options?: { signal?: AbortSignal }): Promise<void> {
    this.check(); options?.signal?.throwIfAborted();
    const batch = materializeAppendBatch(events);
    if (batch.length && batch[0]!.seq !== this.events.length) throw new Error('Temporary voice event sequence is not contiguous');
    this.accept(batch);
  }
  async flush(options?: { signal?: AbortSignal }): Promise<void> {
    if (this.closed) throw new SessionHandleClosedError(this.id, 'use');
    options?.signal?.throwIfAborted();
  }
  async read(offset = 0, length = Number.MAX_SAFE_INTEGER, options?: { signal?: AbortSignal }) {
    this.check(); options?.signal?.throwIfAborted();
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
      throw new Error('Invalid event slice');
    }
    return { eventState: 'detached' as const, events: materializeAppendBatch(this.events.slice(offset, offset + length)) };
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = Promise.resolve().then(() => {
      if (this.closed) return;
      this.closed = true;
      this.events.length = 0;
      this.bytes = 0;
      this.release();
    });
    return this.closing;
  }
  [Symbol.asyncDispose]() { return this.close(); }
}

export class VolatileSessionLimitError extends Error {
  constructor() { super('Temporary voice memory limit reached'); }
}

export class RemoteHandle implements SessionHandle {
  readonly id: SessionId; readonly header: SessionHeader; readonly inheritedEventCount: SessionLogOffset;
  eventCount: number;
  private pending: SessionEvent[] = []; private chain: Promise<void> = Promise.resolve(); private closed = false; private fatal = false; private closing?: Promise<void>;
  private readonly nativeSteers = new Map<number, number>();
  constructor(stored: Stored, readonly access: SessionAccess, private release: () => void) {
    this.id = stored.header.id; this.header = stored.header; this.inheritedEventCount = SessionLogOffset(stored.inheritedEventCount);
    this.eventCount = stored.eventCount;
  }
  get failed() { return this.fatal; }
  get pendingCount() { return this.pending.length; }
  private check(write = false) { if (this.closed || this.fatal) throw new SessionHandleClosedError(this.id, 'use'); if (write && this.access !== 'write') throw new SessionReadOnlyError(this.id, 'write'); }
  enqueue(event: SessionEvent) { this.check(true); this.pending.push(...materializeAppendBatch([event])); }
  async append(events: readonly SessionEvent[], options?: { signal?: AbortSignal }) { this.check(true); options?.signal?.throwIfAborted(); this.pending.push(...materializeAppendBatch(events)); await this.flush(); }
  groupNativeSteer(start: number, end: number, itemId: string): void {
    this.check(true);
    const offset = start - this.eventCount;
    const length = end - start;
    if (offset < 0 || length < 2 || length > MAX_REMOTE_BATCH_EVENTS || offset + length !== this.pending.length
      || this.nativeSteers.has(start)) throw new Error('Native steer is not a complete pending suffix');
    const removal = this.pending[offset];
    if (removal?.type !== 'agent/inbox/spliced' || removal.data.target !== 'next-turn'
      || removal.data.removedCount !== 1 || removal.data.inserted.length !== 0) throw new Error('Native steer removal is missing');
    let bytes = 2;
    let inserted = false;
    for (let index = 0; index < length; index += 1) {
      const event = this.pending[offset + index];
      if (event?.seq !== start + index) throw new Error('Native steer events are not contiguous');
      if (event.type === 'agent/inbox/spliced' && event.data.inserted.some(message => message.id === itemId)) inserted = true;
      bytes += Buffer.byteLength(JSON.stringify(event)) + (index > 0 ? 1 : 0);
      if (bytes > MAX_REMOTE_BATCH_BYTES) throw new Error('Native steer exceeds the append size limit');
    }
    if (!inserted) throw new Error('Native steer insertion is missing');
    this.nativeSteers.set(start, length);
  }
  async flush(options?: { signal?: AbortSignal }): Promise<void> {
    this.check(true); options?.signal?.throwIfAborted();
    const work = this.chain.catch(() => {}).then(async () => {
      while (this.pending.length) {
        // A stable prefix is retained until the server acknowledges it. Identical retries are idempotent.
        const start = this.pending[0]!.seq;
        const grouped = this.nativeSteers.get(start);
        const batch = grouped === undefined ? this.ordinaryBatch() : this.pending.slice(0, grouped);
        await rpc(`/sessions/${encodeURIComponent(this.id)}/append`, batch, options?.signal);
        this.pending.splice(0, batch.length);
        this.eventCount += batch.length;
        if (grouped !== undefined) this.nativeSteers.delete(start);
      }
    });
    this.chain = work; return work;
  }
  private ordinaryBatch(): SessionEvent[] {
    const batch: SessionEvent[] = [];
    let bytes = 0;
    for (const event of this.pending) {
      const size = Buffer.byteLength(JSON.stringify(event));
      if (batch.length && (this.nativeSteers.has(event.seq) || bytes + size > MAX_REMOTE_BATCH_BYTES || batch.length === MAX_REMOTE_BATCH_EVENTS)) break;
      batch.push(event);
      bytes += size;
    }
    return batch;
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
          this.eventCount += 1;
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
    this.nativeSteers.clear();
    this.fatal = true;
  }
  failAtomicPreparation() {
    this.pending.length = 0;
    this.nativeSteers.clear();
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
