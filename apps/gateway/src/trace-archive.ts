const VERSION = 1 as const;
const DEFAULT_MAX_PENDING_BYTES = 64 * 1024 * 1024;
const PIECE_BYTES = 60 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const CHUNK_MAX_EVENTS = 1000;
const EVENT_READ_PAGE = 8;
const OUTBOX_READ_PAGE = 32;
const STORAGE_DELETE_BATCH = 128;

export interface TraceArchiveOwner { organisationId: string; workspaceId: string; }
export interface TraceRequestInput {
  id?: string; turn?: number; step?: number; attempt?: number;
  provider: string; model: string; body: unknown; effective?: unknown; createdAt?: number;
}
export interface TraceRequestCompletion {
  status: 'completed' | 'cancelled' | 'failed' | 'interrupted'; finishedAt?: number; detail?: unknown;
}
export interface TraceAttachmentInput {
  digest: string; contentType: string; bytes: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array; source?: unknown;
}
export interface TraceUnavailableAttachmentInput {
  digest: string; contentType: string; source?: unknown; reason: 'source_missing';
}
export interface TraceArchiveStatus {
  enabled: boolean; sessionId: string; captureStart?: number; archivedThrough?: number; attachmentsThrough?: number;
  eventCount?: number; pendingBytes: number; deleted: boolean; lastError?: string;
}
export interface TraceArchiveBoundary { archivedThrough?: number; deleted: boolean; }

interface State {
  version: typeof VERSION; sessionId: string; header: unknown; captureStart: number; archivedThrough: number;
  pendingEventBytes: number; createdAt: number; deleted?: boolean; lastError?: string;
  attachmentsThrough?: number;
}
interface ChunkRef { firstSeq: number; lastSeq: number; bytes: number; digest: string; key: string; }
interface RequestRef { id: string; requestKey: string; terminalKey?: string; createdAt: number; }
interface AttachmentRef {
  digest: string; key?: string; contentType: string; source?: unknown;
  available: boolean; unavailableReason?: TraceUnavailableAttachmentInput['reason'];
}
interface Manifest {
  version: typeof VERSION; owner: TraceArchiveOwner; sessionId: string; header: unknown; captureStart: number;
  archivedThrough: number; createdAt: number; updatedAt: number; chunks: ChunkRef[]; requests: RequestRef[];
  attachments: AttachmentRef[];
}
interface ActiveExport { sessionId: string; abort(reason: Error): Promise<void>; }

export class TraceArchiveBacklogError extends Error {
  constructor(readonly pendingBytes: number, readonly limitBytes: number) {
    super('Trace archive backlog is full; wait for saved traces to upload before starting another model request.');
    this.name = 'TraceArchiveBacklogError';
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytesOf = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
const component = (value: string) => encodeURIComponent(value);
const stateKey = (sessionId: string) => `trace:v1:state:${component(sessionId)}`;
const tombstoneKey = (sessionId: string) => `trace:v1:tombstone:${component(sessionId)}`;
const pendingPrefix = (sessionId: string) => `trace:v1:pending:${component(sessionId)}:`;
const backlogKey = 'trace:v1:pending-bytes';

async function digest(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('');
}
async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function readText(object: R2ObjectBody): Promise<string> { return decoder.decode(await object.arrayBuffer()); }
function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== 'object') return value;
  const clean: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (/^(authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret)$/iu.test(key) && typeof item === 'string') {
      clean[key] = '[REDACTED]';
      continue;
    }
    if (key === 'arguments' && typeof item === 'string' && /^\s*(?:\{|\[)/u.test(item)) {
      try { clean[key] = JSON.stringify(redact(JSON.parse(item))); continue; } catch { /* Preserve non-JSON tool arguments. */ }
    }
    clean[key] = redact(item);
  }
  return clean;
}
function errorText(error: unknown) { return error instanceof Error ? error.message.slice(0, 500) : 'Trace archive upload failed'; }
export function traceAttachmentIdentity(input: { digest: string; source?: unknown }): string {
  const source = input.source && typeof input.source === 'object' ? input.source as Record<string, unknown> : undefined;
  return JSON.stringify([input.digest, source?.artifactId ?? null, source?.filename ?? null]);
}
async function deleteStorageKeys(transaction: DurableObjectTransaction, keys: readonly string[]): Promise<void> {
  for (let offset = 0; offset < keys.length; offset += STORAGE_DELETE_BATCH) {
    await transaction.delete(keys.slice(offset, offset + STORAGE_DELETE_BATCH));
  }
}

export class TraceArchive {
  private chains = new Map<string, Promise<unknown>>();
  private activeExports = new Set<ActiveExport>();
  private deletingAll = false;
  private deleteAllOperation?: Promise<void>;
  private readonly maxPendingBytes: number;
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly bucket: R2Bucket | undefined,
    private readonly owner: TraceArchiveOwner,
    options: { maxPendingBytes?: number } = {},
  ) { this.maxPendingBytes = options.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES; }

