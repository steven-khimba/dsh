import upstreamVersion from '../../../upstream.lock.json';
import { TraceArchive, traceAttachmentIdentity } from './trace-archive.js';
import { Container, ContainerProxy } from '@cloudflare/containers';
import { z } from 'zod';
import { isValuationComparableSession } from '@dsh-office/estate-agents/contracts';
import type { Env, WorkspaceRecord } from './types.js';
import { WorkspaceStore, type PropertyResultReference, type PropertySessionBinding, type PropertySessionBindingInput } from './workspace-store.js';
import { boundedBody, integerLimit, now, randomToken, hash, safeFilename, sha256Hex, privateFileResponse } from './security.js';
import { handleMcp } from './mcp.js';
import { consumeModelRequest } from './db.js';
import { effectiveModelRequestSummary, modelConnection, modelRequestBody, normaliseOpenRouterSse, withPropertyWorkContext, type ModelStreamDiagnostic } from './model.js';
import { nextScheduleWakeAt, todayScheduleItems } from './workspace-schedule.js';
import { attachmentDigestsInEvent } from './workspace-attachments.js';
import { handleEstateRuntimeRequest } from './estate-runtime-bridge.js';
import { CurrentPropertyWorkUnavailable, currentPropertyWorkModelContext, handleCrmRuntimeRequest } from './crm-integration.js';
import { estateDemoMail } from './email-mock.js';
import { validateRuntimeSharedTodoEmail } from './email.js';
import { DEFAULT_MOCK_CALENDAR_PRESET, handleMockCalendarRequest, MOCK_CALENDAR_STORAGE_KEY } from './calendar-mock.js';
import { guardedTodoStore, handleTodoRequest } from './todo.js';
import { validateTodoSources, type TodoSource } from './todo-sources.js';
import { resolveTodoWorkspaceSource, todoCaptureMessage } from './todo-workspace-sources.js';
import { handleTodoProactiveRequest, type TodoActor } from './todo-proactive.js';
import { handleTodoConversationRequest, handleTodoConversationReservation, handleTodoConversationReservationCancel, handleTodoConversationUnlink, deleteTodoSessionReferences } from './todo-conversations.js';
import { hasTodoReceipts, pruneExpiredTodoReceipts, todoReceiptCount, todoReceiptState, TODO_PROMPT_GRANT_RETENTION } from './todo-receipts.js';
export { ContainerProxy };

interface Artifact extends Record<string, SqlStorageValue> { id: string; filename: string; key: string; bytes: number; content_type: string; digest: string; status: string; kind: string; created_at: number; created_at_ms: number | null; }
type ArtifactHead = Artifact & { version: number };
type SavedArtifact = Pick<ArtifactHead, 'id' | 'filename' | 'bytes' | 'digest' | 'version'> & { contentType: string };
interface TodoRunFence { runtime: number; session: number; }
export const WORKSPACE_SAVE_INCOMPLETE = 'Workspace save is incomplete. Retry this operation before leaving.';
export class WorkspaceSaveIncompleteError extends Error {
  constructor(options?: ErrorOptions) {
    super(WORKSPACE_SAVE_INCOMPLETE, options);
    this.name = 'WorkspaceSaveIncompleteError';
  }
}
class WorkspaceUnavailableError extends Error {}
class WorkspaceAccessRevokedError extends Error {}

const MAX_ANTHROPIC_SSE_FRAME_CHARS = 4 * 1024 * 1024;
const WORKSPACE_INITIAL_READY_TIMEOUT_MS = 120_000;
type WorkspaceReadyFailure = 'native_exit' | 'missing_launch_token' | 'auth_exchange_failed' | 'timeout' | 'upstream_refused';
type WorkspaceStartupMode = 'cold' | 'warm' | 'unknown';
type WorkspaceStartupPhase = 'preparation' | 'container' | 'native_ready';

function sendWebSocketMessage(socket: WebSocket, value: unknown): void {
  if (typeof value === 'string' || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    socket.send(value);
    return;
  }
  socket.close(1003, 'Unsupported message payload');
}

function byteStream(source: ReadableStream<unknown>): ReadableStream<Uint8Array> {
  // Fetch response bodies are byte streams. Cloudflare's declarations expose
  // them as unknown here, so preserve the platform contract without adding a
  // transforming stream to every proxied response.
  return source as ReadableStream<Uint8Array>;
}

function isTurnEndEvent(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'type' in value && value.type === 'turn/end';
}

class WorkspaceStartupTiming {
  private readonly startedAt = performance.now();
  private phaseStartedAt = this.startedAt;
  private phase: WorkspaceStartupPhase = 'preparation';
  private mode: WorkspaceStartupMode = 'unknown';
  private readonly durations: Record<WorkspaceStartupPhase, number> = {
    preparation: 0, container: 0, native_ready: 0,
  };

  setMode(mode: Exclude<WorkspaceStartupMode, 'unknown'>): void { this.mode = mode; }

  advance(phase: WorkspaceStartupPhase): void {
    const at = performance.now();
    this.durations[this.phase] += Math.max(0, at - this.phaseStartedAt);
    this.phase = phase;
    this.phaseStartedAt = at;
  }

  terminal(outcome: 'success' | 'failure', error?: unknown): Record<string, unknown> {
    const finishedAt = performance.now();
    this.durations[this.phase] += Math.max(0, finishedAt - this.phaseStartedAt);
    const preparationMs = Math.round(this.durations.preparation);
    const containerMs = Math.round(this.durations.container);
    const nativeReadyMs = Math.round(this.durations.native_ready);
    return {
      event: 'workspace_start_terminal', outcome, mode: this.mode,
      totalMs: preparationMs + containerMs + nativeReadyMs,
      preparationMs, containerMs, nativeReadyMs,
      ...(outcome === 'failure' ? { category: error instanceof Error ? error.name : 'Unknown' } : {}),
    };
  }
}

async function classifyWorkspaceReadyFailure(response: Response): Promise<WorkspaceReadyFailure> {
  if (response.status === 408 || response.status === 504) return 'timeout';
  let body: string;
  try { body = new TextDecoder().decode(await boundedBody(response, 256)); }
  catch { return 'upstream_refused'; }
  if (/^Harness exited \(-?\d+\)$/u.test(body)) return 'native_exit';
  if (body === 'Native runtime did not provide a launch token') return 'missing_launch_token';
  if (body === 'Native authentication exchange failed') return 'auth_exchange_failed';
  return 'upstream_refused';
}

/** Observe a native Anthropic-compatible stream without changing provider bytes. */
function observeAnthropicSse(source: ReadableStream<Uint8Array>, onDiagnostic: (diagnostic: Readonly<ModelStreamDiagnostic>) => void): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let buffered = '';
  let stopped = false;
  let inspectable = true;
  let scanOffset = 0;
  let previousLineEndStart: number | undefined;
  let previousLineEndEnd: number | undefined;
  const emit = (diagnostic: Readonly<ModelStreamDiagnostic>) => {
    try { onDiagnostic(diagnostic); } catch { /* diagnostics cannot break model output */ }
  };
  const inspect = (frame: string) => {
    const lines = frame.split(/\r\n|\n|\r/u);
    const data: string[] = [];
    let eventName: string | undefined;
    for (const line of lines) {
      if (line === 'data') data.push('');
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /u, ''));
      else if (line.startsWith('event:')) eventName = line.slice(6).trim();
    }
    if (!data.length) return;
    let payload: unknown;
    try { payload = JSON.parse(data.join('\n')); } catch { return; }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return;
    if (!stopped && (eventName === 'message_stop' || (payload as Record<string, unknown>).type === 'message_stop')) {
      stopped = true;
      emit({ type: 'stream_completed' });
    }
  };
  const drain = (final = false) => {
    while (true) {
      let boundaryStart: number | undefined;
      let boundaryEnd: number | undefined;
      while (scanOffset < buffered.length) {
        const character = buffered[scanOffset];
        if (character !== '\r' && character !== '\n') {
          previousLineEndStart = undefined;
          previousLineEndEnd = undefined;
          scanOffset += 1;
          continue;
        }
        if (character === '\r' && scanOffset + 1 === buffered.length && !final) break;
        const lineEndStart = scanOffset;
        const lineEndEnd = character === '\r' && buffered[scanOffset + 1] === '\n' ? scanOffset + 2 : scanOffset + 1;
        if (previousLineEndEnd === lineEndStart) {
          boundaryStart = previousLineEndStart;
          boundaryEnd = lineEndEnd;
          break;
        }
        previousLineEndStart = lineEndStart;
        previousLineEndEnd = lineEndEnd;
        scanOffset = lineEndEnd;
      }
      if (boundaryStart === undefined || boundaryEnd === undefined) break;
      inspect(buffered.slice(0, boundaryStart));
      buffered = buffered.slice(boundaryEnd);
      scanOffset = 0;
      previousLineEndStart = undefined;
      previousLineEndEnd = undefined;
    }
    if (buffered.length > MAX_ANTHROPIC_SSE_FRAME_CHARS) {
      buffered = '';
      inspectable = false;
      scanOffset = 0;
      previousLineEndStart = undefined;
      previousLineEndEnd = undefined;
    }
  };
  return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      if (!inspectable) return;
      buffered += decoder.decode(chunk, { stream: true });
      drain();
    },
    flush() {
      if (inspectable) {
        buffered += decoder.decode();
        drain(true);
        if (buffered) inspect(buffered);
      }
      if (!stopped) emit({ type: 'stream_incomplete', hostedToolsStarted: 0 });
    },
  }));
}

