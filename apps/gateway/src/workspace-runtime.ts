import { TraceArchive, traceAttachmentIdentity } from './trace-archive.js';
import { Container } from '@cloudflare/containers';
import { z } from 'zod';
import { deletedChatDraftResponse, savePrivateDraft, type PrivateDraftInput } from './drafts.js';
import type { Env, WorkspaceRecord } from './types.js';
import { WorkspaceStore, type PropertyResultReference, type PropertySessionBinding, type PropertySessionBindingInput } from './workspace-store.js';
import { boundedBody, integerLimit, now, randomToken, hash } from './security.js';
import { nextScheduleWakeAt, reconcileWorkspaceScheduleWake, todayScheduleItems } from './workspace-schedule.js';
import { isLiveVoiceIdentity } from './live-voice-identity.js';
import { nativePromptNamespace, nativeWorkspaceAccessActive, nativeWorkspaceAuthorised } from './native-prompt.js';
import { readNativeFileMetadata, readNativeFilePage, readPresentedFileLinks } from './workspace-native-files.js';
import { attachmentDigestsInEvent } from './workspace-attachments.js';
import { fenceWorkspaceTraceDrain, runWorkspaceTraceDrain, scheduleWorkspaceTraceDrain, scheduleWorkspaceTraceRetry, type WorkspaceTraceScheduleOwner } from './workspace-trace-schedule.js';
import { hasTodoReceipts, pruneExpiredTodoReceipts, todoReceiptCount, todoReceiptState, TODO_PROMPT_GRANT_RETENTION } from './todo-receipts.js';
import {
  type Artifact, type ArtifactHead, type SavedArtifact,
  type WorkspaceReadyFailure, WORKSPACE_INITIAL_READY_TIMEOUT_MS,
  WorkspaceAccessRevokedError, WorkspaceSaveIncompleteError, WorkspaceStartupTiming, WorkspaceUnavailableError,
  byteStream, classifyWorkspaceReadyFailure, recoverWorkspaceTraceSessions, sendWebSocketMessage,
} from './workspace-runtime-support.js';

type WorkspaceProxyAuthority =
  | { kind: 'browser'; sessionHash: string; workspaceGrantHash: string }
  | { kind: 'ios-conversation'; sessionHash: string; accessHash?: string; expectedWorkspaceId: string }
  | { kind: 'ios'; sessionHash: string; accessHash?: string };

const workspacePrewarmRequest = z.strictObject({ sessionHash: z.string(), accessHash: z.string().optional() });

export abstract class WorkspaceRuntime extends Container<Env> {
  // The container SDK consumes a callback even when it throws. Preserve an
  // independent durable intent so the outer alarm can recover a lost wake.
  protected static readonly todoMaintenanceKey = 'todoReceiptMaintenanceNeeded';
  defaultPort = 8080;
  sleepAfter = '30m';
  enableInternet = false;
  allowedHosts = ['office.internal'];
  protected store: WorkspaceStore;
  protected todoRunVersion = 0;
  protected todoSessionVersions = new Map<string, number>();
  protected starting?: Promise<void>;
  protected stopping?: Promise<void>;
  protected deleting = false;
  protected deletionCleanup = false;
  protected forceStopRequested = false;
  protected bootstrappingEpoch?: string;
  protected inflight = new Set<AbortController>();
  protected browserSockets = new Set<WebSocket>();
  protected browserStreams = new Set<() => void>();
  protected proxyRequests = 0;
  protected proxyDrainWaiters = new Set<() => void>();
  protected scheduleWakeQueue: Promise<void> = Promise.resolve();
  private armedScheduleWakeId?: string;
  protected todoReceiptQueue: Promise<void> = Promise.resolve();
  protected todoReceiptMaintenanceBootstrapped = false;
  protected todoReceiptWrites = 0;
  protected prewarmVersion = 0;
  protected artifactWrites = new Map<string, Promise<SavedArtifact>>();
  protected bindingSessions = new Set<string>();
  protected maintenanceTail: Promise<void> = Promise.resolve();
  protected maintenanceOperations = 0;
  private readonly chatDraftWrites = new Map<string, Promise<void>>();