  private prefix(sessionId: string) { return `traces/${component(this.owner.organisationId)}/${component(this.owner.workspaceId)}/${component(sessionId)}/`; }
  private workspacePrefix() { return `traces/${component(this.owner.organisationId)}/${component(this.owner.workspaceId)}/`; }
  private serial<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    if (this.deletingAll) return Promise.reject(new Error('Trace archive workspace deletion is in progress'));
    const previous = this.chains.get(sessionId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    this.chains.set(sessionId, next);
    void next.finally(() => { if (this.chains.get(sessionId) === next) this.chains.delete(sessionId); }).catch(() => undefined);
    return next;
  }
  private async state(sessionId: string) { return this.storage.get<State>(stateKey(sessionId)); }
  private async putState(state: State) { await this.storage.put(stateKey(state.sessionId), state); }
  private async isDeleted(sessionId: string) { return Boolean(await this.storage.get(tombstoneKey(sessionId))); }

  async prepare(sessionId: string, eventCount: number, header: unknown): Promise<void> {
    if (!this.bucket) return;
    await this.serial(sessionId, async () => {
      if (await this.isDeleted(sessionId)) throw new Error('Deleted trace sessions cannot be recreated');
      if (await this.state(sessionId)) return;
      await this.putState({ version: VERSION, sessionId, header: redact(header), captureStart: eventCount, archivedThrough: eventCount,
        pendingEventBytes: 0, createdAt: Date.now() });
    });
  }

  async archiveBoundary(sessionId: string): Promise<TraceArchiveBoundary> {
    if (!this.bucket) return { deleted: false };
    if (await this.isDeleted(sessionId)) return { deleted: true };
    const raw = await this.storage.get<unknown>(stateKey(sessionId));
    if (raw === undefined) return { deleted: false };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Trace archive boundary is invalid');
    const state = raw as Partial<State>;
    if (state.deleted === true) return { deleted: true };
    if (state.deleted !== undefined && state.deleted !== false) throw new Error('Trace archive boundary is invalid');
    if (state.version !== VERSION || state.sessionId !== sessionId
      || !Number.isSafeInteger(state.captureStart) || Number(state.captureStart) < 0
      || !Number.isSafeInteger(state.archivedThrough) || Number(state.archivedThrough) < Number(state.captureStart)) {
      throw new Error('Trace archive boundary is invalid');
    }
    return { archivedThrough: state.archivedThrough, deleted: false };
  }

  async attachmentScanStart(sessionId: string): Promise<number> {
    const state = await this.state(sessionId);
    if (!state || state.deleted || await this.isDeleted(sessionId)) throw new Error('Trace session is unavailable');
    const through = state.attachmentsThrough ?? state.captureStart;
    if (!Number.isSafeInteger(through) || through < state.captureStart || through > state.archivedThrough) {
      throw new Error('Trace attachment boundary is invalid');
    }
    return through;
  }

  async completeAttachmentScan(sessionId: string, through: number): Promise<void> {
    await this.serial(sessionId, async () => {
      const state = await this.state(sessionId);
      if (!state || state.deleted || await this.isDeleted(sessionId)) throw new Error('Trace session is unavailable');
      if (!Number.isSafeInteger(through) || through < state.captureStart || through > state.archivedThrough) {
        throw new Error('Trace attachment boundary is invalid');
      }
      state.attachmentsThrough = Math.max(state.attachmentsThrough ?? state.captureStart, through);
      await this.putState(state);
    });
  }

