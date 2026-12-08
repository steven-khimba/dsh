import upstreamVersion from '../../../upstream.lock.json';
import { TraceArchive } from './trace-archive.js';
import { ContainerProxy, type Container } from '@cloudflare/containers';
import { z } from 'zod';
import { isValuationComparableSession } from '@dsh-office/estate-agents/contracts';
import type { Env, WorkspaceRecord } from './types.js';
import type { PropertySessionBinding } from './workspace-store.js';
import { boundedBody, integerLimit, now, hash, safeFilename, sha256Hex, privateFileResponse } from './security.js';
import { handleMcp } from './mcp.js';
import { consumeModelRequest } from './db.js';
import { effectiveModelRequestSummary, modelConnection, modelRequestBody, normaliseOpenRouterSse, withPropertyWorkContext, type ModelStreamDiagnostic } from './model.js';
import { recordUserModelUsage, utcDay, type TokenUsageSample } from './model-usage.js';
import { markUnreferencedWorkspaceAttachments } from './workspace-attachments.js';
import { handleEstateRuntimeRequest, isValuationRegisterPath } from './estate-runtime-bridge.js';
import { CurrentPropertyWorkUnavailable, currentPropertyWorkModelContext, handleCrmRuntimeRequest } from './crm-integration.js';
import { estateDemoMail } from './email-mock.js';
import { validateRuntimeSharedTodoEmail } from './email.js';
import { DEFAULT_MOCK_CALENDAR_PRESET, handleMockCalendarRequest, MOCK_CALENDAR_STORAGE_KEY } from './calendar-mock.js';
import { guardedTodoStore, handleTodoRequest } from './todo.js';
import { validateTodoSources, type TodoSource } from './todo-sources.js';
import { resolveTodoWorkspaceSource, todoMessagePageResponse } from './todo-workspace-sources.js';
import { readNativeConversationHistory } from './native-workspace-history.js';
import { readOwnedNativeConversationResult, type NativeConversationResultInput } from './native-workspace-results.js';
import { nativeConversationSse, readNativeStreamWorkspace } from './native-workspace-stream.js';
import { activePromptAuthority, claimPromptReceipt, nativePromptInput, nativePromptNamespace, submitThroughPromptBridge,
  nativeWorkspaceAccessActive, nativeWorkspaceAuthorised, type NativePromptInput } from './native-prompt.js';
