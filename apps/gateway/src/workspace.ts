import { Container, ContainerProxy } from '@cloudflare/containers';
import { z } from 'zod';
import type { Env, WorkspaceRecord } from './types.js';
import { WorkspaceStore } from './workspace-store.js';
import { boundedBody, integerLimit, now, randomToken, hash, safeFilename } from './security.js';
import { handleMcp } from './mcp.js';
import { consumeModelRequest } from './db.js';
export { ContainerProxy };

interface Artifact extends Record<string, SqlStorageValue> { id: string; filename: string; key: string; bytes: number; content_type: string; digest: string; status: string; kind: string; created_at: number; }
export class Workspace extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = '5m';
  enableInternet = false;
  allowedHosts = ['office.internal'];
  private store: WorkspaceStore;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private inflight = new Set<AbortController>();
  private browserSockets = new Set<WebSocket>();
  private browserStreams = new Set<() => void>();
  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env);
    this.store = new WorkspaceStore(ctx.storage);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS office_artifacts (id TEXT PRIMARY KEY,filename TEXT NOT NULL,key TEXT NOT NULL,bytes INTEGER NOT NULL,
      content_type TEXT NOT NULL,digest TEXT NOT NULL,status TEXT NOT NULL,kind TEXT NOT NULL,created_at INTEGER NOT NULL)`);
  }
  private async record(): Promise<WorkspaceRecord> {
    const id = await this.ctx.storage.get<string>('workspaceId');
    if (!id || await this.ctx.storage.get('deleted')) throw new Error('Workspace is unavailable');
    const row = await this.env.DB.prepare(`SELECT w.* FROM workspaces w JOIN memberships m ON m.user_id=w.user_id AND m.organisation_id=w.organisation_id
      JOIN organisations o ON o.id=w.organisation_id WHERE w.id=? AND w.deleted_at IS NULL AND m.status='active' AND o.deleted_at IS NULL`).bind(id).first<WorkspaceRecord>();
    if (!row) throw new Error('Workspace access has been revoked');
    return row;
  }
  async initialise(id: string): Promise<void> {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Invalid workspace');
    const current = await this.ctx.storage.get<string>('workspaceId');
    if (current && current !== id) throw new Error('Workspace identity mismatch');
    await this.ctx.storage.put('workspaceId', id);
    await this.record();
  }
  async launch(): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.starting) return this.starting;
    this.starting = this.startRuntime().finally(() => { this.starting = undefined; });
    return this.starting;
  }
  private async startRuntime(): Promise<void> {
    const workspace = await this.record();
    const state = await this.getState();
    if (state.status === 'running' || state.status === 'healthy') return;
    const epoch = randomToken(); await this.ctx.storage.put('epoch', epoch);
    await this.purgeDeleted();
    this.ctx.storage.sql.exec("DELETE FROM office_artifacts WHERE status='purged'");
    await this.ctx.storage.delete('run');
    await this.setOutboundByHost('office.internal', 'office', { workspaceId: workspace.id, epoch });
    const origin = this.env.ENVIRONMENT === 'local' ? `http://w-${workspace.id}.localhost:8787` : `https://w-${workspace.id}.${this.env.WORKSPACE_DOMAIN}`;
    await this.startAndWaitForPorts({ ports: [8080], startOptions: { envVars: {
      OFFICE_PUBLIC_URL: origin, OFFICE_ACCOUNT_URL: this.env.APP_ORIGIN, OFFICE_GATEWAY: 'http://office.internal',
      OFFICE_MAX_FILE_BYTES: this.env.MAX_FILE_BYTES, OFFICE_MODEL: this.env.DEEPSEEK_MODEL,
    } } });
    const ready = await this.containerFetch('http://container/__bridge/ready', {}, 8080);
    if (!ready.ok) throw new Error('Harness runtime did not become ready');
  }
  async status() { return { runtime: (await this.getState()).status, run: await this.ctx.storage.get('run') ?? null, artifacts: this.listArtifacts(), conversations: this.store.listSessions(), limits: { maxFileBytes: Number(this.env.MAX_FILE_BYTES), maxStorageBytes: Number(this.env.MAX_STORAGE_BYTES) } }; }
  async stopWorkspace(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = this.stopRuntime().finally(() => { this.stopping = undefined; });
    return this.stopping;
  }
  private async stopRuntime(): Promise<void> {
    if (this.starting) await this.starting.catch(() => {});
    for (const c of this.inflight) c.abort(new Error('Workspace stopped'));
    await this.revokeBrowserSessions();
    await this.ctx.storage.delete('run');
    const state = await this.getState();
    if (state.status === 'running' || state.status === 'healthy') {
      try { await this.containerFetch('http://container/__bridge/flush', { method: 'POST', signal: AbortSignal.timeout(10000) }, 8080); }
      finally { await this.destroy(); }
    }
  }
  async revokeBrowserSessions(): Promise<void> {
    for (const socket of this.browserSockets) socket.close(1008, 'Please sign in again');
    this.browserSockets.clear();
    for (const close of this.browserStreams) close();
    this.browserStreams.clear();
  }
  override async onStop(): Promise<void> {
    for (const c of this.inflight) c.abort(new Error('Runtime interrupted'));
    await this.revokeBrowserSessions();
    await this.ctx.storage.delete('run');
    await this.ctx.storage.delete('epoch');
  }
  async proxy(request: Request, sessionHash: string): Promise<Response> {
    const sessionLive = async () => Boolean(await this.env.DB.prepare('SELECT token_hash FROM sessions WHERE token_hash=? AND expires_at>?').bind(sessionHash, now()).first());
    if (!await sessionLive()) return new Response('Session expired', { status: 401 });
    await this.record(); await this.launch();
    const response = await this.containerFetch(request, 8080);
    if (response.webSocket) {
      const pair = new WebSocketPair(); const client = pair[0]; const server = pair[1];
      server.accept(); response.webSocket.accept();
      const upstream = response.webSocket;
      const timer = setInterval(() => { void sessionLive().then(live => { if (!live) server.close(1008, 'Session expired'); }).catch(() => server.close(1011)); }, 30000);
      this.browserSockets.add(server);
      server.addEventListener('message', e => upstream.send(e.data));
      upstream.addEventListener('message', e => server.send(e.data));
      server.addEventListener('close', () => { clearInterval(timer); this.browserSockets.delete(server); upstream.close(1000); });
      upstream.addEventListener('close', () => { clearInterval(timer); this.browserSockets.delete(server); server.close(1000); });
      server.addEventListener('error', () => upstream.close(1011));
      upstream.addEventListener('error', () => server.close(1011));
      return new Response(null, { status: 101, webSocket: client });
    }
    if (response.body && response.headers.get('content-type')?.includes('text/event-stream')) {
      const reader = response.body.getReader(); let controller: ReadableStreamDefaultController<Uint8Array>;
      let closed = false;
      const finish = () => { if (closed) return; closed = true; clearInterval(timer); this.browserStreams.delete(finish); void reader.cancel(); try { controller.close(); } catch {} };
      const timer = setInterval(() => { void sessionLive().then(live => { if (!live) finish(); }).catch(finish); }, 30000);
      const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; }, pull: async c => { try { const next = await reader.read(); if (next.done) finish(); else if (!closed) c.enqueue(next.value); } catch { finish(); } }, cancel: finish });
      this.browserStreams.add(finish);
      return new Response(stream, { status: response.status, headers: response.headers });
    }
    return response;
  }
  listArtifacts(): Omit<Artifact, 'key'>[] {
    return this.ctx.storage.sql.exec<Artifact>('SELECT * FROM office_artifacts WHERE status=? ORDER BY rowid DESC', 'ready').toArray().map(({ key: _key, ...r }) => r);
  }
  async putArtifact(filename: string, bytes: Uint8Array, contentType: string, kind = 'generated', epoch?: string) {
    const checkEpoch=async()=>{if(epoch!==undefined&&epoch!==await this.ctx.storage.get('epoch'))throw new Error('Stale runtime');};
    await checkEpoch();
    const workspace = await this.record();
    if (filename.length > 512 || filename.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('Invalid file path');
    for (const part of filename.split('/')) safeFilename(part);
    if (kind !== 'attachment' && filename.startsWith('__attachments__/')) throw new Error('Reserved file name');
    const max = integerLimit(this.env.MAX_FILE_BYTES, 52428800, 52428800);
    if (bytes.byteLength > max) throw new Error('File exceeds the 50 MB limit');
    const digest = await hashBytes(bytes);
    await checkEpoch();
    if (epoch!==undefined&&this.ctx.storage.sql.exec("SELECT id FROM office_artifacts WHERE filename=? AND digest=? AND status IN ('deleted','purged')", filename, digest).toArray().length) throw new Error('This version of the file was deleted');
    const prior = this.ctx.storage.sql.exec<Artifact>('SELECT * FROM office_artifacts WHERE filename=? AND digest=? AND status=?', filename, digest, 'ready').toArray()[0];
    if (prior) return { id: prior.id, filename: prior.filename, bytes: prior.bytes, digest: prior.digest };
    const id = crypto.randomUUID(); const key = `${workspace.id}/artifacts/${id}`;
    this.ctx.storage.transactionSync(() => {
      const used = this.ctx.storage.sql.exec<{ total: number }>(`SELECT COALESCE(SUM(bytes),0) AS total FROM office_artifacts WHERE status IN ('ready','pending')`).toArray()[0]!.total;
      if (used + bytes.byteLength > integerLimit(this.env.MAX_STORAGE_BYTES, 1073741824, 1073741824)) throw new Error('Workspace storage limit reached');
      this.ctx.storage.sql.exec('INSERT INTO office_artifacts VALUES(?,?,?,?,?,?,?,?,?)', id, filename, key, bytes.byteLength, contentType, digest, 'pending', kind, now());
    });
    try {
      await this.env.FILES.put(key, bytes, { httpMetadata: { contentType } });
      await checkEpoch();
      await this.record();
      await checkEpoch();
      const pending = this.ctx.storage.sql.exec<Artifact>('SELECT * FROM office_artifacts WHERE id=?', id).toArray()[0];
      if (pending?.status !== 'pending') throw new Error('File was deleted while saving');
      this.ctx.storage.sql.exec('UPDATE office_artifacts SET status=? WHERE id=?', 'ready', id);
      return { id, filename, bytes: bytes.byteLength, digest };
    } catch (error) {
      this.ctx.storage.sql.exec('DELETE FROM office_artifacts WHERE id=? AND status=?', id, 'pending');
      await this.env.FILES.delete(key); throw error;
    }
  }
  async artifact(id: string): Promise<Response> {
    await this.record();
    const row = this.ctx.storage.sql.exec<Artifact>('SELECT * FROM office_artifacts WHERE id=? AND status=?', id, 'ready').toArray()[0];
    if (!row) return new Response('File not found', { status: 404 });
    const object = await this.env.FILES.get(row.key);
    if (!object) return new Response('File could not be restored', { status: 503 });
    return new Response(object.body, { headers: { 'content-type': row.content_type, 'content-length': String(row.bytes),
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(row.filename)}`, 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' } });
  }
  async deleteArtifact(id: string) {
    await this.record();
    const row = this.ctx.storage.sql.exec<Artifact>('SELECT * FROM office_artifacts WHERE id=?', id).toArray()[0];
    if (!row) return;
    this.ctx.storage.sql.exec('UPDATE office_artifacts SET status=? WHERE filename=?', 'deleted', row.filename);
    try { await this.stopWorkspace(); } finally { await this.purgeDeleted(); }
  }
  async deleteHistory(id: string) {
    await this.record(); await this.stopWorkspace(); this.store.deleteSession(id);
    for(const row of this.ctx.storage.sql.exec<Artifact>("SELECT * FROM office_artifacts WHERE kind='attachment' AND status='ready'").toArray()) {
      if(!this.ctx.storage.sql.exec('SELECT seq FROM office_events WHERE instr(event,?)>0 LIMIT 1',`sha256:${row.digest}`).toArray().length)this.ctx.storage.sql.exec("UPDATE office_artifacts SET status='deleted' WHERE id=?",row.id);
    }
    await this.purgeDeleted();
  }
  async deleteWorkspace() {
    await this.stopWorkspace();
    await this.ctx.storage.put('deleted', true);
    const workspaceId = await this.ctx.storage.get<string>('workspaceId');
    if (!workspaceId) return;
    await this.env.DB.prepare('UPDATE workspaces SET deleted_at=? WHERE id=?').bind(now(), workspaceId).run();
    for (const row of this.ctx.storage.sql.exec<{ id: string }>('SELECT id FROM office_sessions').toArray()) this.store.deleteSession(row.id);
    this.ctx.storage.sql.exec('DELETE FROM office_records');
    this.ctx.storage.sql.exec('UPDATE office_artifacts SET status=?', 'deleted');
    await this.purgeDeleted();
  }
  async purgeDeleted() {
    this.ctx.storage.sql.exec("UPDATE office_artifacts SET status='deleted' WHERE status='pending' AND created_at<?",now()-3600);
    for (const row of this.ctx.storage.sql.exec<Artifact>('SELECT * FROM office_artifacts WHERE status=?', 'deleted').toArray()) {
      await this.env.FILES.delete(row.key);
      this.ctx.storage.sql.exec("UPDATE office_artifacts SET status='purged' WHERE id=?",row.id);
    }
    if (await this.ctx.storage.get('deleted')) {
      this.ctx.storage.sql.exec('DELETE FROM office_artifacts');
      this.ctx.storage.sql.exec('DELETE FROM office_units');
    }
  }
  async runtimeRequest(request: Request, epoch: string): Promise<Response> {
    if (!epoch || epoch !== await this.ctx.storage.get('epoch')) return new Response('Stale runtime', { status: 403 });
    const workspace = await this.record();
    const url = new URL(request.url); const path = url.pathname;
    if (this.stopping && (path === '/run/start' || path.startsWith('/mcp/') || path.endsWith('/messages'))) return new Response('Workspace is stopping', { status: 409 });
    // Actual task activity keeps the runtime alive; account status polling does not.
    if (path === '/run/start' || path.startsWith('/mcp/') || path.endsWith('/messages')) this.renewActivityTimeout();
    if (path.startsWith('/mcp/')) return handleMcp(request, this.env, workspace, z.enum(['google', 'microsoft']).parse(path.slice(5)),epoch);
    if (path === '/models') return Response.json({ data: [{ id: this.env.DEEPSEEK_MODEL, object: 'model' }] });
    if (path === '/anthropic/v1/messages' || path === '/anthropic/messages') return this.modelRequest(request, workspace, epoch);
    if (path === '/files' && request.method === 'GET') return Response.json(this.listArtifacts());
    if (path === '/files' && request.method === 'POST') {
      const bytes = await boundedBody(request, Number(this.env.MAX_FILE_BYTES));
      return Response.json(await this.putArtifact(decodeURIComponent(request.headers.get('x-filename') ?? ''), bytes, request.headers.get('content-type') ?? 'application/octet-stream', request.headers.get('x-file-kind') === 'attachment' ? 'attachment' : 'generated',epoch));
    }
    if (path.startsWith('/files/') && request.method === 'GET') return this.artifact(path.slice(7));
    const body: unknown = request.method === 'POST' ? JSON.parse(new TextDecoder().decode(await boundedBody(request, 4 * 1024 * 1024))) : {};
    if(epoch!==await this.ctx.storage.get('epoch'))return new Response('Stale runtime',{status:403});
    if (path === '/run/start') {
      const { sessionId } = z.object({ sessionId: z.string() }).parse(body);
      const result = await this.ctx.storage.transaction(async tx => {
        if (epoch !== await tx.get('epoch') || this.stopping) return { status: 403, error: 'Runtime is no longer active' };
        const current = await tx.get<{ sessionId: string; startedAt: number }>('run');
        if (current && current.sessionId !== sessionId) return { status: 409, error: 'Another task is running. Stop it or wait for it to finish.' };
        if (current && now() - current.startedAt > Number(this.env.MAX_RUN_SECONDS)) return { status: 429, error: 'Task time limit reached' };
        if (!current) await tx.put('run', { sessionId, startedAt: now() });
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
        if (run?.sessionId === sessionId) await tx.delete('run');
      });
      return Response.json({ ok: true });
    }
    if (path === '/sessions' && request.method === 'GET') return Response.json(this.store.listSessions());
    if (path === '/sessions' && request.method === 'POST') return Response.json(this.store.createSession(body));
    const match = /^\/sessions\/([^/]+)(?:\/(events|append))?$/.exec(path);
    if (match) {
      const id = decodeURIComponent(match[1]!);
      if (request.method === 'GET') return Response.json(match[2] === 'events' ? this.store.readEvents(id, Number(url.searchParams.get('offset') ?? 0), Number(url.searchParams.get('limit') ?? 1000)) : this.store.session(id));
      if (request.method === 'POST' && match[2] === 'append') return Response.json(this.store.append(id, body));
    }
    if (path === '/units/open' && request.method === 'POST') return Response.json(this.store.openUnit(body));
    const unit = /^\/units\/([a-z][a-z0-9_]*)$/.exec(path);
    if (unit) return Response.json(request.method === 'GET' ? this.store.loadUnit(unit[1]!) : this.store.mutateUnit(unit[1]!, body));
    return new Response('Operation is not permitted', { status: 403 });
  }
  private async modelRequest(request: Request, workspace: WorkspaceRecord, epoch: string): Promise<Response> {
    if (request.method !== 'POST' || !this.env.DEEPSEEK_API_KEY) return new Response('Model is not configured', { status: 503 });
    const body = z.object({ model: z.literal(this.env.DEEPSEEK_MODEL), max_tokens: z.number().int().positive().max(16384), stream: z.literal(true), messages: z.array(z.unknown()).min(1).max(2000) }).passthrough().parse(JSON.parse(new TextDecoder().decode(await boundedBody(request, 4 * 1024 * 1024))));
    if (epoch !== await this.ctx.storage.get('epoch') || this.stopping) return new Response('Stale runtime', { status: 403 });
    if (!await consumeModelRequest(this.env, workspace.organisation_id)) return new Response('Daily model request limit reached', { status: 429 });
    if (epoch !== await this.ctx.storage.get('epoch') || this.stopping) return new Response('Stale runtime', { status: 403 });
    const controller = new AbortController(); this.inflight.add(controller);
    const signal = AbortSignal.any([request.signal, controller.signal, AbortSignal.timeout(180000)]);
    const headers = new Headers({ 'Content-Type': 'application/json', 'x-api-key': this.env.DEEPSEEK_API_KEY, 'anthropic-version': '2023-06-01' });
    // Header allowlist: browser cookies and runtime-supplied credentials never leave the gateway.
    const beta = request.headers.get('anthropic-beta'); if (beta && /^[a-zA-Z0-9,._-]{1,300}$/.test(beta)) headers.set('anthropic-beta', beta);
    try {
      const upstream = await fetch('https://api.deepseek.com/anthropic/v1/messages', { method: 'POST', headers, body: JSON.stringify(body), signal, redirect: 'error' });
      if (!upstream.body) { this.inflight.delete(controller); return new Response(null, { status: upstream.status }); }
      const reader = upstream.body.getReader();
      const stream = new ReadableStream({
        pull: async c => { try { const r = await reader.read(); if (r.done) { this.inflight.delete(controller); c.close(); } else c.enqueue(r.value); } catch (e) { this.inflight.delete(controller); c.error(e); } },
        cancel: async () => { controller.abort(); this.inflight.delete(controller); await reader.cancel(); },
      });
      return new Response(stream, { status: upstream.status, headers: { 'content-type': upstream.headers.get('content-type') ?? 'text/event-stream', 'cache-control': 'no-store' } });
    } catch (error) { this.inflight.delete(controller); throw error; }
  }
  static override outboundHandlers = {
    office: async (request: Request, env: Env, context: { containerId: string; params?: unknown }) => {
      const params = z.object({ workspaceId: z.string().regex(/^[a-f0-9]{32}$/), epoch: z.string().min(20) }).parse(context.params);
      const stub = env.WORKSPACES.getByName(params.workspaceId);
      if (stub.id.toString() !== context.containerId) return new Response('Container identity mismatch', { status: 403 });
      try { return await stub.runtimeRequest(request, params.epoch); }
      catch { return Response.json({ error: 'Workspace operation failed. Reconnect or retry the task.' }, { status: 503 }); }
    },
  };
}
async function hashBytes(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))).map(b => b.toString(16).padStart(2, '0')).join('');
}