  abstract listArtifacts(): Omit<ArtifactHead, 'key'>[];
  abstract purgeDeleted(): Promise<void>;
  protected abstract ensureTodoReceiptMaintenance(): Promise<void>;
  protected abstract invalidateTodoRuns(): void;
  protected abstract purgeArtifact(row: Artifact): Promise<void>;
  protected abstract todoReceiptUnavailable(): Promise<boolean>;
  protected abstract withTodoReceiptMaintenance<T>(operation: () => Promise<T>): Promise<T>;
  protected abstract nativeWorkspaceAuthorised(sessionHash: string, accessHash?: string): Promise<boolean>;
  protected abstract liveVoiceRequest(request: Request, sessionHash: string, workspaceGrantHash: string): Promise<Response>;
  constructor(ctx: ConstructorParameters<typeof Container<Env>>[0], env: Env) {
    super(ctx, env);
    this.store = new WorkspaceStore(ctx.storage);
  }
  protected traceArchive?: TraceArchive;
  protected traceArchiveOpening?: Promise<TraceArchive>;

  deletedChatDraftResources(ids: readonly string[]): string[] {
    return ids.filter(id => this.store.sessionWasDeleted(id));
  }

  async saveChatDraft(workspaceId: string, draftId: string, input: PrivateDraftInput): Promise<Response> {
    const conversationId = input.resourceId;
    if (input.kind !== 'chat' || !conversationId) throw new Error('Chat draft resource is required');
    if (!await this.ctx.storage.get('workspaceId')) await this.initialise(workspaceId);
    return this.withChatDraftWrite(conversationId, async () => {
      const workspace = await this.record();
      if (workspace.id !== workspaceId) throw new Error('Workspace identity mismatch');
      if (this.store.sessionWasDeleted(conversationId)) return deletedChatDraftResponse();
      return savePrivateDraft(this.env, { organisationId: workspace.organisation_id, userId: workspace.user_id }, draftId, input);
    });
  }