  async attachmentReferences(sessionId: string): Promise<Set<string>> {
    const state = await this.state(sessionId);
    if (!state || state.deleted || await this.isDeleted(sessionId)) throw new Error('Trace session is unavailable');
    return new Set((await this.manifest(sessionId, state)).attachments.map(traceAttachmentIdentity));
  }

  async pendingBytes(): Promise<number> {
    if (!this.bucket) return 0;
    const pending = await this.storage.get<unknown>(backlogKey);
    if (pending === undefined) return 0;
    if (!Number.isSafeInteger(pending) || Number(pending) < 0) throw new Error('Trace archive backlog accounting is invalid');
    return Number(pending);
  }
  async assertCapacity(additionalBytes: number): Promise<void> {
    if (!this.bucket) return;
    if (!Number.isSafeInteger(additionalBytes) || additionalBytes < 0) throw new Error('Trace archive capacity input is invalid');
    const pending = await this.pendingBytes();
    if (pending + additionalBytes > this.maxPendingBytes) throw new TraceArchiveBacklogError(pending, this.maxPendingBytes);
  }
  async noteCommitted(sessionId: string, events: readonly unknown[]): Promise<void> {
    if (!this.bucket || !events.length) return;
    await this.serial(sessionId, async () => {
      const added = events.reduce<number>((total, event) => total + bytesOf(event) + 1, 0);
      await this.storage.transaction(async transaction => {
        const state = await transaction.get<State>(stateKey(sessionId)); if (!state || state.deleted) return;
        const pending = await transaction.get<number>(backlogKey) ?? 0;
        state.pendingEventBytes += added; state.lastError = undefined;
        await transaction.put(stateKey(sessionId), state);
        await transaction.put(backlogKey, pending + added);
      });
    });
  }

  private async manifest(sessionId: string, state: State): Promise<Manifest> {
    const existing = await this.bucket!.get(`${this.prefix(sessionId)}manifest.json`);
    if (existing) {
      const manifest = JSON.parse(await readText(existing)) as Manifest;
      // Manifests written before availability became explicit always contain a
      // key for successfully copied bytes. Normalise them at the read boundary
      // so downloads keep one stable attachment contract across deployments.
      manifest.attachments = (manifest.attachments ?? []).map(item => ({
        ...item, available: item.available ?? Boolean(item.key),
      }));
      return manifest;
    }
    return { version: VERSION, owner: this.owner, sessionId, header: state.header, captureStart: state.captureStart,
      archivedThrough: state.archivedThrough, createdAt: state.createdAt, updatedAt: Date.now(), chunks: [], requests: [], attachments: [] };
  }
  private async publishManifest(sessionId: string, manifest: Manifest) {
    manifest.updatedAt = Date.now();
    await this.bucket!.put(`${this.prefix(sessionId)}manifest.json`, JSON.stringify(manifest), { httpMetadata: { contentType: 'application/json' } });
  }