export class Workspace extends Container<Env> {
  // The container SDK consumes a callback even when it throws. Preserve an
  // independent durable intent so the outer alarm can recover a lost wake.
  private static readonly todoMaintenanceKey = 'todoReceiptMaintenanceNeeded';
  defaultPort = 8080;
  sleepAfter = '5m';
  enableInternet = false;
  allowedHosts = ['office.internal'];
  private store: WorkspaceStore;
  private todoRunVersion = 0;
  private todoSessionVersions = new Map<string, number>();
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private deleting = false;
  private deletionCleanup = false;
  private forceStopRequested = false;
  private bootstrappingEpoch?: string;
  private inflight = new Set<AbortController>();
  private browserSockets = new Set<WebSocket>();
  private browserStreams = new Set<() => void>();
  private proxyRequests = 0;
  private proxyDrainWaiters = new Set<() => void>();
  private scheduleWakeQueue: Promise<void> = Promise.resolve();
  private todoReceiptQueue: Promise<void> = Promise.resolve();
  private todoReceiptMaintenanceBootstrapped = false;
  private todoReceiptWrites = 0;
  private prewarmVersion = 0;
  private artifactWrites = new Map<string, Promise<SavedArtifact>>();
  private bindingSessions = new Set<string>();
  private maintenanceTail: Promise<void> = Promise.resolve();
  private maintenanceOperations = 0;
  constructor(ctx: ConstructorParameters<typeof Container<Env>>[0], env: Env) {
    super(ctx, env);
    this.store = new WorkspaceStore(ctx.storage);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS office_artifacts (id TEXT PRIMARY KEY,filename TEXT NOT NULL,key TEXT NOT NULL,bytes INTEGER NOT NULL,
      content_type TEXT NOT NULL,digest TEXT NOT NULL,status TEXT NOT NULL,kind TEXT NOT NULL,created_at INTEGER NOT NULL,created_at_ms INTEGER)`);
    const artifactColumns = new Set(ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(office_artifacts)').toArray().map(row => row.name));
    const baseArtifactColumns = ['id', 'filename', 'key', 'bytes', 'content_type', 'digest', 'status', 'kind', 'created_at'];
    if (baseArtifactColumns.some(column => !artifactColumns.has(column))) {
      throw new Error('Workspace artifact storage is incompatible. Delete and recreate this workspace.');
    }
    if (!artifactColumns.has('created_at_ms')) ctx.storage.sql.exec('ALTER TABLE office_artifacts ADD COLUMN created_at_ms INTEGER');
    // Historical rows only recorded epoch seconds. Preserve that known
    // precision deterministically and also finish any interrupted prior
    // upgrade where the column exists but its backfill did not complete.
    ctx.storage.sql.exec('UPDATE office_artifacts SET created_at_ms=created_at*1000 WHERE created_at_ms IS NULL');
  }
  private traceArchive?: TraceArchive;
  private traceArchiveOpening?: Promise<TraceArchive>;
  private async traces(): Promise<TraceArchive> {
    if (this.traceArchive) return this.traceArchive;
    if (!this.traceArchiveOpening) {
      this.traceArchiveOpening = this.record().then(w => {
        const archive = new TraceArchive(this.ctx.storage, this.env.TRACE_ARCHIVE, { organisationId: w.organisation_id, workspaceId: w.id });
        this.traceArchive = archive;
        return archive;
      }).finally(() => { this.traceArchiveOpening = undefined; });
    }
    return this.traceArchiveOpening;
  }
  private async prepareTrace(id: string) {
    const session = this.store.session(id);
    if (!session) throw new Error('Session not found');
    const archive = await this.traces();
    await archive.prepare(id, session.eventCount, session.header);
    return archive;
  }
  private async scheduleTraceDrain() {
    if (!this.env.TRACE_ARCHIVE) return;
    if ((await this.listSchedules('drainTraceArchive')).length) return;
    await this.schedule(30, 'drainTraceArchive');
  }
  async drainTraceArchive(): Promise<Set<string>> {
    const failedSessions = new Set<string>();
    if (!this.env.TRACE_ARCHIVE || this.deleting || this.deletionCleanup) return failedSessions;
    const sessions = this.store.listSessions();
    let retryNeeded = false;
    let archive: TraceArchive | undefined;
    try {
      archive = await this.traces();
    } catch {
      for (const session of sessions) failedSessions.add(session.header.id);
      retryNeeded = true;
    }
    if (archive) {
      // A failed purge is independent of active session exports. Keep retrying
      // it, but do not make every otherwise complete session unavailable.
      try { await archive.retryDeletions(); } catch { retryNeeded = true; }
      // An interrupted attachment upload otherwise remains pending until the
      // next runtime startup and can hold every referencing trace indefinitely.
      // Apply the same one-hour abandonment rule during archive maintenance.
      this.ctx.storage.sql.exec(
        "UPDATE office_artifacts SET status='removed' WHERE kind='attachment' AND status='pending' AND created_at<?",
        now() - 3600,
      );
      for (const stale of this.ctx.storage.sql.exec<Artifact>(
        "SELECT * FROM office_artifacts WHERE kind='attachment' AND status='removed'",
      ).toArray()) {
        try { await this.purgeArtifact(stale); } catch { retryNeeded = true; }
      }
      const attachments = new Map<string, Artifact[]>();
      // Include in-flight reservations in the snapshot. A referenced upload
      // that publishes after this query still appears as pending here, keeping
      // the attachment cursor behind the event until a later drain sees it.
      for (const file of this.ctx.storage.sql.exec<Artifact>(
        "SELECT * FROM office_artifacts WHERE kind='attachment' AND status IN ('ready','pending')",
      ).toArray()) {
        const matching = attachments.get(file.digest) ?? [];
        matching.push(file);
        attachments.set(file.digest, matching);
      }
      for (const session of sessions) {
        try {
          // Only sessions explicitly prepared by new activity are eligible.
          const status = await archive.status(session.header.id);
          if (status.captureStart === undefined || status.deleted) continue;
          await archive.drain(session.header.id, session.eventCount, (offset, limit) => this.store.readEvents(session.header.id, offset, limit));
          const scanStart = await archive.attachmentScanStart(session.header.id);
          if (scanStart >= session.eventCount) continue;
          // Scan only new history, in bounded pages, rather than rescanning
          // every session's whole log once for every workspace attachment.
          const digests = new Set<string>();
          let scanOffset = scanStart;
          while (scanOffset < session.eventCount) {
            const rows = this.ctx.storage.sql.exec<{ seq: number; event: string }>(
              'SELECT seq,event FROM office_events WHERE session_id=? AND seq>=? AND seq<? ORDER BY seq LIMIT 16',
              session.header.id, scanOffset, session.eventCount,
            ).toArray();
            if (!rows.length) throw new Error('Trace attachment source has a sequence gap');
            for (const row of rows) {
              const event = JSON.parse(row.event) as unknown;
              for (const digest of attachmentDigestsInEvent(event)) digests.add(digest);
            }
            scanOffset = rows[rows.length - 1]!.seq + 1;
          }
          const recorded = digests.size ? await archive.attachmentReferences(session.header.id) : new Set<string>();
          for (const digest of digests) {
            const matches = attachments.get(digest) ?? [];
            if (matches.some(file => file.status === 'pending')) throw new Error('Trace attachment upload is pending');
            // Historical or externally restored history can contain a declared
            // attachment without a local artifact. Record that absence rather
            // than leaving otherwise valid history permanently unexportable.
            if (!matches.length) {
              const reference = { digest, contentType: 'application/octet-stream', reason: 'source_missing' as const };
              if (!recorded.has(traceAttachmentIdentity(reference))) {
                await archive.recordUnavailableAttachment(session.header.id, reference);
              }
              continue;
            }
            for (const file of matches) {
              const source = { artifactId: file.id, filename: file.filename };
              if (recorded.has(traceAttachmentIdentity({ digest: file.digest, source }))) continue;
              const object = await this.env.FILES.get(file.key);
              if (object) {
                await archive.captureAttachment(session.header.id, { digest: file.digest, contentType: file.content_type, bytes: object.body, source });
              } else {
                await archive.recordUnavailableAttachment(session.header.id, {
                  digest: file.digest, contentType: file.content_type, source, reason: 'source_missing',
                });
              }
            }
          }
          // Advance only after all references were committed. A failed copy
          // retries the same history after restart without dropping a source.
          await archive.completeAttachmentScan(session.header.id, session.eventCount);
        } catch {
          failedSessions.add(session.header.id);
          retryNeeded = true;
        }
      }
    }
    if (!retryNeeded) {
      await this.ctx.storage.delete('trace:v1:retry-delay');
      return failedSessions;
    }
    console.warn(JSON.stringify({ event: 'trace_archive_retry_pending', failedSessions: failedSessions.size }));
    const delay = Math.min(300, (await this.ctx.storage.get<number>('trace:v1:retry-delay') ?? 15) * 2);
    await this.ctx.storage.put('trace:v1:retry-delay', delay);
    this.deleteSchedules('drainTraceArchive');
    await this.schedule(delay, 'drainTraceArchive');
    return failedSessions;
  }
  async traceStatus(id: string) {
    await this.record();
    if (!this.store.session(id)) return Response.json({ error: 'Session not found' }, { status: 404 });
    const archive = await this.traces();
    const status = await archive.status(id, this.store.session(id)!.eventCount);
    const pendingEventBytes = status.archivedThrough === undefined ? 0 : this.ctx.storage.sql.exec<{ bytes: number }>('SELECT COALESCE(SUM(LENGTH(CAST(event AS BLOB))),0) AS bytes FROM office_events WHERE session_id=? AND seq>=?', id, status.archivedThrough).toArray()[0]!.bytes;
    return Response.json({ ...status, pendingEventBytes, workspacePendingRequestBytes: await archive.pendingBytes() }, { headers: { 'cache-control': 'no-store' } });
  }
  async traceDownload(id: string) {
    await this.record();
    if (!this.store.session(id)) return new Response('Session not found', { status: 404 });
    const failedSessions = await this.drainTraceArchive();
    try {
      if (failedSessions.has(id)) throw new Error('Archive pending');
      const archive = await this.traces();
      const status = await archive.status(id);
      if (status.archivedThrough !== this.store.session(id)!.eventCount
        || status.attachmentsThrough !== this.store.session(id)!.eventCount) throw new Error('Archive pending');
      const stream = await archive.exportSession(id);
      return new Response(stream, { headers: { 'content-type': 'application/gzip', 'content-disposition': 'attachment; filename="session.jsonl.gz"', 'cache-control': 'private, no-store' } });
    } catch { return Response.json({ error: 'Archive is pending or unavailable' }, { status: 409 }); }
  }
  private async record(): Promise<WorkspaceRecord> {
    const id = await this.ctx.storage.get<string>('workspaceId');
    if (!id || await this.ctx.storage.get('deleted') || await this.ctx.storage.get('deletionPending')) throw new WorkspaceUnavailableError('Workspace is unavailable');
    const row = await this.env.DB.prepare(`SELECT w.* FROM workspaces w JOIN memberships m ON m.user_id=w.user_id AND m.organisation_id=w.organisation_id
      JOIN organisations o ON o.id=w.organisation_id WHERE w.id=? AND w.deleted_at IS NULL AND m.status='active' AND o.deleted_at IS NULL`).bind(id).first<WorkspaceRecord>();
    if (!row) throw new WorkspaceAccessRevokedError('Workspace access has been revoked');
    if (await this.ctx.storage.get('deleted') || await this.ctx.storage.get('deletionPending')) throw new WorkspaceUnavailableError('Workspace is unavailable');
    return row;
  }
  async initialise(id: string): Promise<void> {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Invalid workspace');
    const current = await this.ctx.storage.get<string>('workspaceId');
    if (current && current !== id) throw new Error('Workspace identity mismatch');
    await this.ctx.storage.put('workspaceId', id);
    await this.record();
    await this.reconcileScheduleWake();
    await this.scheduleTraceDrain();
    if (!this.todoReceiptMaintenanceBootstrapped) {
      if (this.store.todoTransaction(records => hasTodoReceipts(records))) await this.ensureTodoReceiptMaintenance();
      this.todoReceiptMaintenanceBootstrapped = true;
    }
  }

  /** Keep one Durable Object alarm aligned with the native Schedule store. */
  private reconcileScheduleWake(overdueRetrySeconds = 1): Promise<void> {
    const reconciliation = this.scheduleWakeQueue.then(() => this.reconcileScheduleWakeNow(overdueRetrySeconds));
    // Durable Object requests can interleave at the SDK schedule() await. Keep
    // delete + replace ordered so concurrent Schedule writes cannot leave two
    // wake callbacks armed for one workspace.
    this.scheduleWakeQueue = reconciliation.catch(() => {});
    return reconciliation;
  }
  private scheduledWakeAt(): number | undefined {
    try { return nextScheduleWakeAt(this.store.loadUnit('schedule')); }
    catch { return undefined; } // Schedule has not opened its durable unit yet.
  }
  private async reconcileScheduleWakeNow(overdueRetrySeconds: number): Promise<void> {
    this.deleteSchedules('wakeScheduledTask');
    const scheduledAt = this.scheduledWakeAt();
    if (scheduledAt === undefined) return;
    const delaySeconds = scheduledAt <= Date.now()
      ? overdueRetrySeconds
      : Math.max(1, Math.ceil((scheduledAt - Date.now()) / 1000));
    await this.schedule(delaySeconds, 'wakeScheduledTask', { scheduledAt: new Date(scheduledAt).toISOString() });
  }

  /** Cloudflare alarm callback: start the Host so its native scheduler can deliver. */
  async wakeScheduledTask(_payload?: { scheduledAt?: string }): Promise<void> {
    try { await this.record(); }
    catch (error) {
      if (error instanceof WorkspaceUnavailableError || error instanceof WorkspaceAccessRevokedError) {
        this.deleteSchedules('wakeScheduledTask');
      } else {
        // A transient D1/storage failure is not revocation. Retain a bounded
        // watchdog so the durable native task is not orphaned until a user
        // happens to revisit this workspace.
        await this.reconcileScheduleWake(60);
      }
      return;
    }
    const scheduledAt = this.scheduledWakeAt();
    if (scheduledAt === undefined) return;
    if (scheduledAt > Date.now() + 1000) { await this.reconcileScheduleWake(); return; }
    try { await this.launch(); }
    finally {
      // The native Host normally advances the task while handling this wake.
      // If that write has not landed yet, a one-minute watchdog prevents a
      // failed start from orphaning the durable task without busy-looping.
      await this.reconcileScheduleWake(60);
    }
  }
  async prewarm(sessionHash: string): Promise<void> {
    await this.record();
    if (this.stopping || this.deleting || this.maintenanceOperations) return;
    if (this.starting || this.ctx.container?.running) {
      this.renewActivityTimeout();
      return;
    }
    this.prewarmVersion += 1;
    this.deleteSchedules('warmAfterSignIn');
    await this.schedule(0, 'warmAfterSignIn', { sessionHash });
  }
  async warmAfterSignIn({ sessionHash }: { sessionHash: string }): Promise<void> {
    const version = this.prewarmVersion;
    try {
      const workspace = await this.record();
      const session = await this.env.DB.prepare(`SELECT token_hash FROM sessions
        WHERE token_hash=? AND user_id=? AND organisation_id=? AND expires_at>?`)
        .bind(sessionHash, workspace.user_id, workspace.organisation_id, now()).first();
      const pending = await this.listSchedules('warmAfterSignIn');
      // An alarm may already have read its callback rows before Stop removes
      // them. Fence both callbacks waiting on authority and those not yet begun.
      if (!session || version !== this.prewarmVersion || this.stopping || this.deleting || this.maintenanceOperations
        || !pending.some(row => (row.payload as { sessionHash?: string } | undefined)?.sessionHash === sessionHash)) return;
      await this.launch();
    } catch (error) {
      // Opportunistic warming must not keep retrying an unavailable workspace.
      // A later authorised browser request can retry the normal launch path.
      console.warn(JSON.stringify({ event: 'workspace_prewarm_failed', category: error instanceof Error ? error.name : 'Unknown' }));
    }
  }
  async launch(): Promise<void> {
    if (this.deleting || this.maintenanceOperations) throw new Error('Workspace is unavailable');
    if (this.stopping) await this.stopping;
    if (this.deleting || this.maintenanceOperations) throw new Error('Workspace is unavailable');
    if (this.starting) return this.starting;
    const timing = new WorkspaceStartupTiming();
    this.starting = this.startRuntime(timing).then(() => {
      console.info(JSON.stringify(timing.terminal('success')));
    }, (error: unknown) => {
      console.error(JSON.stringify(timing.terminal('failure', error)));
      throw error;
    }).finally(() => { this.starting = undefined; });
    return this.starting;
  }
  /** Start the native runtime under this Durable Object's lifetime without blocking the caller. */
  async warm(): Promise<void> {
    // launch() owns coalescing and terminal diagnostics. Keep its rejection
    // contained here so waitUntil does not add another failure report.
    this.ctx.waitUntil(this.launch().catch(() => undefined));
  }
  private async startRuntime(timing: WorkspaceStartupTiming): Promise<void> {
    const workspace = await this.record();
    // Container state can remain healthy briefly after the physical instance
    // has exited. Drain the SDK's pending onStop before trusting that state or
    // probing the bridge: containerFetch would otherwise start a replacement
    // and deliver the old onStop after this method has read the old epoch.
    const physicalRunning = this.ctx.container?.running;
    if (typeof physicalRunning !== 'boolean') throw new Error('Container lifecycle state is unavailable');
    if (physicalRunning === false) await super.stop();
    if (physicalRunning) {
      const epoch = await this.ctx.storage.get<string>('epoch');
      const initialising = await this.ctx.storage.get<string>('initialising');
      if (!epoch) {
        // A successful checkpoint clears the epoch before destroy. If destroy
        // then fails, the old process is still physically running but its
        // bridge is permanently quiesced. Missing epoch is the durable marker
        // that makes a later launch finish that cleanup before bootstrapping.
        await this.destroy();
        await super.stop();
      } else {
        timing.setMode('warm');
        timing.advance('native_ready');
        let ready: Response;
        try {
          ready = await this.checkpointRuntime('http://container/__bridge/ready', { signal: AbortSignal.timeout(60000) });
        } catch (error) {
          // Transport failure is not evidence that an established workspace is
          // safe to destroy. Only a never-ready epoch can be recycled here.
          if (initialising && initialising === epoch) await this.discardFailedRuntime();
          throw error;
        }
        if (ready.ok) {
          if (initialising && initialising === epoch) await this.ctx.storage.delete('initialising');
          return;
        }
        // The pinned SDK can synthesize non-ok responses before reaching the
        // bridge. Preserve established runtimes; recycle only our bootstrap epoch.
        if (initialising && initialising === epoch) await this.discardFailedRuntime();
        throw new Error('Harness runtime did not become ready');
      }
    }
    // The pinned SDK delivers a stopped Container's pending onStop at the
    // beginning of the next start. Drain it before assigning the replacement
    // epoch, otherwise the old onStop deletes the new runtime's fence.
    const epoch = randomToken();
    timing.setMode('cold');
    this.bootstrappingEpoch = epoch;
    try {
      await this.ctx.storage.put('epoch', epoch);
      await this.ctx.storage.put('initialising', epoch);
      if (this.env.TRACE_ARCHIVE) {
        const archive = await this.traces();
        for (const session of this.store.listSessions()) {
          try { await archive.recoverInterruptedRequests(session.header.id); }
          catch { console.warn(JSON.stringify({ event: 'trace_recovery_pending' })); }
        }
        await this.scheduleTraceDrain();
      }
      await this.purgeDeleted();
      this.ctx.storage.sql.exec("DELETE FROM office_artifacts WHERE status='purged'");
      this.invalidateTodoRuns();
      await this.ctx.storage.delete('run');
      await this.setOutboundByHost('office.internal', 'office', { workspaceId: workspace.id, epoch });
      const shared = this.env.WORKSPACE_ROUTING === 'shared';
      const origin = shared ? this.env.APP_ORIGIN : this.env.ENVIRONMENT === 'local' ? `http://w-${workspace.id}.localhost:8787` : `https://w-${workspace.id}.${this.env.WORKSPACE_DOMAIN}`;
      const accountURL = shared ? `${this.env.APP_ORIGIN}/account` : this.env.APP_ORIGIN;
      timing.advance('container');
      await this.startAndWaitForPorts({ ports: [8080], startOptions: { envVars: {
        OFFICE_PUBLIC_URL: origin, OFFICE_ACCOUNT_URL: accountURL, OFFICE_GATEWAY: 'http://office.internal',
        OFFICE_MAX_FILE_BYTES: this.env.MAX_FILE_BYTES, OFFICE_MODEL: this.env.DEEPSEEK_MODEL,
      } } });
      timing.advance('native_ready');
      let ready: Response;
      try {
        // The configured start above already established the instance and port.
        // A direct request preserves the bridge response instead of allowing
        // Container.containerFetch() to perform another start and translate its
        // failure into a synthetic response.
        ready = await this.checkpointRuntime('http://container/__bridge/ready', {
          signal: AbortSignal.timeout(WORKSPACE_INITIAL_READY_TIMEOUT_MS),
        });
      } catch (error) {
        const reason: WorkspaceReadyFailure = error instanceof DOMException && error.name === 'TimeoutError'
          ? 'timeout'
          : 'upstream_refused';
        console.error(JSON.stringify({ event: 'workspace_runtime_not_ready', status: null, reason }));
        throw error;
      }
      if (!ready.ok) {
        const status = ready.status;
        const reason = await classifyWorkspaceReadyFailure(ready);
        console.error(JSON.stringify({ event: 'workspace_runtime_not_ready', status, reason }));
        throw new Error('Harness runtime did not become ready');
      }
      await this.ctx.storage.delete('initialising');
    } catch (error) {
      await this.discardFailedRuntime();
      throw error;
    } finally {
      if (this.bootstrappingEpoch === epoch) this.bootstrappingEpoch = undefined;
    }
  }
  private async discardFailedRuntime(): Promise<void> {
    try { await this.destroy(); }
    catch (error) { console.error(JSON.stringify({ event: 'workspace_failed_bootstrap_cleanup_failed', category: error instanceof Error ? error.name : 'Unknown' })); }
    this.invalidateTodoRuns();
    await this.ctx.storage.delete('run');
    await this.ctx.storage.delete('epoch');
    await this.ctx.storage.delete('initialising');
  }
  hasSession(sessionId: string): boolean { return this.store.session(sessionId) !== null; }
  async valuationDraftSession(valuationId: string, subjectKey: string): Promise<string | null> {
    await this.record();
    const key = `valuation-draft:${z.uuid().parse(valuationId)}`;
    const draft = await this.ctx.storage.get<{ sessionId: string; subjectKey: string }>(key);
    return draft?.subjectKey === subjectKey && this.hasSession(draft.sessionId) ? draft.sessionId : null;
  }
  async canStartValuationEnquiry(sessionId: string): Promise<boolean> {
    await this.record();
    return this.hasSession(sessionId) && (Boolean(await this.ctx.storage.get(`valuation-draft-session:${sessionId}`))
      || this.store.hasValuationCommand(sessionId));
  }
  async startValuationEnquiryHandoff(sessionId: string): Promise<string | null> {
    if (!await this.canStartValuationEnquiry(sessionId)) return null;
    const token = crypto.randomUUID();
    return this.ctx.storage.transaction(async tx => {
      if (this.deleting || !this.hasSession(sessionId)) return null;
      const key = 'valuation-enquiry-handoffs';
      const current = await tx.get<Array<{ token: string; sessionId: string; expiresAt: number }>>(key) ?? [];
      const timestamp = Date.now();
      const pending = current.filter(value => value.expiresAt > timestamp).slice(-7);
      await tx.put(key, [...pending, { token, sessionId, expiresAt: timestamp + 10 * 60 * 1000 }]);
      return token;
    });
  }
  async valuationEnquiryHandoff(token: string): Promise<{ valuationId: string | null; propertyId: string | null } | null> {
    await this.record();
    const handoffs = await this.ctx.storage.get<Array<{ token: string; sessionId: string; expiresAt: number }>>('valuation-enquiry-handoffs');
    const handoff = handoffs?.find(value => value.token === token && value.expiresAt > Date.now());
    if (!handoff || !this.hasSession(handoff.sessionId)) return null;
    return {
      valuationId: await this.ctx.storage.get<string>(`valuation-draft-session:${handoff.sessionId}`) ?? null,
      propertyId: this.store.sessionBinding(handoff.sessionId)?.propertyId ?? null,
    };
  }
  async bindValuationDraftSession(valuationId: string, subjectKey: string, sessionId: string,
    property?: PropertySessionBindingInput): Promise<string | null> {
    await this.record();
    const key = `valuation-draft:${z.uuid().parse(valuationId)}`;
    const reverseKey = `valuation-draft-session:${sessionId}`;
    if (this.bindingSessions.has(sessionId)) return null;
    this.bindingSessions.add(sessionId);
    try {
      return await this.ctx.storage.transaction(async tx => {
        if (this.deleting) return null;
        const previous = await tx.get<{ sessionId: string; subjectKey: string }>(key);
        if (previous?.subjectKey === subjectKey && this.hasSession(previous.sessionId)) return previous.sessionId;
        const active = await tx.get<{ sessionId: string }>('run');
        if (await tx.get(reverseKey) || this.store.sessionBinding(sessionId)
          || !this.store.isFreshValuationDraftSession(sessionId, active?.sessionId)) return null;
        if (property) this.store.bindPropertySession(property, active?.sessionId);
        await tx.put(key, { sessionId, subjectKey });
        await tx.put(reverseKey, valuationId);
        if (previous) await tx.delete(`valuation-draft-session:${previous.sessionId}`);
        return sessionId;
      });
    } finally {
      this.bindingSessions.delete(sessionId);
    }
  }
  async propertySessionContext(sessionId: string): Promise<PropertySessionBinding | null> {
    await this.record();
    return this.store.sessionBinding(sessionId);
  }
  async activePropertySessionContext(claimedSessionId: string): Promise<PropertySessionBinding | null> {
    await this.record();
    const sessionId = z.string().min(1).max(256).parse(claimedSessionId);
    return this.ctx.storage.transaction(async tx => {
      const active = await tx.get<{ sessionId: string }>('run');
      if (!active) throw new Error('There is no active workspace task');
      return this.store.activeSessionBinding(active.sessionId, sessionId);
    });
  }
  async listPropertySessions(propertyId: string, instructionId?: string) {
    await this.record();
    return this.store.listPropertySessions(propertyId, instructionId);
  }
  async bindPropertySession(input: PropertySessionBindingInput): Promise<PropertySessionBinding> {
    await this.record();
    const sessionId = z.string().min(1).max(256).parse(input?.sessionId);
    if (this.bindingSessions.has(sessionId)) throw new Error('This conversation is already being linked');
    this.bindingSessions.add(sessionId);
    try {
      return await this.ctx.storage.transaction(async tx => {
        const active = await tx.get<{ sessionId: string }>('run');
        return this.store.bindPropertySession(input, active?.sessionId);
      });
    } finally {
      this.bindingSessions.delete(sessionId);
    }
  }
  async propertyResults(sessionId: string): Promise<Array<Omit<PropertyResultReference, 'artifactId'>>> {
    await this.record();
    return this.store.propertyResults(sessionId).filter(reference => this.ctx.storage.sql.exec(
      `SELECT id FROM office_artifacts WHERE id=? AND filename=? AND content_type=? AND bytes=? AND digest=?
        AND rowid=? AND status='ready' AND kind='generated'`,
      reference.artifactId, reference.filename, reference.contentType, reference.bytes, reference.digest, reference.artifactVersion,
    ).toArray().length === 1).reverse().map(({ artifactId: _artifactId, ...reference }) => reference);
  }
  async propertyResult(sessionId: string, referenceId: string): Promise<Response> {
    await this.record();
    const reference = this.store.propertyResult(sessionId, referenceId);
    if (!reference) return new Response('Private result not found', { status: 404 });
    const artifact = this.ctx.storage.sql.exec<Artifact>(
      `SELECT * FROM office_artifacts WHERE id=? AND filename=? AND content_type=? AND bytes=? AND digest=?
        AND rowid=? AND status='ready' AND kind='generated'`,
      reference.artifactId, reference.filename, reference.contentType, reference.bytes, reference.digest, reference.artifactVersion,
    ).toArray()[0];
    if (!artifact) return new Response('Private result not found', { status: 404 });
    const object = await this.env.FILES.get(artifact.key);
    if (!object) return new Response('Private result is temporarily unavailable', { status: 503 });
    const stillExact = this.ctx.storage.sql.exec(
      `SELECT id FROM office_artifacts WHERE id=? AND filename=? AND content_type=? AND bytes=? AND digest=?
        AND rowid=? AND status='ready' AND kind='generated'`,
      reference.artifactId, reference.filename, reference.contentType, reference.bytes, reference.digest, reference.artifactVersion,
    ).toArray().length === 1;
    if (!stillExact) {
      await object.body.cancel();
      return new Response('Private result version changed', { status: 409 });
    }
    const headers = new Headers({
      'content-type': reference.contentType,
      'content-length': String(reference.bytes),
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
      'x-office-result-reference': reference.referenceId,
      'x-office-result-filename': encodeURIComponent(reference.filename),
      'x-office-result-digest': reference.digest,
      'x-office-result-version': String(reference.artifactVersion),
      'x-office-result-attributed': reference.attributed ? '1' : '0',
      'x-office-result-presentation': reference.presentationVerified ? 'exact' : 'unverified',
    });
    if (reference.attributed && reference.propertyId) headers.set('x-office-result-property', reference.propertyId);
    if (reference.attributed && reference.instructionId) headers.set('x-office-result-instruction', reference.instructionId);
    return new Response(object.body, { headers });
  }
  async propertyResultAtEvent(sessionId: string, eventSeq: number, index: number): Promise<Response> {
    await this.record();
    const seq = z.number().int().nonnegative().parse(eventSeq);
    const fileIndex = z.number().int().nonnegative().max(7).parse(index);
    const references = this.store.propertyResults(z.string().min(1).max(256).parse(sessionId))
      .filter(reference => reference.presentationVerified && reference.presentedEventSeq === seq);
    const reference = references[fileIndex];
    if (!reference) return new Response('Exact presented result not found', { status: 404 });
    return this.propertyResult(sessionId, reference.referenceId);
  }
  async propertyFiles() {
    await this.record();
    return this.ctx.storage.sql.exec<ArtifactHead>(
      "SELECT id,filename,content_type,bytes,digest,created_at_ms,rowid AS version FROM office_artifacts WHERE status='ready' AND kind='generated' ORDER BY rowid DESC",
    ).toArray().map(artifact => {
      if (artifact.created_at_ms === null) {
        throw new Error('Workspace artifact data is incompatible. Delete and recreate this workspace.');
      }
      return {
        artifactId: artifact.id,
        filename: artifact.filename,
        contentType: artifact.content_type,
        bytes: artifact.bytes,
        digest: artifact.digest,
        artifactVersion: artifact.version,
        createdAt: artifact.created_at_ms,
      };
    });
  }
  async propertyFile(artifactId: string, artifactVersion: number, digest: string, bytes: number): Promise<Response> {
    await this.record();
    const id = z.uuid().parse(artifactId);
    const version = z.number().int().positive().parse(artifactVersion);
    const expectedDigest = z.string().regex(/^[a-f0-9]{64}$/u).parse(digest);
    const expectedBytes = z.number().int().positive().parse(bytes);
    const artifact = this.ctx.storage.sql.exec<Artifact>(
      `SELECT * FROM office_artifacts WHERE id=? AND rowid=? AND digest=? AND bytes=?
        AND status='ready' AND kind='generated'`, id, version, expectedDigest, expectedBytes,
    ).toArray()[0];
    if (!artifact) return new Response('Private file version not found', { status: 404 });
    const object = await this.env.FILES.get(artifact.key);
    if (!object) return new Response('Private file is temporarily unavailable', { status: 503 });
    const stillExact = this.ctx.storage.sql.exec(
      `SELECT id FROM office_artifacts WHERE id=? AND rowid=? AND digest=? AND bytes=?
        AND status='ready' AND kind='generated'`, id, version, expectedDigest, expectedBytes,
    ).toArray().length === 1;
    if (!stillExact) {
      await object.body.cancel();
      return new Response('Private file version changed', { status: 409 });
    }
    return new Response(object.body, { headers: {
      'content-type': artifact.content_type,
      'content-length': String(artifact.bytes),
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
      'x-office-private-file-id': artifact.id,
      'x-office-private-file-filename': encodeURIComponent(artifact.filename),
      'x-office-private-file-digest': artifact.digest,
      'x-office-private-file-version': String(version),
    } });
  }
  async status() { return { runtime: (await this.getState()).status, run: await this.ctx.storage.get('run') ?? null, artifacts: this.listArtifacts(), conversations: this.store.listSessions(), limits: { maxFileBytes: integerLimit(this.env.MAX_FILE_BYTES, 52428800, 52428800), maxStorageBytes: integerLimit(this.env.MAX_STORAGE_BYTES, 1073741824, 1073741824) } }; }
  async todayWork() {
    await this.record();
    return this.ctx.storage.sql.exec<{ id: string; title: string | null; updatedAt: number; presented: string | null }>(`
      WITH recent AS MATERIALIZED (
        SELECT s.id, COALESCE((SELECT json_extract(e.event,'$.time') FROM office_events e
          WHERE e.session_id=s.id ORDER BY e.seq DESC LIMIT 1),json_extract(s.header,'$.createdAt'),0) AS updatedAt
        FROM office_sessions s ORDER BY updatedAt DESC,s.id LIMIT 5
      )
      SELECT recent.*,
        (SELECT json_extract(e.event,'$.data.title') FROM office_events e
          WHERE e.session_id=recent.id AND json_extract(e.event,'$.type')='session/title'
          ORDER BY e.seq DESC LIMIT 1) AS title,
        (SELECT json_extract(e.event,'$.data.files') FROM office_events e
          WHERE e.session_id=recent.id AND json_extract(e.event,'$.type')='deliverables/presented'
          ORDER BY e.seq DESC LIMIT 1) AS presented
      FROM recent ORDER BY updatedAt DESC,id
    `).toArray().map(({ id, title, updatedAt, presented }) => {
      const paths = z.array(z.object({ path: z.string().startsWith('/workspace/') })).safeParse(presented ? JSON.parse(presented) : []);
      const filenames = new Set(paths.success ? paths.data.map(file => file.path.slice('/workspace/'.length)) : []);
      const files: { id: string; filename: string }[] = [];
      for (const filename of filenames) {
        const file = this.ctx.storage.sql.exec<{ id: string; filename: string }>(
          "SELECT id,filename FROM office_artifacts WHERE filename=? AND status='ready' AND kind='generated' ORDER BY rowid DESC LIMIT 1",
          filename,
        ).toArray()[0];
        if (file) files.push(file);
        if (files.length === 3) break;
      }
      return { id, title: title || 'Untitled chat', updatedAt, files };
    });
  }
  async todaySchedule() {
    await this.record();
    const tasks = Object.create(null) as Record<string, unknown>;
    for (const row of this.ctx.storage.sql.exec<{ record_key: string; value: string }>(
      "SELECT record_key,value FROM office_records WHERE unit='schedule' AND table_name='tasks'",
    ).toArray()) tasks[row.record_key] = JSON.parse(row.value) as unknown;
    return todayScheduleItems(tasks, Date.now());
  }
  async stopWorkspace(force = false): Promise<void> {
    this.prewarmVersion += 1;
    this.deleteSchedules('warmAfterSignIn');
    if (force) this.forceStopRequested = true;
    if (this.stopping) return this.stopping;
    this.stopping = this.stopRuntime().finally(() => { this.stopping = undefined; this.forceStopRequested = false; });
    return this.stopping;
  }
  private async stopRuntime(): Promise<void> {
    if (this.starting) await this.starting.catch(() => {});
    for (const c of this.inflight) c.abort(new Error('Workspace stopped'));
    await this.revokeBrowserSessions();
    try { await this.waitForProxyDrain(); }
    catch (error) {
      if (!this.forceStopRequested) throw new WorkspaceSaveIncompleteError({ cause: error });
      console.error(JSON.stringify({ event: 'workspace_forced_stop_with_proxy_inflight', category: error instanceof Error ? error.name : 'Unknown' }));
    }
    // A request admitted just before the stopping gate may have published its
    // stream while the first revocation was running. Drain, then revoke again
    // so the persistence checkpoint starts with no browser transport attached.
    await this.revokeBrowserSessions();
    const container = this.ctx.container;
    if (!container) throw new Error('Container lifecycle state is unavailable');
    if (!container.running) {
      // Drain any delayed onStop without using containerFetch, which would
      // implicitly start a replacement merely to stop it again.
      await super.stop();
      this.invalidateTodoRuns();
      await this.ctx.storage.delete('run');
      await this.ctx.storage.delete('epoch');
      await this.ctx.storage.delete('initialising');
      return;
    }
    try {
      const saved = await this.checkpointRuntime('http://container/__bridge/stop', { method: 'POST', signal: AbortSignal.timeout(60000) });
      if (!saved.ok) throw new WorkspaceSaveIncompleteError({ cause: new Error(`Workspace stop returned ${saved.status}`) });
    } catch (error) {
      const failure = error instanceof WorkspaceSaveIncompleteError ? error : new WorkspaceSaveIncompleteError({ cause: error });
      if (!this.forceStopRequested) throw failure;
      console.error(JSON.stringify({ event: 'workspace_forced_stop_after_save_failure', category: error instanceof Error ? error.name : 'Unknown' }));
    }
    // Fence every admitted bridge request before destructive local cleanup;
    // delayed SDK onStop delivery is no longer part of correctness.
    await this.ctx.storage.delete('epoch');
    await this.ctx.storage.delete('initialising');
    this.invalidateTodoRuns();
    await this.ctx.storage.delete('run');
    await this.destroy();
  }
  private checkpointRuntime(url: string, init: RequestInit): Promise<Response> {
    const container = this.ctx.container;
    if (!container?.running) return Promise.reject(new Error('Workspace runtime stopped before it could be saved'));
    return container.getTcpPort(8080).fetch(url, init);
  }
  async revokeBrowserSessions(): Promise<void> {
    for (const socket of this.browserSockets) socket.close(1008, 'Please sign in again');
    this.browserSockets.clear();
    for (const close of this.browserStreams) close();
    this.browserStreams.clear();
  }
  override async onStop(): Promise<void> {
    const stoppedEpoch = await this.ctx.storage.get<string>('epoch');
    for (const c of this.inflight) c.abort(new Error('Runtime interrupted'));
    await this.revokeBrowserSessions();
    const currentEpoch = await this.ctx.storage.get<string>('epoch');
    // An old monitor callback can resume after a replacement has started.
    // Only clear state that still belongs to the epoch observed on entry.
    if (currentEpoch !== stoppedEpoch || (this.bootstrappingEpoch && this.bootstrappingEpoch === currentEpoch)) return;
    this.invalidateTodoRuns();
    await this.ctx.storage.delete('run');
    await this.ctx.storage.delete('epoch');
    await this.ctx.storage.delete('initialising');
  }
  override async onActivityExpired(): Promise<void> {
    const run = await this.ctx.storage.get<{ sessionId: string; startedAt: number }>('run');
    if (run && now() - run.startedAt < integerLimit(this.env.MAX_RUN_SECONDS, 900, 86400)) {
      this.renewActivityTimeout();
      return;
    }
    try { await this.stopWorkspace(); }
    catch (error) {
      // A failed checkpoint must leave the Container alive for a later retry.
      console.error(JSON.stringify({ event: 'workspace_idle_stop_save_failed', category: error instanceof Error ? error.name : 'Unknown' }));
      this.renewActivityTimeout();
    }
  }
  override async fetch(request: Request): Promise<Response> {
    // Only the authenticated account gateway supplies these internal hashes.
    // It removes caller-provided office headers before setting both values.
    const sessionHash = request.headers.get('x-office-session-hash');
    const workspaceGrantHash = request.headers.get('x-office-workspace-grant-hash');
    if (!sessionHash || !workspaceGrantHash || ![sessionHash, workspaceGrantHash].every(value => /^[A-Za-z0-9_-]{43}$/.test(value))) {
      return new Response('Workspace session required', { status: 401 });
    }
    const headers = new Headers(request.headers); headers.delete('x-office-session-hash'); headers.delete('x-office-workspace-grant-hash');
    return this.proxy(new Request(request, { headers }), sessionHash, workspaceGrantHash);
  }
  private async browserAuthorised(sessionHash: string, workspaceGrantHash: string): Promise<boolean> {
    let workspace: WorkspaceRecord;
    try { workspace = await this.record(); }
    catch { return false; }
    const live = await this.env.DB.prepare(`SELECT ws.token_hash FROM workspace_sessions ws
      JOIN sessions s ON s.token_hash=ws.session_hash
      JOIN workspaces w ON w.id=ws.workspace_id
      JOIN memberships m ON m.organisation_id=w.organisation_id AND m.user_id=w.user_id
      JOIN organisations o ON o.id=w.organisation_id
      WHERE ws.token_hash=? AND ws.session_hash=? AND ws.workspace_id=?
      AND ws.expires_at>? AND s.expires_at>? AND s.user_id=w.user_id AND s.organisation_id=w.organisation_id
      AND w.user_id=? AND w.organisation_id=? AND w.deleted_at IS NULL AND m.status='active' AND o.deleted_at IS NULL`)
      .bind(workspaceGrantHash, sessionHash, workspace.id, now(), now(), workspace.user_id, workspace.organisation_id).first();
    return Boolean(live);
  }
  private releaseProxyRequest(): void {
    this.proxyRequests -= 1;
    if (this.proxyRequests !== 0) return;
    for (const resolve of this.proxyDrainWaiters) resolve();
    this.proxyDrainWaiters.clear();
  }
  async proxy(request: Request, sessionHash: string, workspaceGrantHash: string): Promise<Response> {
    const sessionLive = () => this.browserAuthorised(sessionHash, workspaceGrantHash);
    if (this.stopping || this.deleting || this.maintenanceOperations) return new Response('Workspace is stopping', { status: 409 });
    // Publish the request before awaiting authority so a concurrent stop cannot
    // complete and relaunch the Container between validation and forwarding.
    this.proxyRequests += 1;
    let bodyOwnsRequest = false;
    try {
      if (!await sessionLive()) return new Response('Session expired', { status: 401 });
      if (this.stopping || this.deleting || this.maintenanceOperations) return new Response('Workspace is stopping', { status: 409 });
      await this.record();
      if (this.stopping || this.deleting || this.maintenanceOperations) return new Response('Workspace is stopping', { status: 409 });
      await this.launch();
      if (this.stopping || this.deleting || this.maintenanceOperations) return new Response('Workspace is stopping', { status: 409 });
      if (!await sessionLive()) return new Response('Session expired', { status: 401 });
      if (this.stopping || this.deleting || this.maintenanceOperations) return new Response('Workspace is stopping', { status: 409 });
      if (request.method === 'POST' && new URL(request.url).pathname === '/api/session/prompt') {
        let parsed: unknown;
        try { parsed = JSON.parse(new TextDecoder().decode(await boundedBody(request.clone(), 72 * 1024 * 1024))) as unknown; }
        catch { return new Response('Invalid prompt request', { status: 400 }); }
        const prompt = z.object({ payload: z.object({ args: z.object({ request: z.object({ sessionId: z.string().min(1).max(256), requestId: z.string().min(1).max(256) }).loose() }).loose() }).loose() }).loose().safeParse(parsed);
        if (!prompt.success) return new Response('Invalid prompt request', { status: 400 });
        const { sessionId, requestId } = prompt.data.payload.args.request;
        const grantKey = `prompt-grant:${await hash(`${sessionId}\u0000${requestId}`)}`;
        const accepted = await this.withTodoReceiptMaintenance(async () => {
          if (!await sessionLive() || this.stopping || this.maintenanceOperations || await this.todoReceiptUnavailable()) return null;
          return this.store.todoTransaction(records => {
            pruneExpiredTodoReceipts(records, grantKey);
            const saved = records.get(grantKey);
            if (saved) {
              if (todoReceiptState(saved, TODO_PROMPT_GRANT_RETENTION) !== 'live') return false;
              const existing = JSON.parse(saved) as { sessionHash: string; workspaceGrantHash: string };
              return existing.sessionHash === sessionHash && existing.workspaceGrantHash === workspaceGrantHash;
            }
            if (todoReceiptCount(records, 'prompt-grant:') >= 10000) return false;
            records.put(grantKey, JSON.stringify({ sessionId, sessionHash, workspaceGrantHash, createdAt: Date.now() }));
            return true;
          });
        });
        if (accepted === null) return new Response('Session expired', { status: 401 });
        if (!accepted) return new Response('Prompt authority could not be bound', { status: 409 });
      }
      const response = await this.containerFetch(request, 8080);
      if (!await sessionLive()) {
        if (response.webSocket) { response.webSocket.accept(); response.webSocket.close(1008, 'Session expired'); }
        else await response.body?.cancel();
        return new Response('Session expired', { status: 401 });
      }
      if (this.stopping) {
        if (response.webSocket) { response.webSocket.accept(); response.webSocket.close(1012, 'Workspace is stopping'); }
        else await response.body?.cancel();
        return new Response('Workspace is stopping', { status: 409 });
      }
      if (response.webSocket) {
      const pair = new WebSocketPair(); const client = pair[0]; const server = pair[1];
      server.accept(); response.webSocket.accept();
      const upstream = response.webSocket;
      const closeUnauthorised = () => { server.close(1008, 'Session expired'); upstream.close(1008, 'Session expired'); };
      const timer = setInterval(() => { void sessionLive().then(live => { if (!live) server.close(1008, 'Session expired'); }).catch(() => server.close(1011)); }, 30000);
      this.browserSockets.add(server);
      let commandQueue = Promise.resolve();
      server.addEventListener('message', e => {
        commandQueue = commandQueue.then(async () => {
          if (!await sessionLive()) { closeUnauthorised(); return; }
          if (this.browserSockets.has(server)) sendWebSocketMessage(upstream, e.data);
        }).catch(closeUnauthorised);
      });
      upstream.addEventListener('message', e => sendWebSocketMessage(server, e.data));
      server.addEventListener('close', () => { clearInterval(timer); this.browserSockets.delete(server); upstream.close(1000); });
      upstream.addEventListener('close', () => { clearInterval(timer); this.browserSockets.delete(server); server.close(1000); });
      server.addEventListener('error', () => upstream.close(1011));
      upstream.addEventListener('error', () => server.close(1011));
        return new Response(null, { status: 101, webSocket: client });
      }
      if (response.body && response.headers.get('content-type')?.includes('text/event-stream')) {
      const reader = byteStream(response.body).getReader(); let controller: ReadableStreamDefaultController<Uint8Array>;
      let closed = false;
      const finish = () => { if (closed) return; closed = true; clearInterval(timer); this.browserStreams.delete(finish); reader.cancel().catch(() => undefined); try { controller.close(); } catch { /* The stream may already have been cancelled by its consumer. */ } };
      const timer = setInterval(() => { void sessionLive().then(live => { if (!live) finish(); }).catch(finish); }, 30000);
      const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; }, pull: async c => { try { const next = await reader.read(); if (next.done) finish(); else if (!closed) c.enqueue(next.value); } catch { finish(); } }, cancel: finish });
      this.browserStreams.add(finish);
        return new Response(stream, { status: response.status, headers: response.headers });
      }
      if (response.body) {
        const reader = byteStream(response.body).getReader();
        let settled = false;
        const settle = () => {
          if (settled) return;
          settled = true;
          this.releaseProxyRequest();
        };
        const stream = new ReadableStream<Uint8Array>({
          pull: async controller => {
            try {
              const next = await reader.read();
              if (next.done) { settle(); controller.close(); }
              else controller.enqueue(next.value);
            } catch (error) {
              settle(); controller.error(error);
            }
          },
          cancel: async reason => { settle(); await reader.cancel(reason); },
        });
        bodyOwnsRequest = true;
        return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
      }
      return response;
    } finally {
      if (!bodyOwnsRequest) this.releaseProxyRequest();
    }
  }
  private waitForProxyDrain(): Promise<void> {
    if (this.proxyRequests === 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const drained = () => { clearTimeout(timeout); resolve(); };
      const timeout = setTimeout(() => {
        this.proxyDrainWaiters.delete(drained);
        reject(new Error('Workspace browser requests did not finish before shutdown'));
      }, 30000);
      this.proxyDrainWaiters.add(drained);
      if (this.proxyRequests === 0) { this.proxyDrainWaiters.delete(drained); drained(); }
    });
  }
  listArtifacts(): Omit<ArtifactHead, 'key'>[] {
    return this.ctx.storage.sql.exec<ArtifactHead>('SELECT *,rowid AS version FROM office_artifacts WHERE status=? ORDER BY rowid DESC', 'ready').toArray().map(({ key: _key, ...r }) => r);
  }
  private currentArtifact(filename: string): ArtifactHead | undefined {
    return this.ctx.storage.sql.exec<ArtifactHead>(
      "SELECT *,rowid AS version FROM office_artifacts WHERE filename=? AND status='ready' ORDER BY rowid DESC LIMIT 1", filename,
    ).toArray()[0];
  }
  private async assertArtifactWriteAllowed(checkEpoch: () => Promise<void>): Promise<void> {
    await this.record();
    await checkEpoch();
    if (this.deletionCleanup) throw new Error('Workspace is unavailable');
  }
  async putArtifact(filename: string, bytes: Uint8Array, contentType: string, kind = 'generated', epoch?: string): Promise<SavedArtifact> {
    const checkEpoch=async()=>{if(epoch!==undefined&&epoch!==await this.ctx.storage.get('epoch'))throw new Error('Stale runtime');};
    await checkEpoch();
    const workspace = await this.record();
    if (filename.length > 512 || filename.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('Invalid file path');
    for (const part of filename.split('/')) safeFilename(part);
    const attachment = filename.startsWith('__attachments__/');
    const visualization = filename.startsWith('__visualizations__/');
    if ((kind === 'attachment') !== attachment || (kind === 'visualization') !== visualization
      || kind !== 'attachment' && kind !== 'visualization' && (attachment || visualization)) throw new Error('Reserved file name');
    const max = integerLimit(this.env.MAX_FILE_BYTES, 52428800, 52428800);
    if (bytes.byteLength > max) throw new Error('File exceeds the 50 MB limit');
    const digest = await sha256Hex(bytes);
    await this.assertArtifactWriteAllowed(checkEpoch);
    if (epoch!==undefined&&this.ctx.storage.sql.exec("SELECT id FROM office_artifacts WHERE filename=? AND digest=? AND status IN ('deleted','purged')", filename, digest).toArray().length) throw new Error('This version of the file was deleted');
    const writeKey = JSON.stringify([filename, digest, contentType, kind]);
    const pendingWrite = this.artifactWrites.get(writeKey);
    if (pendingWrite) {
      const saved = await pendingWrite;
      await this.assertArtifactWriteAllowed(checkEpoch);
      if (!this.ctx.storage.sql.exec(
        "SELECT id FROM office_artifacts WHERE id=? AND content_type=? AND kind=? AND status='ready'",
        saved.id, contentType, kind,
      ).toArray().length) {
        throw new Error('File was deleted while saving');
      }
      return saved;
    }
    const prior = this.ctx.storage.sql.exec<Artifact>(
      "SELECT * FROM office_artifacts WHERE filename=? AND digest=? AND content_type=? AND kind=? AND status='ready' ORDER BY rowid DESC LIMIT 1",
      filename, digest, contentType, kind,
    ).toArray()[0];
    if (prior) {
      const current = this.currentArtifact(filename);
      if (current?.id === prior.id) {
        return { id: prior.id, filename, bytes: prior.bytes, digest, version: current.version, contentType: prior.content_type };
      }
    }
    const writing = this.writeArtifact(workspace.id, filename, bytes, contentType, kind, digest, checkEpoch);
    this.artifactWrites.set(writeKey, writing);
    try {
      return await writing;
    } finally {
      this.artifactWrites.delete(writeKey);
    }
  }
  private publishArtifact(id: string): number {
    // The newest successful save wins. Moving a reused row preserves its
    // stable download ID and bytes while making it the current version again.
    return this.ctx.storage.sql.exec<{ version: number }>(
      "UPDATE office_artifacts SET status='ready', rowid=(SELECT MAX(rowid)+1 FROM office_artifacts) WHERE id=? RETURNING rowid AS version", id,
    ).toArray()[0]!.version;
  }
  private async writeArtifact(
    workspaceId: string, filename: string, bytes: Uint8Array, contentType: string, kind: string,
    digest: string, checkEpoch: () => Promise<void>,
  ): Promise<SavedArtifact> {
    const pending = this.ctx.storage.sql.exec<Artifact>(
      "SELECT * FROM office_artifacts WHERE filename=? AND digest=? AND content_type=? AND kind=? AND status='pending' ORDER BY rowid DESC LIMIT 1",
      filename, digest, contentType, kind,
    ).toArray()[0];
    const id = pending?.id ?? crypto.randomUUID();
    const key = pending?.key ?? `${workspaceId}/artifacts/${id}`;
    if (pending) {
      // Resume a reservation left by an interrupted invocation.
      this.ctx.storage.sql.exec('UPDATE office_artifacts SET created_at=? WHERE id=?', now(), id);
    } else {
      this.ctx.storage.transactionSync(() => {
        const used = this.ctx.storage.sql.exec<{ total: number }>("SELECT COALESCE(SUM(bytes),0) AS total FROM office_artifacts WHERE status IN ('ready','pending')").toArray()[0]!.total;
        if (used + bytes.byteLength > integerLimit(this.env.MAX_STORAGE_BYTES, 1073741824, 1073741824)) throw new Error('Workspace storage limit reached');
        this.ctx.storage.sql.exec(`INSERT INTO office_artifacts
          (id,filename,key,bytes,content_type,digest,status,kind,created_at,created_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        id, filename, key, bytes.byteLength, contentType, digest, 'pending', kind, now(), Date.now());
      });
    }
    try {
      await this.env.FILES.put(key, bytes, { httpMetadata: { contentType: pending?.content_type ?? contentType } });
      await checkEpoch();
      await this.record();
      await checkEpoch();
      if (this.deletionCleanup) throw new Error('Workspace is unavailable');
      const row = this.ctx.storage.sql.exec<Artifact>('SELECT * FROM office_artifacts WHERE id=?', id).toArray()[0];
      if (row?.status !== 'pending') throw new Error('File was deleted while saving');
      const version = this.publishArtifact(id);
      return { id, filename, bytes: row.bytes, digest, version, contentType: row.content_type };
    } catch (error) {
      this.ctx.storage.sql.exec("UPDATE office_artifacts SET status='removed' WHERE id=? AND status='pending'", id);
      await this.env.FILES.delete(key);
      this.ctx.storage.sql.exec("DELETE FROM office_artifacts WHERE id=? AND status='removed'", id);
      throw error;
    }
  }
  private async removeRuntimeArtifact(id: string, version: string | null, epoch: string): Promise<Response> {
    await this.record();
    if (epoch !== await this.ctx.storage.get('epoch') || this.deletionCleanup) return new Response('Stale runtime', { status: 403 });
    const artifact = this.ctx.storage.sql.exec<Artifact>(
      "SELECT * FROM office_artifacts WHERE id=? AND status='ready' AND kind IN ('generated','visualization')", id,
    ).toArray()[0];
    const current = artifact && this.currentArtifact(artifact.filename);
    if (!current || current.id !== id || String(current.version) !== version) return Response.json({ deleted: false });
    const removed = this.ctx.storage.sql.exec<Artifact>(
      "UPDATE office_artifacts SET status='removed' WHERE filename=? AND status='ready' AND kind IN ('generated','visualization') RETURNING *",
      artifact.filename,
    ).toArray();
    for (const row of removed) {
      try { await this.purgeArtifact(row); }
      catch { console.error(JSON.stringify({ event: 'workspace_removed_file_cleanup_pending' })); }
    }
    return Response.json({ deleted: true });
  }
  async artifact(id: string): Promise<Response> {
    await this.record();
    const row = this.ctx.storage.sql.exec<Artifact>('SELECT * FROM office_artifacts WHERE id=? AND status=?', id, 'ready').toArray()[0];
    if (!row) return new Response('File not found', { status: 404 });
    const object = await this.env.FILES.get(row.key);
    if (!object) return new Response('File could not be restored', { status: 503 });
    return privateFileResponse(object.body, row, 'attachment');
  }
  async documentArtifact(id: string, version: number, expectedDigest?: string, expectedBytes?: number): Promise<Response> {
    await this.record();
    const artifactId = z.uuid().parse(id);
    const artifactVersion = z.number().int().positive().parse(version);
    const row = this.ctx.storage.sql.exec<ArtifactHead>(
      `SELECT *,rowid AS version FROM office_artifacts WHERE id=? AND rowid=? AND status='ready'
        AND kind IN ('source','generated')`, artifactId, artifactVersion,
    ).toArray()[0];
    if (!row || expectedDigest !== undefined && row.digest !== expectedDigest
      || expectedBytes !== undefined && row.bytes !== expectedBytes) return new Response('File version not found', { status: 404 });
    const object = await this.env.FILES.get(row.key);
    if (!object) return new Response('File could not be restored', { status: 503 });
    return new Response(object.body, { headers: {
      'content-type': row.content_type, 'content-length': String(row.bytes),
      'x-office-private-file-id': row.id, 'x-office-private-file-filename': encodeURIComponent(row.filename),
      'x-office-private-file-digest': row.digest, 'x-office-private-file-version': String(row.version),
      'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
    } });
  }
  async documentPreviewRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const allowedPath = url.pathname === '/__office/document-previews'
      || /^\/__office\/document-previews\/[A-Za-z0-9_-]{43}(?:\/pages\/(?:[1-9]|[1-9]\d|100))?$/u.test(url.pathname);
    if (url.origin !== 'https://office.internal' || url.search || !allowedPath
      || !['GET', 'POST'].includes(request.method)
      || request.method === 'POST' && url.pathname !== '/__office/document-previews') {
      return new Response('Document preview route not found', { status: 404 });
    }
    await this.record();
    if (this.stopping || this.deleting || this.maintenanceOperations) return new Response('Workspace is stopping', { status: 409 });
    await this.launch();
    return this.containerFetch(request, 8080);
  }
  async calendarRequest(request: Request): Promise<Response> {
    await this.record();
    // Source visibility and write access are selected here, on the trusted server side.
    return handleMockCalendarRequest(request, this.ctx.storage, DEFAULT_MOCK_CALENDAR_PRESET);
  }
  private async todoReceiptUnavailable(): Promise<boolean> {
    if (this.deleting || this.deletionCleanup) return true;
    const [deleted, pending] = await Promise.all([this.ctx.storage.get('deleted'), this.ctx.storage.get('deletionPending')]);
    return Boolean(deleted || pending || this.deleting || this.deletionCleanup);
  }
  /** Serialize scheduling with cleanup, and keep a write fence until its
   * transaction settles so a wake-up cannot conclude before the write lands. */
  private ensureTodoReceiptMaintenance(): Promise<void> {
    const next = this.todoReceiptQueue.then(async () => {
      if (await this.todoReceiptUnavailable()) { await this.ctx.storage.delete(Workspace.todoMaintenanceKey); return; }
      await this.ctx.storage.put(Workspace.todoMaintenanceKey, true);
      if (await this.todoReceiptUnavailable()) { await this.ctx.storage.delete(Workspace.todoMaintenanceKey); return; }
      const schedules = await this.listSchedules('maintainTodoReceipts');
      if (!schedules.length) await this.schedule(24 * 60 * 60, 'maintainTodoReceipts');
      else {
        // A prior schedule may have been persisted even if setAlarm failed.
        // Re-arm it if no platform alarm exists or it would run too late.
        const alarm = typeof this.ctx.storage.getAlarm === 'function' ? await this.ctx.storage.getAlarm() : null;
        if (alarm === null || alarm > schedules[0]!.time * 1000) await this.scheduleNextAlarm();
      }
      if (await this.todoReceiptUnavailable()) { this.deleteSchedules('maintainTodoReceipts'); await this.ctx.storage.delete(Workspace.todoMaintenanceKey); }
    });
    this.todoReceiptQueue = next.catch(() => {});
    return next;
  }
  private async withTodoReceiptMaintenance<T>(operation: () => Promise<T>): Promise<T> {
    this.todoReceiptWrites += 1;
    try { await this.ensureTodoReceiptMaintenance(); return await operation(); }
    finally { this.todoReceiptWrites -= 1; }
  }
  /** Reclaim one bounded page without starting the workspace container. */
  async maintainTodoReceipts(): Promise<void> {
    const next = this.todoReceiptQueue.then(async () => {
      this.deleteSchedules('maintainTodoReceipts');
      if (await this.todoReceiptUnavailable()) { await this.ctx.storage.delete(Workspace.todoMaintenanceKey); return; }
      try {
        if (this.todoReceiptWrites > 0) { await this.schedule(60, 'maintainTodoReceipts'); return; }
        const result = this.store.todoTransaction(records => pruneExpiredTodoReceipts(records));
        if (await this.todoReceiptUnavailable()) return;
        if (result.more) await this.schedule(1, 'maintainTodoReceipts');
        else if (result.retained || this.todoReceiptWrites > 0) await this.schedule(24 * 60 * 60, 'maintainTodoReceipts');
        else await this.ctx.storage.delete(Workspace.todoMaintenanceKey);
      } catch (error) {
        if (!await this.todoReceiptUnavailable()) await this.schedule(60, 'maintainTodoReceipts');
        throw error;
      }
    });
    this.todoReceiptQueue = next.catch(() => {});
    return next;
  }
  async alarm(alarmProps?: Parameters<Container<Env>['alarm']>[0]): Promise<void> {
    await super.alarm(alarmProps);
    if (await this.ctx.storage.get(Workspace.todoMaintenanceKey)) await this.ensureTodoReceiptMaintenance();
  }
  /** Read a small independent history page; never advance the native chat window. */
  async todoMessagePage(sessionId: string, before?: number): Promise<Response> {
    await this.record();
    if (this.stopping || this.deleting || this.maintenanceOperations) return new Response('Workspace is unavailable', { status: 409 });
    try {
      const page = this.store.todoMessageEvents(sessionId, before);
      return Response.json({ messages: page.events.flatMap(event => { const item = todoCaptureMessage(event); return item ? [item] : []; }), nextBefore: page.nextBefore }, { headers: { 'cache-control': 'private, no-store' } });
    } catch { return Response.json({ error: 'Conversation is unavailable.' }, { status: 404, headers: { 'cache-control': 'private, no-store' } }); }
  }
  private todoRunFence(sessionId: string): TodoRunFence {
    return { runtime: this.todoRunVersion, session: this.todoSessionVersions.get(sessionId) ?? 0 };
  }
  private todoRunFenceMatches(sessionId: string, fence: TodoRunFence): boolean {
    return fence.runtime === this.todoRunVersion && fence.session === (this.todoSessionVersions.get(sessionId) ?? 0);
  }
  private advanceTodoSession(sessionId: string): void {
    this.todoSessionVersions.set(sessionId, (this.todoSessionVersions.get(sessionId) ?? 0) + 1);
  }
  private invalidateTodoRuns(): void {
    this.todoRunVersion += 1;
    this.todoSessionVersions.clear();
  }
  async todoRequest(request: Request, actor?: TodoActor, runVersion?: TodoRunFence, verifiedSources: TodoSource[] = []): Promise<Response> {
    const workspace = await this.record();
    if (this.stopping || this.deleting || this.maintenanceOperations) return new Response('Workspace is unavailable', { status: 409 });
    const dispatch = async (): Promise<Response> => {
    if (this.stopping || this.maintenanceOperations || await this.todoReceiptUnavailable()) return new Response('Workspace is unavailable', { status: 409 });
    const path = new URL(request.url).pathname;
    const proactiveWrite = path === '/todo/proactive' && request.method === 'POST';
    const store = runVersion === undefined ? this.store : guardedTodoStore(this.store,
      () => Boolean(actor && this.todoRunFenceMatches(actor.sessionId, runVersion)) && !this.stopping && !this.deleting && (!proactiveWrite || Boolean(actor?.callId && actor.rootCallId && actor.turnStartSeq !== undefined && this.store.attestTodoCall(actor.sessionId, actor.turnStartSeq, actor.callId, actor.rootCallId))));
    if (path === '/todo/preferences' || path === '/todo/proactive' || path === '/todo/proactive/recent' || /^\/todo\/proactive\/[0-9a-f-]+\/undo$/iu.test(path)) return handleTodoProactiveRequest(request, store, actor);
    const currentConversation = /^\/todo\/tasks\/([0-9a-f-]+)\/current-conversation$/iu.exec(path);
    if (currentConversation?.[1] && request.method === 'POST') {
      if (!actor) return new Response('A live conversation is required', { status: 403 });
      try {
        const input = z.object({ requestId: z.uuid(), expectedRevision: z.number().int().positive() }).strict().parse(JSON.parse(new TextDecoder().decode(await boundedBody(request, 4096))) as unknown);
        const link = new Request(request.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...input, sessionId: actor.rootSessionId }) });
        return await handleTodoConversationRequest(link, store, currentConversation[1]);
      } catch { return new Response('Invalid conversation link', { status: 400 }); }
    }
    const conversation = /^\/todo\/tasks\/([0-9a-f-]+)\/conversations$/iu.exec(path);
    if (conversation?.[1] && request.method === 'POST') {
      if (actor) return new Response('Use the active conversation', { status: 403 });
      return handleTodoConversationRequest(request, store, conversation[1]);
    }
    const reservation = /^\/todo\/tasks\/([0-9a-f-]+)\/conversations\/reserve$/iu.exec(path);
    if (reservation?.[1] && request.method === 'POST' && !actor) return handleTodoConversationReservation(request, store, reservation[1]);
    const reservationCancel = /^\/todo\/tasks\/([0-9a-f-]+)\/conversations\/reserve\/cancel$/iu.exec(path);
    if (reservationCancel?.[1] && request.method === 'POST' && !actor) return handleTodoConversationReservationCancel(request, store, reservationCancel[1]);
    const unlink = /^\/todo\/tasks\/([0-9a-f-]+)\/conversations\/([0-9a-f-]+)\/unlink$/iu.exec(path);
    if (unlink?.[1] && unlink[2] && request.method === 'POST' && !actor) return handleTodoConversationUnlink(request, store, unlink[1], unlink[2]);
    return handleTodoRequest(request, store, sources => validateTodoSources(this.env, { userId: workspace.user_id, organisationId: workspace.organisation_id }, sources, source => {
      if (!actor && source.type === 'email' && verifiedSources.some(item => item.type === source.type && item.id === source.id && item.parentId === source.parentId)) return Promise.resolve(true);
      if (actor && source.type === 'email' && source.parentId?.startsWith('shared:')) return this.validateRuntimeTodoSharedEmail(workspace, actor, source, runVersion);
      return resolveTodoWorkspaceSource(source, {
      calendarRequest: input => this.calendarRequest(input), artifact: id => this.artifact(id), store: this.store,
      });
    }));
    };
    return ['GET', 'HEAD'].includes(request.method) ? dispatch() : this.withTodoReceiptMaintenance(dispatch);
  }
  private async validateRuntimeTodoSharedEmail(workspace: WorkspaceRecord, actor: TodoActor, source: TodoSource, runVersion: TodoRunFence | undefined): Promise<boolean> {
    const promptId = this.store.currentTurnPromptId(actor.rootSessionId);
    if (!promptId || !source.parentId?.startsWith('shared:')) return false;
    const grantKey = `prompt-grant:${await hash(`${actor.rootSessionId}\u0000${promptId}`)}`;
    const raw = this.store.todoTransaction(records => records.get(grantKey));
    if (!raw) return false;
    if (todoReceiptState(raw, TODO_PROMPT_GRANT_RETENTION) !== 'live') return false;
    const binding = z.object({ sessionId: z.string().max(256), sessionHash: z.string().regex(/^[A-Za-z0-9_-]{43}$/), workspaceGrantHash: z.string().regex(/^[A-Za-z0-9_-]{43}$/), createdAt: z.number() }).strict().safeParse(JSON.parse(raw) as unknown);
    if (!binding.success || binding.data.sessionId !== actor.rootSessionId) return false;
    const { sessionHash, workspaceGrantHash } = binding.data;
    if (!await this.browserAuthorised(sessionHash, workspaceGrantHash) || runVersion === undefined || !this.todoRunFenceMatches(actor.sessionId, runVersion) || this.stopping || this.deleting
      || this.store.currentTurnPromptId(actor.rootSessionId) !== promptId) return false;
    await validateRuntimeSharedTodoEmail(this.env, { userId: workspace.user_id, organisationId: workspace.organisation_id, sessionHash, email: '', name: '' }, source.parentId.slice('shared:'.length), source.id);
    const stillAuthorised = await this.browserAuthorised(sessionHash, workspaceGrantHash);
    return stillAuthorised && this.todoRunFenceMatches(actor.sessionId, runVersion) && !this.stopping && !this.deleting && this.store.currentTurnPromptId(actor.rootSessionId) === promptId;
  }
  async deleteArtifact(id: string, version: number): Promise<boolean> {
    return this.withMaintenance(async () => {
      await this.record();
      const row = this.ctx.storage.sql.exec<ArtifactHead>('SELECT *,rowid AS version FROM office_artifacts WHERE id=? AND status=?', id, 'ready').toArray()[0];
      if (!row || row.kind !== 'generated' || row.version !== version) return false;
      const beforeStop = this.currentArtifact(row.filename);
      if (!beforeStop || beforeStop.id !== id || beforeStop.version !== version) return false;
      await this.stopWorkspace();
      const current = this.currentArtifact(row.filename);
      if (!current || current.kind !== 'generated' || current.id !== id || current.version !== version) return false;
      this.ctx.storage.sql.exec('UPDATE office_artifacts SET status=? WHERE filename=?', 'deleted', row.filename);
      await this.purgeDeleted();
      return true;
    });
  }
  async deleteHistory(id: string) {
    return this.withMaintenance(async () => {
      // Repeated or forged deletes must remain a cheap idempotent no-op. A
      // failed archive deletion keeps the local session, so this fence still
      // permits the retry path that completes a partial deletion.
      if (!this.store.session(id)) return;
      await this.record(); await this.stopWorkspace();
      const archive = await this.traces();
      await this.scheduleTraceDrain();
      await archive.deleteSession(id);
      const draftKey = `valuation-draft-session:${id}`;
      await this.ctx.storage.transaction(async tx => {
        const valuationId = await tx.get<string>(draftKey);
        if (valuationId) {
          const key = `valuation-draft:${valuationId}`;
          if ((await tx.get<{ sessionId: string }>(key))?.sessionId === id) await tx.delete(key);
          await tx.delete(draftKey);
        }
        const handoffKey = 'valuation-enquiry-handoffs';
        const handoffs = await tx.get<Array<{ token: string; sessionId: string; expiresAt: number }>>(handoffKey);
        if (handoffs?.some(handoff => handoff.sessionId === id)) {
          const retained = handoffs.filter(handoff => handoff.sessionId !== id);
          if (retained.length) await tx.put(handoffKey, retained);
          else await tx.delete(handoffKey);
        }
      });
      deleteTodoSessionReferences(this.store, id);
      this.store.deleteSession(id);
      await this.reconcileScheduleWake();
      // Mark-and-sweep inside one synchronous transaction keeps the scan
      // atomic without retaining every workspace digest in Durable Object
      // memory. SQL writes are rolled back if a malformed historical event
      // interrupts the scan, so ready attachments never become stranded in
      // the transient marker state.
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          "UPDATE office_artifacts SET status='retention-scan' WHERE kind='attachment' AND status='ready'",
        );
        let eventRowId = 0;
        while (true) {
          const rows = this.ctx.storage.sql.exec<{ row_id: number; event: string }>(
            'SELECT rowid AS row_id,event FROM office_events WHERE rowid>? ORDER BY rowid LIMIT 16', eventRowId,
          ).toArray();
          if (!rows.length) break;
          for (const row of rows) {
            const event = JSON.parse(row.event) as unknown;
            for (const digest of attachmentDigestsInEvent(event)) {
              this.ctx.storage.sql.exec(
                "UPDATE office_artifacts SET status='ready' WHERE kind='attachment' AND status='retention-scan' AND digest=?",
                digest,
              );
            }
          }
          eventRowId = rows[rows.length - 1]!.row_id;
        }
        this.ctx.storage.sql.exec(
          "UPDATE office_artifacts SET status='deleted' WHERE kind='attachment' AND status='retention-scan'",
        );
      });
      await this.purgeDeleted();
    });
  }
  private withMaintenance<T>(operation: () => Promise<T>): Promise<T> {
    this.maintenanceOperations += 1;
    const result = this.maintenanceTail.then(operation, operation);
    this.maintenanceTail = result.then(() => undefined, () => undefined);
    return result.finally(() => { this.maintenanceOperations -= 1; });
  }
  async deleteWorkspace(workspaceId: string) {
    return this.withMaintenance(() => this.deleteWorkspaceUnderMaintenance(workspaceId));
  }
  private async deleteWorkspaceUnderMaintenance(workspaceId: string) {
    if (!/^[a-f0-9]{32}$/.test(workspaceId)) throw new Error('Invalid workspace');
    const current = await this.ctx.storage.get<string>('workspaceId');
    if (current && current !== workspaceId) throw new Error('Workspace identity mismatch');
    if (!current) await this.ctx.storage.put('workspaceId', workspaceId);
    if (await this.ctx.storage.get('deletionComplete')) {
      await this.ctx.storage.delete('deletionPending');
      return;
    }
    const pending = await this.ctx.storage.get<{ workspaceId: string }>('deletionPending');
    if (pending && pending.workspaceId !== workspaceId) throw new Error('Workspace identity mismatch');
    if (!pending) {
      this.deleting = true;
      try {
        await this.record();
        await this.stopWorkspace();
      } catch (error) { this.deleting = false; throw error; }
      this.deletionCleanup = true;
      await this.ctx.storage.put('deletionPending', { workspaceId, requestedAt: now() });
    } else {
      this.deleting = true;
      this.deletionCleanup = true;
    }
    await this.completeWorkspaceDeletion(workspaceId);
  }
  async resumeWorkspaceDeletion(): Promise<boolean> {
    return this.withMaintenance(() => this.resumeWorkspaceDeletionUnderMaintenance());
  }
  private async resumeWorkspaceDeletionUnderMaintenance(): Promise<boolean> {
    if (await this.ctx.storage.get('deletionComplete')) {
      // A crash may occur between these two final durable writes. Do not redo
      // completed R2/local cleanup merely because the intent still exists.
      await this.ctx.storage.delete('deletionPending');
      return false;
    }
    const pending = await this.ctx.storage.get<{ workspaceId?: unknown }>('deletionPending');
    if (!pending) return false;
    if (typeof pending.workspaceId !== 'string' || !/^[a-f0-9]{32}$/.test(pending.workspaceId)) throw new Error('Invalid workspace deletion state');
    this.deleting = true;
    this.deletionCleanup = true;
    await this.completeWorkspaceDeletion(pending.workspaceId);
    return true;
  }
  private async completeWorkspaceDeletion(workspaceId: string): Promise<void> {
    // The intent is persisted only after stopWorkspace has completed its save
    // barrier and cleared the runtime epoch.
    this.deleteSchedules('wakeScheduledTask');
    this.deleteSchedules('drainTraceArchive');
    this.deleteSchedules('maintainTodoReceipts');
    await this.ctx.storage.delete(Workspace.todoMaintenanceKey);
    const owner = await this.env.DB.prepare('SELECT organisation_id FROM workspaces WHERE id=?').bind(workspaceId).first<{ organisation_id: string }>();
    if (!owner) throw new Error('Workspace deletion owner is unavailable');
    const archive = this.traceArchive ?? new TraceArchive(this.ctx.storage, this.env.TRACE_ARCHIVE, { organisationId: owner.organisation_id, workspaceId });
    await archive.deleteAll();
    for (const prefix of ['valuation-draft:', 'valuation-draft-session:']) {
      while (true) {
        const entries = await this.ctx.storage.list({ prefix, limit: 100 });
        if (!entries.size) break;
        await Promise.all([...entries.keys()].map(key => this.ctx.storage.delete(key)));
      }
    }
    await this.ctx.storage.delete('valuation-enquiry-handoffs');
    await Promise.allSettled([...this.artifactWrites.values()]);
    this.ctx.storage.sql.exec("UPDATE office_artifacts SET status='deleted' WHERE status<>'purged'");
    await this.purgeDeleted();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM office_events');
      this.ctx.storage.sql.exec('DELETE FROM office_prompt_receipts');
      this.ctx.storage.sql.exec('DELETE FROM office_sessions');
      this.ctx.storage.sql.exec('DELETE FROM office_records');
      this.ctx.storage.sql.exec('DELETE FROM office_units');
      this.ctx.storage.sql.exec('DELETE FROM office_tombstones');
      this.ctx.storage.sql.exec('DELETE FROM office_metadata_quota');
      this.ctx.storage.sql.exec('DELETE FROM office_artifacts');
    });
    // Keep the D1 row addressable until every local and R2 deletion succeeds,
    // allowing this exact Durable Object to be resumed by the scheduled sweep.
    await this.env.DB.prepare('UPDATE workspaces SET deleted_at=COALESCE(deleted_at,?) WHERE id=?').bind(now(), workspaceId).run();
    await this.ctx.storage.delete(MOCK_CALENDAR_STORAGE_KEY);
    await this.ctx.storage.put('deleted', true);
    await this.ctx.storage.put('deletionComplete', true);
    await this.ctx.storage.delete('deletionPending');
  }
  async purgeDeleted() {
    this.ctx.storage.sql.exec("UPDATE office_artifacts SET status='removed' WHERE status='pending' AND created_at<?",now()-3600);
    for (const row of this.ctx.storage.sql.exec<Artifact>("SELECT * FROM office_artifacts WHERE status IN ('deleted','removed')").toArray()) {
      await this.purgeArtifact(row);
    }
  }
  private async purgeArtifact(row: Artifact): Promise<void> {
    await this.env.FILES.delete(row.key);
    if (row.status === 'removed') this.ctx.storage.sql.exec("DELETE FROM office_artifacts WHERE id=? AND status='removed'", row.id);
    else this.ctx.storage.sql.exec("UPDATE office_artifacts SET status='purged' WHERE id=? AND status='deleted'", row.id);
  }
  async runtimeRequest(request: Request, epoch: string): Promise<Response> {
    if (!epoch || epoch !== await this.ctx.storage.get('epoch')) return new Response('Stale runtime', { status: 403 });
    const workspace = await this.record();
    const url = new URL(request.url); const path = url.pathname;
    if (path.startsWith('/email-demo/')) {
      if (!await this.runtimeAuthorised(epoch)) return new Response('Workspace access is unavailable', { status: 403 });
      if (this.stopping) return new Response('Workspace is stopping', { status: 409 });
      this.renewActivityTimeout();
      return estateDemoMail(request);
    }
    if (path === '/calendar-mock' || path.startsWith('/calendar-mock/')) {
      if (!await this.runtimeAuthorised(epoch)) return new Response('Workspace access is unavailable', { status: 403 });
      if (this.stopping) return new Response('Workspace is stopping', { status: 409 });
      this.renewActivityTimeout();
      return this.calendarRequest(request);
    }
    if (path === '/todo' || path.startsWith('/todo/')) {
      if (!await this.runtimeAuthorised(epoch)) return new Response('Workspace access is unavailable', { status: 403 });
      const sessionId = request.headers.get('x-office-session-id');
      if (!sessionId) return new Response('To-Do tools require an active conversation', { status: 403 });
      const runVersion = this.todoRunFence(sessionId);
      try { await this.activePropertySessionContext(sessionId); }
      catch { return new Response('To-Do tools require an active conversation', { status: 403 }); }
      const active = await this.ctx.storage.get<{ sessionId: string; scheduled?: boolean }>('run');
      if (!active) return new Response('To-Do tools require an active conversation', { status: 403 });
      if (path === '/todo/proactive' && request.method === 'POST' && active.scheduled !== false) {
        return new Response('Proactive To-Do changes require an interactive conversation', { status: 403 });
      }
      let provenance: Pick<TodoActor, 'callId' | 'rootCallId' | 'turnStartSeq'> = {};
      if (path === '/todo/proactive' && request.method === 'POST') {
        const callId = request.headers.get('x-office-todo-call-id');
        const rootCallId = request.headers.get('x-office-todo-root-call-id');
        const start = request.headers.get('x-office-todo-turn-start');
        if (!callId || callId.length > 256 || !rootCallId || rootCallId.length > 256 || !start || !/^(?:0|[1-9]\d*)$/u.test(start)) return new Response('A live conversation tool call is required', { status: 403 });
        const turnStartSeq = Number(start);
        if (!Number.isSafeInteger(turnStartSeq) || !this.store.attestTodoCall(sessionId, turnStartSeq, callId, rootCallId)) return new Response('A live conversation tool call is required', { status: 403 });
        provenance = { callId, rootCallId, turnStartSeq };
      }
      if (!this.todoRunFenceMatches(sessionId, runVersion)) return new Response('To-Do run lease expired', { status: 403 });
      return this.todoRequest(request, { sessionId, rootSessionId: active.sessionId, ...provenance }, runVersion);
    }
    if (this.stopping && (path === '/run/start' || path.startsWith('/mcp/') || path.startsWith('/estate-agents/') || path.startsWith('/crm/v1/') || path.endsWith('/messages'))) return new Response('Workspace is stopping', { status: 409 });
    // Actual task activity keeps the runtime alive; account status polling does not.
    if (path === '/run/start' || path.startsWith('/mcp/') || path.startsWith('/estate-agents/') || path.startsWith('/crm/v1/') || path.endsWith('/messages')) this.renewActivityTimeout();
    if (path.startsWith('/mcp/')) return handleMcp(request, this.env, workspace, z.enum(['google', 'microsoft']).parse(path.slice(5)), epoch, () => this.runtimeAuthorised(epoch));
    if (path.startsWith('/estate-agents/')) {
      if (!path.startsWith('/estate-agents/valuations/properties')) return handleEstateRuntimeRequest(request,this.env,workspace);
      const claimedSessionId=request.headers.get('x-office-session-id');
      if(!claimedSessionId)return Response.json({error:'Valuation property tools require the active private conversation.'},{status:403});
      try{
        const binding=await this.activePropertySessionContext(claimedSessionId);
        return await handleEstateRuntimeRequest(request,this.env,workspace,{sessionId:claimedSessionId,binding});
      }catch{return Response.json({error:'Valuation property tools require the active private conversation.'},{status:403});}
    }
    if (path.startsWith('/crm/v1/')) {
      if (request.method === 'GET') return handleCrmRuntimeRequest(request, this.env, workspace);
      const claimedSessionId = request.headers.get('x-office-session-id');
      if (!claimedSessionId) return Response.json({ error: 'CRM tools require the active private conversation.' }, { status: 403 });
      try {
        const binding = await this.activePropertySessionContext(claimedSessionId);
        return await handleCrmRuntimeRequest(request, this.env, workspace, { sessionId: claimedSessionId, binding });
      } catch {
        return Response.json({ error: 'CRM tools require the active private conversation.' }, { status: 403 });
      }
    }
    if (path === '/models') return Response.json({ data: [{ id: this.env.DEEPSEEK_MODEL, object: 'model' }] });
    if (path === '/anthropic/v1/messages' || path === '/anthropic/messages') return this.modelRequest(request, workspace, epoch);
    if (path === '/files' && request.method === 'GET') return Response.json(this.listArtifacts());
    if (path === '/files' && request.method === 'POST') {
      const bytes = await boundedBody(request, integerLimit(this.env.MAX_FILE_BYTES, 52428800, 52428800));
      const requestedKind = request.headers.get('x-file-kind');
      const kind = requestedKind === 'attachment' || requestedKind === 'visualization' ? requestedKind : 'generated';
      return Response.json(await this.putArtifact(decodeURIComponent(request.headers.get('x-filename') ?? ''), bytes, request.headers.get('content-type') ?? 'application/octet-stream', kind,epoch));
    }
    if (path.startsWith('/files/') && request.method === 'GET') return this.artifact(path.slice(7));
    if (path.startsWith('/files/') && request.method === 'DELETE') return this.removeRuntimeArtifact(path.slice(7), request.headers.get('x-file-version'), epoch);
    const body: unknown = request.method === 'POST' ? JSON.parse(new TextDecoder().decode(await boundedBody(request, 4 * 1024 * 1024))) : {};
    if(epoch!==await this.ctx.storage.get('epoch'))return new Response('Stale runtime',{status:403});
    if (path === '/run/start') {
      const { sessionId, scheduled } = z.object({ sessionId: z.string(), scheduled: z.boolean().optional() }).parse(body);
      if (this.bindingSessions.has(sessionId)) return Response.json({ error: 'This conversation is being linked to a property.' }, { status: 409 });
      const result = await this.ctx.storage.transaction(async tx => {
        if (epoch !== await tx.get('epoch') || this.stopping) return { status: 403, error: 'Runtime is no longer active' };
        if (this.bindingSessions.has(sessionId)) return { status: 409, error: 'This conversation is being linked to a property.' };
        const current = await tx.get<{ sessionId: string; startedAt: number; scheduled?: boolean }>('run');
        if (current && current.sessionId !== sessionId) {
          try { this.store.activeSessionBinding(current.sessionId, sessionId); }
          catch { return { status: 409, error: 'Another task is running. Stop it or wait for it to finish.' }; }
        }
        if (!current) {
          try { this.store.activeSessionBinding(sessionId, sessionId); }
          catch { return { status: 409, error: 'A delegated task requires its parent conversation to be active.' }; }
        }
        if (current && now() - current.startedAt > integerLimit(this.env.MAX_RUN_SECONDS, 900, 86400)) return { status: 429, error: 'Task time limit reached' };
        if (!current) this.invalidateTodoRuns();
        this.advanceTodoSession(sessionId);
        if (!current) await tx.put('run', { sessionId, startedAt: now(), scheduled: scheduled !== false });
        else if (scheduled === true && current.scheduled !== true) await tx.put('run', { ...current, scheduled: true });
        return null;
      });
      if (result) return Response.json({ error: result.error }, { status: result.status });
      return Response.json({ ok: true });
    }
    if (path === '/run/end') {
      const { sessionId } = z.object({ sessionId: z.string() }).parse(body);
      await this.ctx.storage.transaction(async tx => {
        if (epoch !== await tx.get('epoch')) return;
        const run = await tx.get<{ sessionId: string }>('run');
        if (!run) return;
        if (run.sessionId === sessionId) {
          this.invalidateTodoRuns();
          await tx.delete('run');
          return;
        }
        try { this.store.activeSessionBinding(run.sessionId, sessionId); }
        catch { return; }
        this.advanceTodoSession(sessionId);
      });
      return Response.json({ ok: true });
    }
    if (path === '/result-refs/present' && request.method === 'POST') {
      const input = z.object({
        sessionId: z.string().min(1).max(256),
        event: z.unknown(),
        artifacts: z.array(z.unknown()).min(1).max(8),
      }).strict().parse(body);
      if (this.bindingSessions.has(input.sessionId)) {
        return Response.json({ error: 'This conversation is being linked to a property.' }, { status: 409 });
      }
      await this.prepareTrace(input.sessionId);
      await this.scheduleTraceDrain();
      const result = await this.ctx.storage.transaction(async tx => {
        const [active, currentEpoch] = await Promise.all([
          tx.get<{ sessionId: string }>('run'), tx.get<string>('epoch'),
        ]);
        if (!active || currentEpoch !== epoch || this.stopping) throw new Error('There is no active workspace task.');
        return this.store.presentPropertyResults(active.sessionId, input.sessionId, input.event, input.artifacts);
      }).catch((error: unknown) => error);
      if (result instanceof Error) {
        return Response.json({ error: result.message || 'Exact result presentation failed.' }, { status: 409 });
      }
      return Response.json({ results: result });
    }
    if (path === '/sessions' && request.method === 'GET') return Response.json(this.store.listSessions());
    if (path === '/sessions' && request.method === 'POST') return Response.json(this.store.createSession(body));
    if (path === '/prompt-receipts/claim' && request.method === 'POST') {
      const sessionId = z.object({ sessionId: z.string() }).parse(body).sessionId;
      if (this.bindingSessions.has(sessionId)) return Response.json({ error: 'This conversation is being linked to a property.' }, { status: 409 });
      return Response.json(this.store.claimPrompt(body));
    }
    if (path === '/prompt-receipts/complete' && request.method === 'POST') return Response.json(this.store.completePrompt(body));
    if (path === '/prompt-receipts/release' && request.method === 'POST') return Response.json(this.store.releasePrompt(body));
    const match = /^\/sessions\/([^/]+)(?:\/(events|append))?$/.exec(path);
    if (match) {
      const id = decodeURIComponent(match[1]!);
      if (request.method === 'GET') return Response.json(match[2] === 'events' ? this.store.readEvents(id, Number(url.searchParams.get('offset') ?? 0), Number(url.searchParams.get('limit') ?? 1000)) : this.store.session(id));
      if (request.method === 'POST' && match[2] === 'append') {
        if (this.bindingSessions.has(id)) return Response.json({ error: 'This conversation is being linked to a property.' }, { status: 409 });
        await this.prepareTrace(id);
        await this.scheduleTraceDrain();
        // Trace setup can yield across shutdown or replacement. Old runtime
        // suffixes must not enter the log after its epoch has been fenced.
        if (epoch !== await this.ctx.storage.get('epoch')) return new Response('Stale runtime', { status: 403 });
        if (this.bindingSessions.has(id)) return Response.json({ error: 'This conversation is being linked to a property.' }, { status: 409 });
        const result = this.store.append(id, body);
        if (this.env.TRACE_ARCHIVE && Array.isArray(body) && (JSON.stringify(body).length >= 1024 * 1024 || body.some(isTurnEndEvent))) {
          this.ctx.waitUntil(this.drainTraceArchive());
        }
        return Response.json(result);
      }
    }
    const propertyBinding = /^\/sessions\/([^/]+)\/property-binding$/.exec(path);
    if (propertyBinding) {
      if (request.method !== 'GET') return new Response('Property bindings are created by the authenticated Office gateway.', { status: 403 });
      return Response.json(this.store.sessionBinding(decodeURIComponent(propertyBinding[1]!)));
    }
    if (path === '/units/open' && request.method === 'POST') {
      if (z.looseObject({ name: z.string() }).safeParse(body).data?.name === 'todo') return new Response('Reserved storage unit', { status: 403 });
      const result = this.store.openUnit(body);
      if (z.looseObject({ name: z.string() }).safeParse(body).data?.name === 'schedule') await this.reconcileScheduleWake();
      return Response.json(result);
    }
    const unit = /^\/units\/([a-z][a-z0-9_]*)$/.exec(path);
    if (unit) {
      if (unit[1] === 'todo') return new Response('Reserved storage unit', { status: 403 });
      const result = request.method === 'GET' ? this.store.loadUnit(unit[1]!) : this.store.mutateUnit(unit[1]!, body);
      if (request.method !== 'GET' && unit[1] === 'schedule') await this.reconcileScheduleWake();
      return Response.json(result);
    }
    return new Response('Operation is not permitted', { status: 403 });
  }
  private async runtimeAuthorised(epoch: string): Promise<boolean> {
    if (this.stopping || epoch !== await this.ctx.storage.get('epoch')) return false;
    try { await this.record(); }
    catch { return false; }
    return !this.stopping && epoch === await this.ctx.storage.get('epoch');
  }
  private async modelRequest(request: Request, workspace: WorkspaceRecord, epoch: string): Promise<Response> {
    const connection = modelConnection(this.env);
    if (request.method !== 'POST' || !connection) return new Response('Model is not configured', { status: 503 });
    const claimedSessionId = request.headers.get('x-deepseek-harness-session-id');
    if (!claimedSessionId) return new Response('Model requests require the active private conversation', { status: 403 });
    let binding: PropertySessionBinding | null;
    try { binding = await this.activePropertySessionContext(claimedSessionId); }
    catch { return new Response('Model requests require the active private conversation', { status: 403 }); }
    if (epoch !== await this.ctx.storage.get('epoch') || this.stopping) return new Response('Stale runtime', { status: 403 });
    let currentPropertyWork;
    // Admission still requires the root's live lease. This specialist only
    // needs public research criteria, so do not append the parent's CRM data.
    if (binding && !isValuationComparableSession(this.store.session(claimedSessionId)?.header)) {
      try { currentPropertyWork = await currentPropertyWorkModelContext(this.env, workspace, binding, request.signal); }
      catch (error) {
        const status = error instanceof CurrentPropertyWorkUnavailable ? error.status : 503;
        return new Response('The current CRM property context is unavailable', { status });
      }
    }
    const parsed = modelRequestBody(JSON.parse(new TextDecoder().decode(await boundedBody(request, 4 * 1024 * 1024))), this.env, connection);
    const body = currentPropertyWork ? withPropertyWorkContext(parsed, currentPropertyWork) : parsed;
    if (epoch !== await this.ctx.storage.get('epoch') || this.stopping) return new Response('Stale runtime', { status: 403 });
    const diagnosticId = crypto.randomUUID();
    const trace = await this.prepareTrace(claimedSessionId);
    await this.scheduleTraceDrain();
    let pendingEvents = 0;
    let boundaryFailures = 0;
    if (this.env.TRACE_ARCHIVE) for (const session of this.store.listSessions()) {
      try {
        const boundary = await trace.archiveBoundary(session.header.id);
        if (boundary.archivedThrough === undefined || boundary.deleted) continue;
        if (boundary.archivedThrough > session.eventCount) throw new Error('Trace archive boundary is ahead of local history');
        pendingEvents += this.ctx.storage.sql.exec<{ bytes: number }>('SELECT COALESCE(SUM(LENGTH(CAST(event AS BLOB))),0) AS bytes FROM office_events WHERE session_id=? AND seq>=?', session.header.id, boundary.archivedThrough).toArray()[0]!.bytes;
      } catch {
        // A corrupt session boundary must not block an unrelated request, but
        // it also must not make capacity admission optimistic. Count all local
        // events for this session until its trace state can be repaired.
        boundaryFailures += 1;
        pendingEvents += this.ctx.storage.sql.exec<{ bytes: number }>('SELECT COALESCE(SUM(LENGTH(CAST(event AS BLOB))),0) AS bytes FROM office_events WHERE session_id=?', session.header.id).toArray()[0]!.bytes;
      }
    }
    if (boundaryFailures) console.warn(JSON.stringify({ event: 'trace_archive_boundary_invalid', sessions: boundaryFailures }));
    await trace.assertCapacity(pendingEvents + new TextEncoder().encode(JSON.stringify(body)).length);
    if (!await consumeModelRequest(this.env, workspace.organisation_id)) return new Response('Daily model request limit reached', { status: 429 });
    await trace.captureRequest(claimedSessionId, { id: diagnosticId, turn: Number(request.headers.get('x-office-trace-turn')) || undefined, step: request.headers.has('x-office-trace-step') ? Number(request.headers.get('x-office-trace-step')) : undefined, attempt: Number(request.headers.get('x-office-trace-attempt')) || undefined, provider: connection.provider, model: String(body.model ?? ''), body, effective: { ...effectiveModelRequestSummary(body, connection), runtimeVersion: upstreamVersion.npmVersion, runtimeCommit: upstreamVersion.commit } });
    if (this.env.TRACE_ARCHIVE) this.ctx.waitUntil(trace.retryPending(claimedSessionId).catch(() => console.warn(JSON.stringify({ event: 'trace_request_upload_pending' }))));
    const effective = effectiveModelRequestSummary(body, connection);
    const rawSessionId = request.headers.get('x-deepseek-harness-session-id');
    const sessionRef = rawSessionId && rawSessionId.length <= 256 ? (await hash(rawSessionId)).slice(0, 22) : undefined;
    console.log(JSON.stringify({ event: 'model_request_effective', diagnosticId, sessionRef, effective }));
    const controller = new AbortController(); this.inflight.add(controller);
    const signal = AbortSignal.any([request.signal, controller.signal, AbortSignal.timeout(180000)]);
    const headers = new Headers({ 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' });
    if (connection.provider === 'openrouter') headers.set('Authorization', `Bearer ${connection.apiKey}`);
    else headers.set('x-api-key', connection.apiKey);
    // Header allowlist: browser cookies and runtime-supplied credentials never leave the gateway.
    const beta = request.headers.get('anthropic-beta'); if (beta && /^[a-zA-Z0-9,._-]{1,300}$/.test(beta)) headers.set('anthropic-beta', beta);
    const observed: { hostedToolSummary?: Extract<ModelStreamDiagnostic, { type: 'hosted_tool_summary' }>; citations?: number } = {};
    let terminalLogged = false;
    const logTerminal = (event: 'model_request_completed' | 'model_request_transport_finished' | 'model_request_incomplete' | 'model_request_malformed_tool_input' | 'model_request_cancelled' | 'model_request_provider_failed' | 'model_request_stream_failed', extra: Record<string, unknown> = {}) => {
      if (terminalLogged) return;
      terminalLogged = true;
      const status = event === 'model_request_completed' ? 'completed' : event === 'model_request_cancelled' ? 'cancelled' : event === 'model_request_transport_finished' ? 'interrupted' : 'failed';
      if (this.env.TRACE_ARCHIVE) this.ctx.waitUntil(trace.completeRequest(claimedSessionId, diagnosticId, { status, detail: { event, ...extra } }).catch(() => console.warn(JSON.stringify({ event: 'trace_terminal_save_failed', diagnosticId }))));
      const entry = { event, diagnosticId, sessionRef, effective, hostedToolSummary: observed.hostedToolSummary, citations: observed.citations, ...extra };
      if (event === 'model_request_completed' || event === 'model_request_transport_finished') console.log(JSON.stringify(entry)); else console.warn(JSON.stringify(entry));
    };
    const onDiagnostic = (diagnostic: Readonly<ModelStreamDiagnostic>) => {
      if (diagnostic.type === 'hosted_tool_summary') observed.hostedToolSummary = diagnostic;
      else if (diagnostic.type === 'citations_collected') observed.citations = diagnostic.count;
      else if (diagnostic.type === 'stream_completed') logTerminal('model_request_completed');
      else if (diagnostic.type === 'stream_malformed_tool_input') logTerminal('model_request_malformed_tool_input', { toolCalls: diagnostic.toolCalls });
      else if (diagnostic.type === 'stream_incomplete') logTerminal('model_request_incomplete', { hostedToolsStarted: diagnostic.hostedToolsStarted });
    };
    try {
      // Trace persistence and quota admission can yield while stop/revocation
      // fences this runtime. Register the abort controller before rechecking
      // authority so a concurrent stop also cancels a just-admitted dispatch.
      if (!await this.runtimeAuthorised(epoch) || signal.aborted) {
        this.inflight.delete(controller);
        logTerminal('model_request_cancelled', { reason: 'runtime_no_longer_active' });
        return new Response('Stale runtime', { status: 403 });
      }
      const upstream = await fetch(connection.endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'manual' });
      if (upstream.status >= 300 && upstream.status < 400) {
        this.inflight.delete(controller);
        try { await upstream.body?.cancel(); } catch { /* The provider may already have closed the redirected body. */ }
        logTerminal('model_request_provider_failed', { status: upstream.status });
        return new Response('Model provider returned an invalid response', { status: 502, headers: { 'cache-control': 'no-store' } });
      }
      if (!upstream.body) {
        this.inflight.delete(controller);
        logTerminal(upstream.ok ? 'model_request_incomplete' : 'model_request_provider_failed', { status: upstream.status, reason: 'empty_body' });
        return new Response(null, { status: upstream.status });
      }
      const isEventStream = upstream.ok && upstream.headers.get('content-type')?.toLowerCase().includes('text/event-stream');
      const shouldNormalise = connection.provider === 'openrouter' && isEventStream;
      const inspectedBody = shouldNormalise
        ? normaliseOpenRouterSse(byteStream(upstream.body), onDiagnostic, connection.upstreamModel)
        : isEventStream
          ? observeAnthropicSse(byteStream(upstream.body), onDiagnostic)
          : byteStream(upstream.body);
      const reader = inspectedBody.getReader();
      const stream = new ReadableStream({
        pull: async c => { try { const r = await reader.read(); if (r.done) { this.inflight.delete(controller); if (!terminalLogged) logTerminal(upstream.ok ? 'model_request_transport_finished' : 'model_request_provider_failed', { status: upstream.status, completionVerified: false }); c.close(); } else c.enqueue(r.value); } catch (e) { this.inflight.delete(controller); logTerminal('model_request_stream_failed', { category: e instanceof Error ? e.name : 'Unknown' }); c.error(e); } },
        cancel: async () => { controller.abort(); this.inflight.delete(controller); logTerminal('model_request_cancelled'); await reader.cancel(); },
      });
      return new Response(stream, { status: upstream.status, headers: {
        'content-type': upstream.headers.get('content-type') ?? 'text/event-stream',
        'cache-control': 'no-store',
        'x-dsh-model-diagnostic-id': diagnosticId,
        'x-dsh-model-provider': effective.provider,
        'x-dsh-model-upstream': encodeURIComponent(effective.upstreamModel),
        'x-dsh-hosted-tools': effective.hostedTools.join(','),
      } });
    } catch (error) { this.inflight.delete(controller); logTerminal('model_request_stream_failed', { category: error instanceof Error ? error.name : 'Unknown' }); throw error; }
  }
  // The Containers SDK registers handlers through an inherited static setter.
  // A static class field would shadow that setter and leave the registry empty.
  static { this.outboundHandlers = {
    office: async (request: Request, env: Env, context: { containerId: string; params?: unknown }) => {
      const params = z.object({ workspaceId: z.string().regex(/^[a-f0-9]{32}$/), epoch: z.string().min(20) }).parse(context.params);
      const stub = env.WORKSPACES.getByName(params.workspaceId);
      if (stub.id.toString() !== context.containerId) return new Response('Container identity mismatch', { status: 403 });
      try { return await stub.runtimeRequest(request, params.epoch); }
      catch { return Response.json({ error: 'Workspace operation failed. Reconnect or retry the task.' }, { status: 503 }); }
    },
  }; }
}