import { nativeError } from './native-errors.js';
import { commitRuntimeNativeFork, forkThroughRuntime, type NativeForkInput } from './native-conversation-fork.js';
import { commitRuntimeSessionCreation, createThroughRuntime, type NativeCreateInput } from './native-conversation-create.js';
import { createTodoThroughRuntime, verifyNativeTodoLaunchProperty, type NativeTodoLaunchIntent } from './native-todo-conversation-launch.js';
import { checkNativeRenameAdmission, renameThroughRuntime, type NativeRenameInput } from './native-conversation-rename.js';
import { stopThroughRuntime, type NativeStopInput } from './native-conversation-stop.js';
import { queueNeedsAI, queueThroughRuntime, type NativeQueueRequest } from './native-conversation-queue.js';
import { nativeTokenPattern } from './native-sessions.js';
import { clearConversationValuationHandoffs, clearWorkspaceValuationHandoffs, type NativeDeleteConfirmation } from './workspace-conversation-deletion.js';
import { handleTodoProactiveRequest, type TodoActor } from './todo-proactive.js';
import { handleTodoConversationRequest, handleTodoConversationReservation, handleTodoConversationReservationCancel, handleTodoConversationUnlink, deleteTodoSessionReferences, readTodoConversations } from './todo-conversations.js';
import { pruneExpiredTodoReceipts } from './todo-receipts.js';
import type { LiveVoiceLease } from './workspace-voice-runtime.js';
import { isLiveVoiceIdentity } from './live-voice-identity.js';
import { WorkspacePropertyRuntime } from './workspace-property-runtime.js';
import {
  type Artifact, type ArtifactHead, type SavedArtifact, type TodoRunFence,
  WORKSPACE_SAVE_INCOMPLETE, WorkspaceSaveIncompleteError,
  byteStream, isTurnEndEvent, observeAnthropicSse,
} from './workspace-runtime-support.js';
export { ContainerProxy };
export { WORKSPACE_SAVE_INCOMPLETE, WorkspaceSaveIncompleteError };
export class Workspace extends WorkspacePropertyRuntime {
  constructor(ctx: ConstructorParameters<typeof Container<Env>>[0], env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS office_artifacts (id TEXT PRIMARY KEY,filename TEXT NOT NULL,key TEXT NOT NULL,bytes INTEGER NOT NULL,
      content_type TEXT NOT NULL,digest TEXT NOT NULL,status TEXT NOT NULL,kind TEXT NOT NULL,created_at INTEGER NOT NULL,created_at_ms INTEGER)`);
    const artifactColumns = new Set(ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(office_artifacts)').toArray().map(row => row.name));
    const baseArtifactColumns = ['id', 'filename', 'key', 'bytes', 'content_type', 'digest', 'status', 'kind', 'created_at'];
    if (baseArtifactColumns.some(column => !artifactColumns.has(column))) {
      throw new Error('Workspace artifact storage is incompatible. Delete and recreate this workspace.');
    }
    if (!artifactColumns.has('created_at_ms')) ctx.storage.sql.exec('ALTER TABLE office_artifacts ADD COLUMN created_at_ms INTEGER');
    // Historical rows only recorded epoch seconds. Preserve that precision and
    // finish any interrupted upgrade where the backfill did not complete.
    ctx.storage.sql.exec('UPDATE office_artifacts SET created_at_ms=created_at*1000 WHERE created_at_ms IS NULL');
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
  protected async todoReceiptUnavailable(): Promise<boolean> {
    if (this.deleting || this.deletionCleanup) return true;
    const [deleted, pending] = await Promise.all([this.ctx.storage.get('deleted'), this.ctx.storage.get('deletionPending')]);
    return Boolean(deleted || pending || this.deleting || this.deletionCleanup);
  }
  /** Serialize scheduling with cleanup, and keep a write fence until its
   * transaction settles so a wake-up cannot conclude before the write lands. */
  protected ensureTodoReceiptMaintenance(): Promise<void> {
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
  protected async withTodoReceiptMaintenance<T>(operation: () => Promise<T>): Promise<T> {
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
    return todoMessagePageResponse(this.store, sessionId, before);
  }
  /** Read one native timeline page from this workspace's durable owner. */
  async nativeConversationHistory(sessionId: string, before?: number, limit = 50, activities = false) {
    await this.record();
    if (this.stopping || this.deleting || this.maintenanceOperations) return null;
    return readNativeConversationHistory(this.store, sessionId, before, limit, activities);
  }
  async nativeConversationResult(input: NativeConversationResultInput, metadataOnly = false): Promise<Response> {
    await this.record();
    return readOwnedNativeConversationResult(input, {
      store: this.store, available: () => !this.stopping && !this.deleting && !this.maintenanceOperations,
      read: (conversationId, referenceId) => this.propertyResult(conversationId, referenceId, metadataOnly),
    }, metadataOnly);
  }
  /** Follow the pinned Harness session stream through one native-safe SSE projection. */
  async nativeConversationStream(
    conversationId: string,
    sessionHash: string,
    accessHash: string,
    accessExpiresAt: number,
    controls = false, activities = false,
  ): Promise<Response> {
    if (!nativeTokenPattern.test(sessionHash) || !nativeTokenPattern.test(accessHash)
      || !Number.isSafeInteger(accessExpiresAt) || accessExpiresAt <= now()) {
      return nativeError(400, 'Invalid conversation stream request');
    }
    const readAuthority = () => readNativeStreamWorkspace(this.env, this.ctx.storage, sessionHash, accessHash);
    const workspace = await readAuthority();
    if (!workspace) return nativeError(401, 'Sign in to continue');
    const authorised = async () => {
      const current = await readAuthority();
      return current?.id === workspace.id && current.user_id === workspace.user_id
        && current.organisation_id === workspace.organisation_id;
    };
    const session = this.store.session(conversationId);
    if (!session || session.header.origin === 'subagent' || session.header.blank === true
      || isLiveVoiceIdentity(conversationId)) return nativeError(404, 'Conversation is unavailable');
    if (this.stopping || this.deleting || this.maintenanceOperations) {
      return nativeError(409, 'The workspace is unavailable');
    }
    await this.launch();
    if (this.stopping || this.deleting || this.maintenanceOperations
      || !await authorised()) {
      return nativeError(401, 'Sign in to continue');
    }
    const upstream = await this.containerFetch(new Request('http://office.internal/__office/native-session-follow', {
      headers: { upgrade: 'websocket', origin: 'http://office.internal' },
    }), 8080);
    if (upstream.status !== 101 || !upstream.webSocket) {
      await upstream.body?.cancel();
      return nativeError(503, 'Conversation updates are unavailable');
    }
    return nativeConversationSse(upstream.webSocket, {
      conversationId,
      accessExpiresAt,
      authorised,
      resultReferences: () => this.store.propertyResults(conversationId),
      controls, activities, readEvent: sequence => this.store.readEvents(conversationId, sequence, 1)[0],
      replacedSequences: sequences => this.store.replacedMessageSequences(conversationId, sequences),
      onClose: close => { this.browserStreams.add(close); },
      onClosed: close => { this.browserStreams.delete(close); },
    });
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
  protected invalidateTodoRuns(): void {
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
    if (path === '/todo/preferences' || path === '/todo/proactive' || path === '/todo/proactive/recent' || /^\/todo\/proactive\/[0-9a-f-]+\/(?:undo|conversation)$/iu.test(path)) return handleTodoProactiveRequest(request, store, actor);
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
    if (conversation?.[1] && request.method === 'GET' && !actor) return readTodoConversations(request, store, conversation[1], workspace.id);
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
    if (!source.parentId?.startsWith('shared:')) return false;
    const binding = await activePromptAuthority(this.store, actor.rootSessionId);
    if (!binding || runVersion === undefined) return false;
    const { sessionHash, requestId } = binding;
    const authorised = () => 'workspaceGrantHash' in binding
      ? this.browserAuthorised(sessionHash, binding.workspaceGrantHash)
      : this.nativeWorkspaceAuthorised(sessionHash);
    if (!await authorised() || !this.todoRunFenceMatches(actor.sessionId, runVersion) || this.stopping || this.deleting
      || this.store.currentTurnPromptId(actor.rootSessionId) !== requestId) return false;
    await validateRuntimeSharedTodoEmail(this.env, { userId: workspace.user_id, organisationId: workspace.organisation_id, sessionHash, email: '', name: '' }, source.parentId.slice('shared:'.length), source.id);
    const stillAuthorised = await authorised();
    return stillAuthorised && this.todoRunFenceMatches(actor.sessionId, runVersion) && !this.stopping && !this.deleting && this.store.currentTurnPromptId(actor.rootSessionId) === requestId;
  }

  protected async nativeWorkspaceAuthorised(sessionHash: string, accessHash?: string): Promise<boolean> {
    const workspace = await this.record().catch(() => null);
    return workspace !== null && await nativeWorkspaceAuthorised(this.env, workspace, sessionHash, accessHash);
  }

  async submitNativeMessage(input: NativePromptInput, sessionHash: string, accessHash: string): Promise<Response> {
    const parsed = nativePromptInput.safeParse(input);
    if (!parsed.success || !nativeTokenPattern.test(sessionHash) || !nativeTokenPattern.test(accessHash)) {
      return nativeError(400, 'Invalid message request');
    }
    if (!await this.nativeWorkspaceAuthorised(sessionHash, accessHash)) return nativeError(401, 'Sign in to continue');
    const session = this.store.session(parsed.data.conversationId);
    if (!session || session.header.origin === 'subagent' || isLiveVoiceIdentity(parsed.data.conversationId)) {
      return nativeError(404, 'Conversation is unavailable');
    }
    return submitThroughPromptBridge(this, parsed.data, () => this.nativeWorkspaceAuthorised(sessionHash, accessHash),
      request => this.proxyWithAuthority(request, { kind: 'ios', sessionHash, accessHash }));
  }
  async createNativeConversation(input: NativeCreateInput, sessionHash: string, accessHash: string, todo?: NativeTodoLaunchIntent): Promise<Response> {
    if (todo) return createTodoThroughRuntime(this, this.store, input, todo,
      async property => verifyNativeTodoLaunchProperty(this.env, await this.record(), this.store, todo, property),
      start => this.withTodoReceiptMaintenance(start), ...this.nativeConversationBridge(input.expectedWorkspaceId, sessionHash, accessHash));
    return createThroughRuntime(this, input, id => this.store.sessionWasDeleted(id),
      ...this.nativeConversationBridge(input.expectedWorkspaceId, sessionHash, accessHash),
      id => this.store.session(id)?.eventCount, () => this.store.sessionCapacityReached());
  }
  async forkNativeConversation(input: NativeForkInput, sessionHash: string, accessHash: string): Promise<Response> {
    return forkThroughRuntime(this, this.store, input, ...this.nativeConversationBridge(input.expectedWorkspaceId, sessionHash, accessHash),
      async id => { if (this.env.TRACE_ARCHIVE) { await this.prepareTrace(id); await this.scheduleTraceDrain(); } });
  }
  async renameNativeConversation(input: NativeRenameInput, sessionHash: string, accessHash: string): Promise<Response> {
    return renameThroughRuntime(this, input, this.store.session(input.conversationId)?.header,
      ...this.nativeConversationBridge(input.expectedWorkspaceId, sessionHash, accessHash));
  }
  async stopNativeResponse(input: NativeStopInput, sessionHash: string, accessHash: string): Promise<Response> {
    return stopThroughRuntime(this, input, this.store.session(input.conversationId)?.header,
      ...this.nativeConversationBridge(input.expectedWorkspaceId, sessionHash, accessHash));
  }
  async nativeConversationQueue(input: NativeQueueRequest, sessionHash: string, accessHash: string): Promise<Response> {
    return queueThroughRuntime(this, input, this.store.session(input.conversationId)?.header,
      ...this.nativeConversationBridge(input.expectedWorkspaceId, sessionHash, accessHash, queueNeedsAI(input)));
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
  async deleteHistory(id: string, confirmation?: NativeDeleteConfirmation) {
    return this.withMaintenance(async () => {
      const authorised = async () => {
        if (!confirmation) return true;
        const workspace = await this.record().catch(() => null);
        return workspace?.id === confirmation.expectedWorkspaceId
          && nativeWorkspaceAccessActive(this.env, workspace, confirmation.sessionHash, confirmation.accessHash);
      };
      if (!await authorised()) return 'unauthorised' as const;
      if (confirmation && isLiveVoiceIdentity(id)) return 'hidden' as const;
      // Repeated or forged deletes must remain a cheap idempotent no-op. A
      // failed archive deletion keeps the local session, so this fence still
      // permits the retry path that completes a partial deletion.
      const session = this.store.session(id);
      if (!session) {
        const wasDeleted = this.store.sessionWasDeleted(id); if (wasDeleted) await this.retireNativeValuationLiveActivities(id);
        return confirmation && wasDeleted ? 'already_deleted' as const : 'absent' as const;
      }
      if (confirmation) {
        if (session.header.origin === 'subagent' || session.header.blank === true) return 'hidden' as const;
        if (session.revision !== confirmation.expectedRevision) return 'conflict' as const;
        const activeRun = await this.ctx.storage.transaction(tx => tx.get('run'));
        if (activeRun || this.hasLiveVoiceActivity) return 'busy' as const;
      }
      await this.record();
      await this.stopWorkspace();
      // The runtime may have flushed new events before the stop completed.
      if (confirmation && this.store.session(id)?.revision !== confirmation.expectedRevision) return 'conflict' as const;
      const archive = await this.traces();
      await this.scheduleTraceDrain();
      if (!await authorised()) return 'unauthorised' as const;
      await this.cancelLiveVoiceWorkAdmission(id);
      await archive.deleteSession(id);
      await clearConversationValuationHandoffs(this.ctx.storage, id);
      deleteTodoSessionReferences(this.store, id);
      await this.withChatDraftWrite(id, async () => { this.store.deleteSession(id); });
      await this.retireNativeValuationLiveActivities(id);
      await this.reconcileScheduleWake();
      markUnreferencedWorkspaceAttachments(this.ctx.storage);
      await this.purgeDeleted();
      return 'deleted' as const;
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
    this.deleteSchedules('maintainTodoReceipts');
    await Promise.all([this.clearLiveVoiceTranscriptRecovery(), this.clearLiveVoiceWorkAdmissions(), this.clearNativeValuationLiveActivities()]);
    this.deleteSchedules('drainTraceArchive'); await this.ctx.storage.delete('trace:v1:retry-delay');
    await this.ctx.storage.delete(Workspace.todoMaintenanceKey);
    const owner = await this.env.DB.prepare('SELECT organisation_id FROM workspaces WHERE id=?').bind(workspaceId).first<{ organisation_id: string }>();
    if (!owner) throw new Error('Workspace deletion owner is unavailable');
    const archive = this.traceArchive ?? new TraceArchive(this.ctx.storage, this.env.TRACE_ARCHIVE, { organisationId: owner.organisation_id, workspaceId });
    await archive.deleteAll();
    await clearWorkspaceValuationHandoffs(this.ctx.storage);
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
      this.store.clearMetadataQuota();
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
  protected async purgeArtifact(row: Artifact): Promise<void> {
    await this.env.FILES.delete(row.key);
    if (row.status === 'removed') this.ctx.storage.sql.exec("DELETE FROM office_artifacts WHERE id=? AND status='removed'", row.id);
    else this.ctx.storage.sql.exec("UPDATE office_artifacts SET status='purged' WHERE id=? AND status='deleted'", row.id);
  }
  async runtimeRequest(request: Request, epoch: string): Promise<Response> {
    if (!epoch || epoch !== await this.ctx.storage.get('epoch')) return new Response('Stale runtime', { status: 403 });
    const workspace = await this.record();
    const url = new URL(request.url); const path = url.pathname;
    if (path === '/native-forks/commit' && request.method === 'POST') return commitRuntimeNativeFork(this, this.store, request,
      async () => epoch === await this.ctx.storage.get('epoch') && !this.maintenanceOperations && !this.stopping && !this.deleting);
    if (path === '/native-rename/authority' && request.method === 'POST') return checkNativeRenameAdmission(this, request);
    if (path.startsWith('/__office/') || path.startsWith('/__bridge/')) return new Response('Operation is not permitted', { status: 403 });
    const voiceToolId = request.headers.get('x-office-session-id');
    let voiceToolLease: LiveVoiceLease | undefined;
    if (voiceToolId && isLiveVoiceIdentity(voiceToolId)) {
      try { voiceToolLease = await this.assertLiveVoiceLease(voiceToolId); }
      catch { return new Response('Live voice session is unavailable', { status: 403 }); }
      if (!path.startsWith('/crm/v1/') && !path.startsWith('/estate-agents/') && !path.startsWith('/todo/')) return new Response('Complete this action in its reviewed Reagent workflow.', { status: 403 });
    }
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
      if (voiceToolLease && voiceToolId) {
        const allowed = request.method === 'GET' && (path === '/todo/tasks' || path === '/todo/preferences'
          || /^\/todo\/tasks\/[0-9a-f-]+$/iu.test(path));
        if (!allowed) return new Response('Complete this To-Do action in its reviewed Reagent workflow.', { status: 403 });
        return this.liveVoiceToolResponse(voiceToolId, voiceToolLease, this.todoRequest(request));
      }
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
      const claimedSessionId=request.headers.get('x-office-session-id');
      if (voiceToolLease && !path.startsWith('/estate-agents/valuations/properties') && !isValuationRegisterPath(path)) {
        return Response.json({ error: 'Complete this Estate Agents action in its reviewed Reagent workflow.' }, { status: 403 });
      }
      if (!path.startsWith('/estate-agents/valuations/properties') && !isValuationRegisterPath(path)) {
        return handleEstateRuntimeRequest(request,this.env,workspace);
      }
      if(!claimedSessionId)return Response.json({error:'Valuation property tools require the active private conversation.'},{status:403});
      try{
        const binding=await this.activePropertySessionContext(claimedSessionId);
        const response=handleEstateRuntimeRequest(request,this.env,workspace,{sessionId:claimedSessionId,binding});
        return voiceToolLease ? await this.liveVoiceToolResponse(claimedSessionId, voiceToolLease, response) : await response;
      }catch{return Response.json({error:'Valuation property tools require the active private conversation.'},{status:403});}
    }
    if (path.startsWith('/crm/v1/')) {
      if (request.method === 'GET') return voiceToolLease
        ? new Response('Live voice CRM reads use the scoped tool transport', { status: 403 })
        : handleCrmRuntimeRequest(request, this.env, workspace);
      const claimedSessionId = request.headers.get('x-office-session-id');
      if (!claimedSessionId) return Response.json({ error: 'CRM tools require the active private conversation.' }, { status: 403 });
      try {
        const binding = await this.activePropertySessionContext(claimedSessionId);
        const response = handleCrmRuntimeRequest(request, this.env, workspace, {
          sessionId: claimedSessionId, binding, volatile: voiceToolLease !== undefined,
        });
        return voiceToolLease ? await this.liveVoiceToolResponse(claimedSessionId, voiceToolLease, response) : await response;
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
      if (this.maintenanceOperations) return Response.json({ error: 'Workspace maintenance is in progress.' }, { status: 409 });
      if (this.bindingSessions.has(sessionId)) return Response.json({ error: 'This conversation is being linked to a property.' }, { status: 409 });
      const result = await this.ctx.storage.transaction(async tx => {
        if (epoch !== await tx.get('epoch') || this.stopping) return { status: 403, error: 'Runtime is no longer active' };
        if (this.bindingSessions.has(sessionId)) return { status: 409, error: 'This conversation is being linked to a property.' };
        const current = await tx.get<{ sessionId: string; startedAt: number; scheduled?: boolean }>('run');
        if (this.maintenanceOperations) return { status: 409, error: 'Workspace maintenance is in progress.' };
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
    if (path === '/sessions' && request.method === 'GET') return Response.json(this.store.listSessions(true));
    if (path === '/sessions' && request.method === 'POST') return commitRuntimeSessionCreation(this, body,
      async () => epoch === await this.ctx.storage.get('epoch') && !this.stopping && !this.deleting, value => this.store.createSession(value));
    if (path === '/prompt-receipts/claim' && request.method === 'POST') {
      const sessionId = z.object({ sessionId: z.string() }).parse(body).sessionId;
      if (this.bindingSessions.has(sessionId)) return Response.json({ error: 'This conversation is being linked to a property.' }, { status: 409 });
      return claimPromptReceipt(this, this.store, request, body, async () => epoch === await this.ctx.storage.get('epoch')
        && !this.stopping && !this.deleting && !this.maintenanceOperations && !this.bindingSessions.has(sessionId));
    }
    if (path === '/prompt-receipts/complete' && request.method === 'POST') return Response.json(this.store.completePrompt(body));
    if (path === '/prompt-receipts/release' && request.method === 'POST') return Response.json(this.store.releasePrompt(body));
    const match = /^\/sessions\/([^/]+)(?:\/(events|append|summary))?$/.exec(path);
    if (match) {
      const id = decodeURIComponent(match[1]!);
      if (request.method === 'GET' && match[2] === 'summary') return Response.json(this.store.sessionSummary(id));
      if (request.method === 'GET') return Response.json(match[2] === 'events' ? this.store.readEvents(id, Number(url.searchParams.get('offset') ?? 0), Number(url.searchParams.get('limit') ?? 1000), true) : this.store.session(id, true));
      if (request.method === 'POST' && match[2] === 'append') {
        if (this.bindingSessions.has(id)) return Response.json({ error: 'This conversation is being linked to a property.' }, { status: 409 });
        await this.prepareTrace(id);
        await this.scheduleTraceDrain();
        // Trace setup can yield across shutdown or replacement. Old runtime
        // suffixes must not enter the log after its epoch has been fenced.
        if (epoch !== await this.ctx.storage.get('epoch')) return new Response('Stale runtime', { status: 403 });
        if (this.bindingSessions.has(id)) return Response.json({ error: 'This conversation is being linked to a property.' }, { status: 409 });
        const result = this.appendWorkspaceSessionEvents(id, body);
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
    const voiceRun = this.liveVoiceRuns.get(claimedSessionId);
    const parentRun = voiceRun ? undefined : await this.ctx.storage.get<{ sessionId: string }>('run');
    const promptId = parentRun && this.store.currentTurnPromptId(parentRun.sessionId);
    if (parentRun && promptId?.startsWith(nativePromptNamespace)) {
      const authority = await activePromptAuthority(this.store, parentRun.sessionId, promptId);
      if (!authority || !('authority' in authority) || !await this.nativeWorkspaceAuthorised(authority.sessionHash)) {
        return new Response('Workspace or AI consent access has changed', { status: 403 });
      }
    }
    const requestSignal = voiceRun ? AbortSignal.any([request.signal, voiceRun.lifetime.signal]) : request.signal;
    let binding: PropertySessionBinding | null;
    try { binding = await this.activePropertySessionContext(claimedSessionId); }
    catch { return new Response('Model requests require the active private conversation', { status: 403 }); }
    if (epoch !== await this.ctx.storage.get('epoch') || this.stopping) return new Response('Stale runtime', { status: 403 });
    let currentPropertyWork;
    // Admission still requires the root's live lease. This specialist only
    // needs public research criteria, so do not append the parent's CRM data.
    const contextSessionId = voiceRun?.sourceSessionId ?? claimedSessionId;
    if (binding && !isValuationComparableSession(this.store.session(contextSessionId)?.header)) {
      try { currentPropertyWork = await currentPropertyWorkModelContext(this.env, workspace, binding, requestSignal); }
      catch (error) {
        const status = error instanceof CurrentPropertyWorkUnavailable ? error.status : 503;
        return new Response('The current CRM property context is unavailable', { status });
      }
    }
    const parsed = modelRequestBody(JSON.parse(new TextDecoder().decode(await boundedBody(request, 4 * 1024 * 1024))), this.env, connection);
    const body = currentPropertyWork ? withPropertyWorkContext(parsed, currentPropertyWork) : parsed;
    if (epoch !== await this.ctx.storage.get('epoch') || this.stopping) return new Response('Stale runtime', { status: 403 });
    const diagnosticId = crypto.randomUUID();
    const usageDay = utcDay();
    let observedUsage: TokenUsageSample | undefined;
    let usageRecorded = false;
    const trace = voiceRun ? undefined : await this.prepareTrace(claimedSessionId);
    if (trace) await this.scheduleTraceDrain();
    let pendingEvents = 0;
    let boundaryFailures = 0;
    if (trace && this.env.TRACE_ARCHIVE) for (const session of this.store.listSessions()) {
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
    if (trace) await trace.assertCapacity(pendingEvents + new TextEncoder().encode(JSON.stringify(body)).length);
    if (!await consumeModelRequest(this.env, workspace.organisation_id)) return new Response('Daily model request limit reached', { status: 429 });
    if (trace) await trace.captureRequest(claimedSessionId, { id: diagnosticId, turn: Number(request.headers.get('x-office-trace-turn')) || undefined, step: request.headers.has('x-office-trace-step') ? Number(request.headers.get('x-office-trace-step')) : undefined, attempt: Number(request.headers.get('x-office-trace-attempt')) || undefined, provider: connection.provider, model: String(body.model ?? ''), body, effective: { ...effectiveModelRequestSummary(body, connection), runtimeVersion: upstreamVersion.npmVersion, runtimeCommit: upstreamVersion.commit } });
    if (trace && this.env.TRACE_ARCHIVE) this.ctx.waitUntil(trace.retryPending(claimedSessionId).catch(() => console.warn(JSON.stringify({ event: 'trace_request_upload_pending' }))));
    const effective = effectiveModelRequestSummary(body, connection);
    const rawSessionId = request.headers.get('x-deepseek-harness-session-id');
    const sessionRef = rawSessionId && rawSessionId.length <= 256 ? (await hash(rawSessionId)).slice(0, 22) : undefined;
    console.log(JSON.stringify({ event: 'model_request_effective', diagnosticId, sessionRef, effective }));
    const controller = new AbortController(); this.inflight.add(controller);
    const signal = AbortSignal.any([requestSignal, controller.signal, AbortSignal.timeout(180000)]);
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
      if (!usageRecorded) {
        usageRecorded = true;
        this.ctx.waitUntil(recordUserModelUsage(this.env, {
          organisationId: workspace.organisation_id, userId: workspace.user_id, day: usageDay,
          requests: 1, usage: observedUsage,
        }));
      }
      const status = event === 'model_request_completed' ? 'completed' : event === 'model_request_cancelled' ? 'cancelled' : event === 'model_request_transport_finished' ? 'interrupted' : 'failed';
      if (trace && this.env.TRACE_ARCHIVE) this.ctx.waitUntil(trace.completeRequest(claimedSessionId, diagnosticId, { status, detail: { event, ...extra } }).catch(() => console.warn(JSON.stringify({ event: 'trace_terminal_save_failed', diagnosticId }))));
      const entry = { event, diagnosticId, sessionRef, effective, hostedToolSummary: observed.hostedToolSummary, citations: observed.citations, ...extra };
      if (event === 'model_request_completed' || event === 'model_request_transport_finished') console.log(JSON.stringify(entry)); else console.warn(JSON.stringify(entry));
    };
    const onDiagnostic = (diagnostic: Readonly<ModelStreamDiagnostic>) => {
      if (diagnostic.type === 'hosted_tool_summary') observed.hostedToolSummary = diagnostic;
      else if (diagnostic.type === 'citations_collected') observed.citations = diagnostic.count;
      else if (diagnostic.type === 'usage_observed') observedUsage = diagnostic.usage;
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
      if (voiceRun) {
        try { await this.assertLiveVoiceLease(claimedSessionId, voiceRun); }
        catch { this.inflight.delete(controller); return new Response('Live voice authority expired', { status: 403 }); }
      }
      const upstream = await fetch(connection.endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'manual' });
      if (voiceRun) {
        try { await this.assertLiveVoiceLease(claimedSessionId, voiceRun); }
        catch {
          controller.abort(); this.inflight.delete(controller); await upstream.body?.cancel();
          return new Response('Live voice authority expired', { status: 403 });
        }
      }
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