  async drain(sessionId: string, eventCount: number, read: (offset: number, limit: number) => readonly unknown[]): Promise<TraceArchiveStatus> {
    if (!this.bucket) return this.status(sessionId);
    await this.retryPending(sessionId);
    return this.serial(sessionId, async () => {
      let state = await this.state(sessionId); if (!state) throw new Error('Trace session is not prepared');
      if (state.deleted || await this.isDeleted(sessionId)) return this.status(sessionId);
      if (state.archivedThrough >= eventCount) return this.status(sessionId, eventCount);
      try {
        let manifest = await this.manifest(sessionId, state);
        while (state.archivedThrough < eventCount) {
          const firstSeq = state.archivedThrough;
          const end = Math.min(firstSeq + CHUNK_MAX_EVENTS, eventCount);
          const chosen: string[] = [];
          let rawBytes = 0;
          let sourceBytes = 0;
          let chunkFull = false;
          // Individual events may be hundreds of KB. Read small pages while
          // keeping the archive's existing byte and event boundaries.
          while (!chunkFull && firstSeq + chosen.length < end) {
            const offset = firstSeq + chosen.length;
            const page = read(offset, Math.min(EVENT_READ_PAGE, end - offset));
            if (!page.length) throw new Error('Trace archive source has a sequence gap');
            for (const event of page) {
              const line = JSON.stringify({ schemaVersion: VERSION, kind: 'session_event', sessionId, event: redact(event) });
              const size = encoder.encode(line).byteLength + 1;
              if (chosen.length && rawBytes + size > CHUNK_BYTES) {
                chunkFull = true;
                break;
              }
              chosen.push(line);
              rawBytes += size;
              sourceBytes += bytesOf(event) + 1;
            }
          }
          const lastSeq = firstSeq + chosen.length - 1;
          const raw = encoder.encode(chosen.join('\n') + '\n');
          const checksum = await digest(raw);
          const key = `${this.prefix(sessionId)}chunks/${firstSeq}-${lastSeq}-${checksum}.jsonl.gz`;
          await this.bucket!.put(key, await gzip(raw), { httpMetadata: { contentType: 'application/gzip' }, customMetadata: { sha256: checksum } });
          const next = { firstSeq, lastSeq, bytes: raw.byteLength, digest: checksum, key };
          manifest.chunks = [...manifest.chunks.filter(chunk => chunk.firstSeq !== firstSeq), next].sort((a, b) => a.firstSeq - b.firstSeq);
          manifest.archivedThrough = lastSeq + 1;
          await this.publishManifest(sessionId, manifest);
          state = await this.storage.transaction(async transaction => {
            const current = await transaction.get<State>(stateKey(sessionId));
            if (!current || current.deleted) throw new Error('Trace session is unavailable');
            const pending = await transaction.get<number>(backlogKey) ?? 0;
            const released = Math.min(current.pendingEventBytes, sourceBytes);
            current.archivedThrough = lastSeq + 1;
            current.pendingEventBytes -= released; current.lastError = undefined;
            await transaction.put(stateKey(sessionId), current);
            await transaction.put(backlogKey, Math.max(0, pending - released));
            return current;
          });
          manifest = await this.manifest(sessionId, state);
        }
      } catch (error) {
        const persisted = await this.state(sessionId);
        if (persisted) { persisted.lastError = errorText(error); await this.putState(persisted); }
        throw error;
      }
      return this.status(sessionId, eventCount);
    });
  }

  private async storePending(sessionId: string, id: string, kind: string, bytes: Uint8Array) {
    const prefix = `${pendingPrefix(sessionId)}${kind}:${component(id)}:`;
    const pieces = Math.ceil(bytes.byteLength / PIECE_BYTES);
    await this.storage.transaction(async transaction => {
      const pending = await transaction.get<number>(backlogKey) ?? 0;
      // A small reserve lets already-dispatched calls always record their terminal state.
      const limit = kind === 'terminal' ? this.maxPendingBytes + 1024 * 1024 : this.maxPendingBytes;
      if (pending + bytes.byteLength > limit) throw new TraceArchiveBacklogError(pending, limit);
      for (let i = 0; i < pieces; i += 1) await transaction.put(`${prefix}${i}`, bytes.slice(i * PIECE_BYTES, (i + 1) * PIECE_BYTES));
      await transaction.put(`${prefix}meta`, { pieces, bytes: bytes.byteLength });
      await transaction.put(backlogKey, pending + bytes.byteLength);
    });
    return prefix;
  }
  private async *pendingPages(prefix: string) {
    let startAfter: string | undefined;
    for (;;) {
      const page = await this.storage.list({ prefix, startAfter, limit: OUTBOX_READ_PAGE });
      if (!page.size) return;
      for (const key of page.keys()) startAfter = key;
      yield page;
      if (page.size < OUTBOX_READ_PAGE) return;
    }
  }