  protected async withChatDraftWrite<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.chatDraftWrites.get(id) ?? Promise.resolve()).then(operation);
    const tail = result.then(() => undefined, () => undefined);
    this.chatDraftWrites.set(id, tail);
    try { return await result; }
    finally { if (this.chatDraftWrites.get(id) === tail) this.chatDraftWrites.delete(id); }
  }
  protected async traces(): Promise<TraceArchive> {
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
  protected async prepareTrace(id: string) {
    const session = this.store.session(id);
    if (!session) throw new Error('Session not found');
    const archive = await this.traces();
    const start = session.header.isSeeded === true && id.startsWith('ios-') ? 0 : session.eventCount;
    await archive.prepare(id, start, session.header);
    return archive;
  }
  protected scheduleTraceDrain() { return scheduleWorkspaceTraceDrain(this as unknown as WorkspaceTraceScheduleOwner); }
  async drainTraceArchive(): Promise<Set<string>> {
    return runWorkspaceTraceDrain(this as unknown as WorkspaceTraceScheduleOwner, () => this.drainTraceArchiveOnce());
  }
  private async drainTraceArchiveOnce(): Promise<Set<string>> {
    const failedSessions = new Set<string>();
    if (await fenceWorkspaceTraceDrain(this as unknown as WorkspaceTraceScheduleOwner)) return failedSessions;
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
    if (await fenceWorkspaceTraceDrain(this as unknown as WorkspaceTraceScheduleOwner)) return failedSessions;
    console.warn(JSON.stringify({ event: 'trace_archive_retry_pending', failedSessions: failedSessions.size }));
    await scheduleWorkspaceTraceRetry(this as unknown as WorkspaceTraceScheduleOwner);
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
  protected async record(): Promise<WorkspaceRecord> {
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
    if (!current) await this.ctx.storage.put('workspaceId', id);
    await this.record();
    await this.reconcileScheduleWake();
    await this.scheduleTraceDrain();
    if (!this.todoReceiptMaintenanceBootstrapped) {
      if (this.store.todoTransaction(records => hasTodoReceipts(records))) await this.ensureTodoReceiptMaintenance();
      this.todoReceiptMaintenanceBootstrapped = true;
    }
  }

  /** Keep one Durable Object alarm aligned with the native Schedule store. */
  protected reconcileScheduleWake(overdueRetrySeconds = 1): Promise<void> {
    const reconciliation = this.scheduleWakeQueue.then(async () => {
      this.armedScheduleWakeId = await reconcileWorkspaceScheduleWake(
        this, this.ctx.storage, () => this.scheduledWakeAt(), this.armedScheduleWakeId, overdueRetrySeconds,
      );
    });
    // Durable Object requests can interleave at the SDK schedule() await. Keep
    // delete + replace ordered so concurrent Schedule writes cannot leave two
    // wake callbacks armed for one workspace.
    this.scheduleWakeQueue = reconciliation.catch(() => {});
    return reconciliation;
  }
  protected scheduledWakeAt(): number | undefined {
    if (this.deletionCleanup) return undefined;
    try { return nextScheduleWakeAt(this.store.loadUnit('schedule')); }
    catch { return undefined; } // Schedule has not opened its durable unit yet.
  }

  /** Cloudflare alarm callback: start the Host so its native scheduler can deliver. */
  async wakeScheduledTask(_payload?: { scheduledAt?: string }): Promise<void> {
    this.armedScheduleWakeId = undefined;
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
  async prewarm(sessionHash: string, accessHash?: string): Promise<void> {
    const version = this.prewarmVersion;
    const workspace = await this.record();
    if (accessHash !== undefined && !await nativeWorkspaceAccessActive(this.env, workspace, sessionHash, accessHash)) return;
    if (version !== this.prewarmVersion || this.stopping || this.deleting || this.maintenanceOperations) return;
    if (this.starting || this.ctx.container?.running) {
      this.renewActivityTimeout();
      return;
    }
    this.prewarmVersion += 1;
    this.deleteSchedules('warmAfterSignIn');
    await this.schedule(0, 'warmAfterSignIn', accessHash === undefined ? { sessionHash } : { sessionHash, accessHash });
  }
  async warmAfterSignIn({ sessionHash, accessHash }: z.infer<typeof workspacePrewarmRequest>): Promise<void> {
    const version = this.prewarmVersion;
    try {
      const workspace = await this.record();
      const authorised = accessHash !== undefined
        ? await nativeWorkspaceAccessActive(this.env, workspace, sessionHash, accessHash)
        : await this.env.DB.prepare(`SELECT token_hash FROM sessions
          WHERE token_kind='browser' AND token_hash=? AND user_id=? AND organisation_id=? AND expires_at>?`)
          .bind(sessionHash, workspace.user_id, workspace.organisation_id, now()).first();
      const pending = await this.listSchedules('warmAfterSignIn');
      // An alarm may already have read its callback rows before Stop removes
      // them. Fence both callbacks waiting on authority and those not yet begun.
      if (!authorised || version !== this.prewarmVersion || this.stopping || this.deleting || this.maintenanceOperations
        || !pending.some(row => {
          const payload = workspacePrewarmRequest.safeParse(row.payload).data;
          return payload?.sessionHash === sessionHash && payload.accessHash === accessHash;
        })) return;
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
  protected async startRuntime(timing: WorkspaceStartupTiming): Promise<void> {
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
        await recoverWorkspaceTraceSessions(archive, this.store.listSessions().map(session => session.header.id));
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
  protected async discardFailedRuntime(): Promise<void> {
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
  async propertyResult(sessionId: string, referenceId: string, metadataOnly = false): Promise<Response> {
    await this.record();
    const reference = this.store.propertyResult(sessionId, referenceId);
    if (!reference) return new Response('Private result not found', { status: 404 });
    const exactArtifact = () => this.ctx.storage.sql.exec<Artifact>(
      `SELECT * FROM office_artifacts WHERE id=? AND filename=? AND content_type=? AND bytes=? AND digest=?
        AND rowid=? AND status='ready' AND kind='generated'`,
      reference.artifactId, reference.filename, reference.contentType, reference.bytes, reference.digest, reference.artifactVersion,
    ).toArray()[0];
    const artifact = exactArtifact();
    if (!artifact) return new Response('Private result not found', { status: 404 });
    let body = null;
    if (!metadataOnly) {
      const object = await this.env.FILES.get(artifact.key);
      if (!object) return new Response('Private result is temporarily unavailable', { status: 503 });
      if (!exactArtifact()) {
        await object.body.cancel();
        return new Response('Private result version changed', { status: 409 });
      }
      body = object.body;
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
    return new Response(body, { headers });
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
  async nativeFilePage(snapshotVersion?: number, beforeVersion?: number, limit = 50) {
    await this.record();
    return readNativeFilePage(this.ctx.storage.sql, snapshotVersion, beforeVersion, limit);
  }
  async nativeFileMetadata(artifactId: string) {
    await this.record();
    return readNativeFileMetadata(this.ctx.storage.sql, artifactId);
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
    return this.ctx.storage.sql.exec<{ id: string; title: string | null; updatedAt: number; presented: number | null }>(`
      WITH recent AS MATERIALIZED (
        SELECT s.id, COALESCE((SELECT json_extract(e.event,'$.time') FROM office_events e
          WHERE e.session_id=s.id ORDER BY e.seq DESC LIMIT 1),json_extract(s.header,'$.createdAt'),0) AS updatedAt
        FROM office_sessions s ORDER BY updatedAt DESC,s.id LIMIT 5
      )
      SELECT recent.*,
        (SELECT json_extract(e.event,'$.data.title') FROM office_events e
          WHERE e.session_id=recent.id AND json_extract(e.event,'$.type')='session/title'
          ORDER BY e.seq DESC LIMIT 1) AS title,
        (SELECT e.seq FROM office_events e
          WHERE e.session_id=recent.id AND json_extract(e.event,'$.type')='deliverables/presented'
          ORDER BY e.seq DESC LIMIT 1) AS presented
      FROM recent ORDER BY updatedAt DESC,id
    `).toArray().map(({ id, title, updatedAt, presented }) => {
      const files = presented === null ? [] : readPresentedFileLinks(this.ctx.storage.sql, this.store.propertyResults(id), presented);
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
  protected async stopRuntime(): Promise<void> {
    if (this.starting) await this.starting.catch(() => {});
    for (const c of this.inflight) c.abort(new Error('Workspace stopped'));
    await this.revokeBrowserSessions(true);
    try { await this.waitForProxyDrain(); }
    catch (error) {
      if (!this.forceStopRequested) throw new WorkspaceSaveIncompleteError({ cause: error });
      console.error(JSON.stringify({ event: 'workspace_forced_stop_with_proxy_inflight', category: error instanceof Error ? error.name : 'Unknown' }));
    }
    // A request admitted just before the stopping gate may have published its
    // stream while the first revocation was running. Drain, then revoke again
    // so the persistence checkpoint starts with no browser transport attached.
    await this.revokeBrowserSessions(true);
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
  protected checkpointRuntime(url: string, init: RequestInit): Promise<Response> {
    const container = this.ctx.container;
    if (!container?.running) return Promise.reject(new Error('Workspace runtime stopped before it could be saved'));
    return container.getTcpPort(8080).fetch(url, init);
  }
  private closeBrowserTransports(): void {
    for (const socket of this.browserSockets) socket.close(1008, 'Please sign in again');
    this.browserSockets.clear();
    for (const close of this.browserStreams) close();
    this.browserStreams.clear();
  }
  async revokeBrowserSessions(_includeNativeVoice = false): Promise<void> { this.closeBrowserTransports(); }
  protected runtimeEpochClosed(_epoch: string | undefined): void {}

  override async onStop(): Promise<void> {
    const stoppedEpoch = await this.ctx.storage.get<string>('epoch');
    for (const c of this.inflight) c.abort(new Error('Runtime interrupted'));
    this.closeBrowserTransports();
    const currentEpoch = await this.ctx.storage.get<string>('epoch');
    // An old monitor callback can resume after a replacement has started.
    // Only clear state that still belongs to the epoch observed on entry.
    if (currentEpoch !== stoppedEpoch || (this.bootstrappingEpoch && this.bootstrappingEpoch === currentEpoch)) return;
    this.runtimeEpochClosed(stoppedEpoch);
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
    const url = new URL(request.url);
    if (url.pathname.startsWith('/__office/') || url.pathname.startsWith('/__bridge/')) return new Response('Operation is not permitted', { status: 403 });
    if (url.pathname === '/api/voice/live') {
      return this.liveVoiceRequest(new Request(request, { headers }), sessionHash, workspaceGrantHash);
    }
    return this.proxy(new Request(request, { headers }), sessionHash, workspaceGrantHash);
  }
  protected async browserAuthorised(sessionHash: string, workspaceGrantHash: string): Promise<boolean> {
    let workspace: WorkspaceRecord;
    try { workspace = await this.record(); }
    catch { return false; }
    const live = await this.env.DB.prepare(`SELECT ws.token_hash FROM workspace_sessions ws
      JOIN sessions s ON s.token_hash=ws.session_hash
      JOIN workspaces w ON w.id=ws.workspace_id
      JOIN memberships m ON m.organisation_id=w.organisation_id AND m.user_id=w.user_id
      JOIN organisations o ON o.id=w.organisation_id
      WHERE ws.token_hash=? AND ws.session_hash=? AND ws.workspace_id=? AND s.token_kind='browser'
      AND ws.expires_at>? AND s.expires_at>? AND s.user_id=w.user_id AND s.organisation_id=w.organisation_id
      AND w.user_id=? AND w.organisation_id=? AND w.deleted_at IS NULL AND m.status='active' AND o.deleted_at IS NULL`)
      .bind(workspaceGrantHash, sessionHash, workspace.id, now(), now(), workspace.user_id, workspace.organisation_id).first();
    return Boolean(live);
  }
  protected releaseProxyRequest(): void {
    this.proxyRequests -= 1;
    if (this.proxyRequests !== 0) return;
    for (const resolve of this.proxyDrainWaiters) resolve();
    this.proxyDrainWaiters.clear();
  }
  async proxy(request: Request, sessionHash: string, workspaceGrantHash: string): Promise<Response> {
    return this.proxyWithAuthority(request, { kind: 'browser', sessionHash, workspaceGrantHash });
  }

  protected async nativeConversationAccessActive(authority: Extract<WorkspaceProxyAuthority, { kind: 'ios-conversation' }>, requireAI = false): Promise<boolean> {
    const workspace = await this.record().catch(() => null);
    const active = workspace?.id === authority.expectedWorkspaceId
      && await (requireAI ? nativeWorkspaceAuthorised : nativeWorkspaceAccessActive)(this.env, workspace, authority.sessionHash, authority.accessHash);
    return active && !this.stopping && !this.deleting && !this.maintenanceOperations;
  }
  protected nativeConversationBridge(expectedWorkspaceId: string, sessionHash: string, accessHash: string, requireAI = false) {
    const authority = { kind: 'ios-conversation' as const, sessionHash, accessHash, expectedWorkspaceId };
    return [() => this.nativeConversationAccessActive(authority, requireAI),
      (request: Request) => this.proxyWithAuthority(request, authority)] as const;
  }

  protected async proxyWithAuthority(request: Request, authority: WorkspaceProxyAuthority): Promise<Response> {
    const sessionLive = async () => {
      if (authority.kind === 'browser') return this.browserAuthorised(authority.sessionHash, authority.workspaceGrantHash);
      if (authority.kind === 'ios') return this.nativeWorkspaceAuthorised(authority.sessionHash, authority.accessHash);
      return this.nativeConversationAccessActive(authority);
    };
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
        if (isLiveVoiceIdentity(sessionId)) return new Response('Conversation is unavailable', { status: 404 });
        if (requestId.startsWith(nativePromptNamespace) !== (authority.kind === 'ios')) return new Response('Invalid prompt request identity', { status: 400 });
        const grantKey = `prompt-grant:${await hash(`${sessionId}\u0000${requestId}`)}`;
        const accepted = await this.withTodoReceiptMaintenance(async () => {
          if (!await sessionLive() || this.stopping || this.maintenanceOperations || await this.todoReceiptUnavailable()) return null;
          return this.store.todoTransaction(records => {
            pruneExpiredTodoReceipts(records, grantKey);
            const saved = records.get(grantKey);
            if (saved) {
              if (todoReceiptState(saved, TODO_PROMPT_GRANT_RETENTION) !== 'live') return false;
              const existing = JSON.parse(saved) as { sessionHash: string; workspaceGrantHash?: string; authority?: string };
              if (existing.sessionHash !== authority.sessionHash) return false;
              return authority.kind === 'browser' ? existing.workspaceGrantHash === authority.workspaceGrantHash : existing.authority === 'ios';
            }
            if (todoReceiptCount(records, 'prompt-grant:') >= 10000) return false;
            const binding = authority.kind === 'browser' ? { workspaceGrantHash: authority.workspaceGrantHash } : { authority: 'ios' };
            records.put(grantKey, JSON.stringify({ sessionId, sessionHash: authority.sessionHash, ...binding, createdAt: Date.now() }));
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
        return authority.kind === 'ios' ? new Response(null, { status: 503 }) : new Response('Session expired', { status: 401 });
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
  protected waitForProxyDrain(): Promise<void> {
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
}