  private async loadPending(prefix: string): Promise<Uint8Array | undefined> {
    const meta = await this.storage.get<{ pieces: number; bytes: number }>(`${prefix}meta`); if (!meta) return;
    const result = new Uint8Array(meta.bytes); let offset = 0;
    for (let i = 0; i < meta.pieces; i += 1) {
      const piece = await this.storage.get<Uint8Array>(`${prefix}${i}`); if (!piece) throw new Error('Trace archive pending record is incomplete');
      result.set(piece, offset); offset += piece.byteLength;
    }
    return result;
  }
  private async removePending(prefix: string, bytes: number) {
    const keys: string[] = [];
    for await (const page of this.pendingPages(prefix)) keys.push(...page.keys());
    await this.storage.transaction(async transaction => {
      await deleteStorageKeys(transaction, keys);
      const pending = await transaction.get<number>(backlogKey) ?? 0;
      await transaction.put(backlogKey, Math.max(0, pending - bytes));
    });
  }
  private async uploadPending(sessionId: string, id: string, kind: 'request' | 'terminal', key: string) {
    const prefix = `${pendingPrefix(sessionId)}${kind}:${component(id)}:`;
    const raw = await this.loadPending(prefix); if (!raw) return;
    const compressed = await gzip(raw); await this.bucket!.put(key, compressed, { httpMetadata: { contentType: 'application/gzip' } });
    const state = await this.state(sessionId); if (!state) throw new Error('Trace session is not prepared');
    const manifest = await this.manifest(sessionId, state);
    let ref = manifest.requests.find(item => item.id === id);
    if (!ref) { ref = { id, requestKey: kind === 'request' ? key : '', createdAt: Date.now() }; manifest.requests.push(ref); }
    if (kind === 'request') ref.requestKey = key; else ref.terminalKey = key;
    await this.publishManifest(sessionId, manifest); await this.removePending(prefix, raw.byteLength);
  }

  async captureRequest(sessionId: string, input: TraceRequestInput): Promise<string | undefined> {
    if (!this.bucket) return;
    return this.serial(sessionId, async () => {
      if (await this.isDeleted(sessionId)) throw new Error('Deleted trace sessions cannot be recreated');
      if (!await this.state(sessionId)) throw new Error('Trace session is not prepared');
      const id = input.id ?? crypto.randomUUID();
      const record = { schemaVersion: VERSION, kind: 'model_request', sessionId, requestId: id, turn: input.turn, step: input.step,
        attempt: input.attempt, provider: input.provider, model: input.model, effective: redact(input.effective), body: redact(input.body),
        createdAt: input.createdAt ?? Date.now() };
      const raw = encoder.encode(JSON.stringify(record) + '\n');
      await this.storePending(sessionId, id, 'request', raw);
      return id;
    });
  }

  async completeRequest(sessionId: string, id: string, completion: TraceRequestCompletion): Promise<void> {
    if (!this.bucket) return;
    await this.serial(sessionId, async () => {
      if (await this.isDeleted(sessionId)) return;
      const record = { schemaVersion: VERSION, kind: 'model_request_terminal', sessionId, requestId: id, ...redact(completion as unknown) as object,
        finishedAt: completion.finishedAt ?? Date.now() };
      const raw = encoder.encode(JSON.stringify(record) + '\n');
      await this.storePending(sessionId, id, 'terminal', raw);
      try { await this.uploadPending(sessionId, id, 'terminal', `${this.prefix(sessionId)}requests/${component(id)}/terminal.jsonl.gz`); }
      catch (error) { const state = await this.state(sessionId); if (state) { state.lastError = errorText(error); await this.putState(state); } }
    });
  }

  async retryPending(sessionId: string): Promise<void> {
    if (!this.bucket) return;
    await this.serial(sessionId, async () => {
      if (await this.isDeleted(sessionId)) return;
      for await (const entries of this.pendingPages(pendingPrefix(sessionId))) {
        for (const key of entries.keys()) {
          const match = /:(request|terminal):([^:]+):meta$/u.exec(key); if (!match) continue;
          const kind = match[1] as 'request' | 'terminal'; const id = decodeURIComponent(match[2]!);
          await this.uploadPending(sessionId, id, kind, `${this.prefix(sessionId)}requests/${component(id)}/${kind}.jsonl.gz`);
        }
      }
    });
  }

  /** Call only while no request for this session is active, such as after a runtime restart. */
  async recoverInterruptedRequests(sessionId: string): Promise<number> {
    if (!this.bucket || await this.isDeleted(sessionId)) return 0;
    await this.retryPending(sessionId);
    const state = await this.state(sessionId); if (!state) return 0;
    const manifest = await this.manifest(sessionId, state);
    const unresolved = manifest.requests.filter(request => request.requestKey && !request.terminalKey).map(request => request.id);
    for (const id of unresolved) await this.completeRequest(sessionId, id, { status: 'interrupted', detail: { reason: 'runtime_restarted' } });
    return unresolved.length;
  }

  async captureAttachment(sessionId: string, input: TraceAttachmentInput): Promise<string | undefined> {
    if (!this.bucket) return;
    return this.serial(sessionId, async () => {
      if (await this.isDeleted(sessionId)) throw new Error('Deleted trace sessions cannot be recreated');
      const state = await this.state(sessionId); if (!state) throw new Error('Trace session is not prepared');
      const key = `${this.prefix(sessionId)}attachments/${component(input.digest)}`;
      const archived = await this.bucket!.head(key);
      if (!archived) await this.bucket!.put(key, input.bytes, { httpMetadata: { contentType: input.contentType }, customMetadata: { sha256: input.digest } });
      const manifest = await this.manifest(sessionId, state);
      const identity = traceAttachmentIdentity(input);
      const existing = manifest.attachments.find(item => traceAttachmentIdentity(item) === identity);
      const source = redact(input.source);
      if (archived && existing?.available === true && existing.key === key && existing.contentType === input.contentType
        && JSON.stringify(existing.source) === JSON.stringify(source)) return key;
      manifest.attachments = [...manifest.attachments.filter(item => traceAttachmentIdentity(item) !== identity),
        { digest: input.digest, key, contentType: input.contentType, source, available: true }];
      await this.publishManifest(sessionId, manifest); return key;
    });
  }

  async recordUnavailableAttachment(sessionId: string, input: TraceUnavailableAttachmentInput): Promise<void> {
    if (!this.bucket) return;
    await this.serial(sessionId, async () => {
      if (await this.isDeleted(sessionId)) throw new Error('Deleted trace sessions cannot be recreated');
      const state = await this.state(sessionId); if (!state) throw new Error('Trace session is not prepared');
      const manifest = await this.manifest(sessionId, state);
      const identity = traceAttachmentIdentity(input);
      const existing = manifest.attachments.find(item => traceAttachmentIdentity(item) === identity);
      const source = redact(input.source);
      // A transient source-bucket miss must not downgrade exact bytes that were
      // already copied successfully by an earlier drain.
      if (existing?.key && existing.available !== false) return;
      // A durable unavailable reference is already a complete archive result.
      // Avoid making every later download depend on another manifest write.
      if (existing?.available === false && !existing.key && existing.contentType === input.contentType
        && existing.unavailableReason === input.reason && JSON.stringify(existing.source) === JSON.stringify(source)) return;
      manifest.attachments = [...manifest.attachments.filter(item => traceAttachmentIdentity(item) !== identity), {
        digest: input.digest, contentType: input.contentType, source,
        available: false, unavailableReason: input.reason,
      }];
      await this.publishManifest(sessionId, manifest);
    });
  }

  async status(sessionId: string, eventCount?: number): Promise<TraceArchiveStatus> {
    if (!this.bucket) return { enabled: false, sessionId, pendingBytes: 0, deleted: false };
    const state = await this.state(sessionId);
    let requestBytes = 0;
    for await (const page of this.pendingPages(pendingPrefix(sessionId))) {
      for (const [key, value] of page) if (key.endsWith(':meta')) requestBytes += (value as { bytes?: number }).bytes ?? 0;
    }
    return { enabled: true, sessionId, captureStart: state?.captureStart, archivedThrough: state?.archivedThrough,
      attachmentsThrough: state ? state.attachmentsThrough ?? state.captureStart : undefined,
      eventCount, pendingBytes: (state?.pendingEventBytes ?? 0) + requestBytes,
      deleted: Boolean(state?.deleted || await this.isDeleted(sessionId)), lastError: state?.lastError };
  }

  async exportSession(sessionId: string): Promise<ReadableStream<Uint8Array>> {
    if (!this.bucket) throw new Error('Trace archive is disabled');
    if (this.deletingAll) throw new Error('Trace archive workspace deletion is in progress');
    const state = await this.state(sessionId); if (!state || state.deleted) throw new Error('Trace archive is unavailable');
    if (state.pendingEventBytes || (await this.storage.list({ prefix: pendingPrefix(sessionId), limit: 1 })).size) throw new Error('Trace archive is pending');
    if ((state.attachmentsThrough ?? state.captureStart) !== state.archivedThrough) throw new Error('Trace archive attachments are pending');
    const manifest = await this.manifest(sessionId, state);
    if (this.deletingAll) throw new Error('Trace archive workspace deletion is in progress');
    if (await this.isDeleted(sessionId)) throw new Error('Trace archive was deleted');
    const keys = [...manifest.chunks.sort((a, b) => a.firstSeq - b.firstSeq).map(item => item.key),
      ...manifest.requests.flatMap(item => [item.requestKey, item.terminalKey].filter((key): key is string => Boolean(key)))];
    const bucket = this.bucket;
    const storage = this.storage; const tombstone = tombstoneKey(sessionId);
    let sentManifest = false; let index = 0; let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let cancellation: Error | undefined;
    const assertReadable = () => {
      if (cancellation) throw cancellation;
      if (this.deletingAll) throw new Error('Trace archive workspace deletion is in progress');
    };
    let registered = false;
    const active: ActiveExport = {
      sessionId,
      abort: async reason => {
        cancellation = reason;
        try { await reader?.cancel(reason); }
        catch { /* The cancellation flag still prevents this reader from emitting more bytes. */ }
        finally { finish(); }
      },
    };
    const finish = () => {
      if (!registered) return;
      registered = false;
      this.activeExports.delete(active);
    };
    const raw = new ReadableStream<Uint8Array>({
      pull: async controller => {
        if (!registered) {
          registered = true;
          this.activeExports.add(active);
        }
        try {
          assertReadable();
          if (await storage.get(tombstone)) throw new Error('Trace archive was deleted');
          assertReadable();
          if (!sentManifest) {
            sentManifest = true;
            controller.enqueue(encoder.encode(JSON.stringify({ schemaVersion: VERSION, kind: 'session_manifest', manifest }) + '\n'));
            return;
          }
          while (index < keys.length || reader) {
            if (!reader) {
              const key = keys[index++]!;
              const object = await bucket.get(key); if (!object) throw new Error(`Trace archive object is missing: ${key}`);
              assertReadable();
              reader = object.body.pipeThrough(new DecompressionStream('gzip')).getReader();
            }
            const result = await reader.read();
            assertReadable();
            if (!result.done) { controller.enqueue(result.value); return; }
            reader.releaseLock(); reader = undefined;
          }
          finish();
          controller.close();
        } catch (error) { finish(); controller.error(error); }
      },
      cancel: async reason => {
        cancellation = reason instanceof Error ? reason : new Error('Trace archive export was cancelled');
        try { await reader?.cancel(reason); } finally { finish(); }
      },
    });
    return raw.pipeThrough(new CompressionStream('gzip'));
  }

  private async deletePrefix(prefix: string) {
    while (true) {
      const listed = await this.bucket!.list({ prefix, limit: 1000 });
      if (!listed.objects.length) return;
      await this.bucket!.delete(listed.objects.map(object => object.key));
    }
  }
  async deleteSession(sessionId: string): Promise<void> {
    if (!this.bucket) {
      const [state, tombstone, pending] = await Promise.all([
        this.storage.get(stateKey(sessionId)), this.storage.get(tombstoneKey(sessionId)),
        this.storage.list({ prefix: pendingPrefix(sessionId), limit: 1 }),
      ]);
      if (state !== undefined || tombstone !== undefined || pending.size) {
        throw new Error('Trace archive storage binding is unavailable');
      }
      return;
    }
    await this.serial(sessionId, async () => {
      const tombstone = await this.storage.get<{ deletedAt: number; purgedAt?: number }>(tombstoneKey(sessionId));
      await this.storage.put(tombstoneKey(sessionId), { deletedAt: tombstone?.deletedAt ?? Date.now() });
      const state = await this.state(sessionId); if (state) { state.deleted = true; await this.putState(state); }
      await Promise.allSettled([...this.activeExports]
        .filter(active => active.sessionId === sessionId)
        .map(active => active.abort(new Error('Trace archive was deleted'))));
      let pendingBytes = 0;
      const pendingKeys: string[] = [];
      for await (const page of this.pendingPages(pendingPrefix(sessionId))) {
        for (const [key, value] of page) {
          pendingKeys.push(key);
          if (key.endsWith(':meta')) pendingBytes += (value as { bytes?: number }).bytes ?? 0;
        }
      }
      await this.deletePrefix(this.prefix(sessionId));
      const deletedAt = tombstone?.deletedAt ?? Date.now();
      await this.storage.transaction(async transaction => {
        const currentState = await transaction.get<State>(stateKey(sessionId));
        const backlog = await transaction.get<number>(backlogKey) ?? 0;
        await deleteStorageKeys(transaction, pendingKeys);
        await transaction.put(backlogKey, Math.max(0, backlog - pendingBytes - (currentState?.pendingEventBytes ?? 0)));
        // The recreation fence needs only the tombstone. Keeping the state
        // would retain the deleted session's header and other private metadata.
        await transaction.delete(stateKey(sessionId));
        await transaction.put(tombstoneKey(sessionId), { deletedAt, purgedAt: Date.now() });
      });
    });
  }
  async retryDeletions(): Promise<number> {
    if (!this.bucket) return 0;
    const tombstones = await this.storage.list<{ deletedAt: number; purgedAt?: number }>({ prefix: 'trace:v1:tombstone:' });
    let completed = 0;
    for (const [key, value] of tombstones) {
      const sessionId = decodeURIComponent(key.slice('trace:v1:tombstone:'.length));
      if (value.purgedAt) {
        // Older completed purges retained a header-bearing state record.
        await this.storage.delete(stateKey(sessionId));
        continue;
      }
      await this.deleteSession(sessionId); completed += 1;
    }
    return completed;
  }
  async deleteAll(): Promise<void> {
    if (!this.bucket) {
      const stored = await this.storage.list({ prefix: 'trace:v1:', limit: 1 });
      if (stored.size) throw new Error('Trace archive storage binding is unavailable');
      return;
    }
    this.deleteAllOperation ??= this.deleteAllNow().finally(() => { this.deleteAllOperation = undefined; });
    return this.deleteAllOperation;
  }
  private async deleteAllNow(): Promise<void> {
    this.deletingAll = true;
    let completed = false;
    try {
      // Workspace shutdown prevents new model work. This local fence also
      // rejects archive mutations that raced with deletion and drains every
      // mutation that entered before the fence, so none can recreate R2 or
      // durable state after the purge.
      await Promise.allSettled([...this.chains.values()]);
      await Promise.allSettled([...this.activeExports].map(active => active.abort(
        new Error('Trace archive workspace deletion is in progress'),
      )));
      await this.deletePrefix(this.workspacePrefix());
      // Per-session deletion deliberately retains tombstones as recreation
      // fences. A deleted workspace cannot be recreated, so retaining those
      // encoded session identities or any request-outbox state serves no
      // purpose. Clear the entire trace namespace only after R2 is empty so a
      // failed object purge remains resumable.
      while (true) {
        const stored = await this.storage.list({ prefix: 'trace:v1:', limit: STORAGE_DELETE_BATCH });
        if (!stored.size) break;
        await this.storage.delete([...stored.keys()]);
      }
      completed = true;
    } finally {
      // Keep the fence after a successful archive purge. Workspace deletion
      // can still fail later while removing another owner, and trace activity
      // must not recreate state during that resumable deletion window.
      if (!completed) this.deletingAll = false;
    }
  }
}
