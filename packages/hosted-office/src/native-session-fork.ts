import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import { type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session';
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork';
import { SessionQueryError } from '@deepseek-ai/dsh-session-query';
import type {} from '@deepseek-ai/dsh-workspace';
import { gateway } from './client.js';
import { isReservedVolatileIdentity, type RemotePersistence } from './persistence.js';

const maximumEvents = 50_000;
const admissionPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const childPattern = /^ios-[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;

class ForkError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const unavailable = () => new ForkError(503, 'service_unavailable', 'Conversation fork could not be confirmed. Try again.');
const unauthorised = () => new ForkError(401, 'authentication_required', 'Sign in to continue.');
const invalid = () => new ForkError(400, 'invalid_request', 'Invalid conversation fork request.');
const conflict = () => new ForkError(409, 'revision_conflict', 'The conversation changed. Review it before forking.');
const missing = () => new ForkError(404, 'conversation_unavailable', 'Conversation is unavailable.');

async function forkInput(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk as Uint8Array);
    bytes += buffer.byteLength;
    if (bytes > 4096) throw new ForkError(413, 'size_limit', 'Conversation fork request is too large.');
    chunks.push(buffer);
  }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Buffer.concat(chunks))) as unknown; }
  catch { throw invalid(); }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length !== 3) throw invalid();
  const { conversationId, sourceId, expectedRevision } = value as Record<string, unknown>;
  if (typeof conversationId !== 'string' || conversationId.length !== 47 || !childPattern.test(conversationId)
    || typeof sourceId !== 'string' || sourceId.length < 1 || sourceId.length > 256 || sourceId === conversationId
    || typeof expectedRevision !== 'string') throw invalid();
  const sequence = Number(expectedRevision);
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > maximumEvents || String(sequence) !== expectedRevision) throw invalid();
  return { id: conversationId as SessionId, sourceId: sourceId as SessionId, sequence, expectedRevision };
}

async function checkAuthority(admissionId: string, conversationId: SessionId, signal: AbortSignal): Promise<void> {
  const response = await fetch(new URL('/native-rename/authority', gateway()), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ admissionId, conversationId }), signal,
  });
  if (response.status === 204) return;
  await response.body?.cancel().catch(() => {});
  if (response.status === 401) throw unauthorised();
  throw unavailable();
}

async function commitFork(body: object, signal: AbortSignal): Promise<void> {
  const response = await fetch(new URL('/native-forks/commit', gateway()), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  if (response.status === 200) {
    await response.body?.cancel().catch(() => {});
    return;
  }
  const raw: unknown = await response.json().catch(() => null);
  const error = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {};
  if (response.status === 401) throw unauthorised();
  if (response.status === 404 && error.code === 'conversation_unavailable') throw missing();
  if ((response.status === 409 || response.status === 410) && typeof error.code === 'string') {
    const message = typeof error.message === 'string' ? error.message : error.error;
    if (typeof message === 'string' && message.length > 0 && message.length <= 512) {
      throw new ForkError(response.status, error.code, message);
    }
  }
  throw unavailable();
}

/** The pinned SessionController's omitted-boundary rule, before any prompt of the next turn. */
function completedBoundary(events: readonly SessionEvent[]) {
  const lastTurn = events.findLast(event => event.type === 'turn/end');
  if (!lastTurn) throw new ForkError(409, 'fork_unavailable', 'Complete a conversation turn before forking.');
  let boundary = lastTurn.seq;
  for (let index = boundary + 1; index < events.length; index += 1) {
    const next = events[index]!;
    if (next.type === 'turn/start' || next.type === 'agent/inbox/spliced'
      || (next.type === 'user/message' && next.surfaceOp === 'append')) break;
    boundary = next.seq;
  }
  return boundary;
}

async function prepareFork(ctx: Context, sourceId: SessionId, sequence: number, signal: AbortSignal) {
  if (isReservedVolatileIdentity(sourceId)) throw missing();
  try {
    using source = await ctx.sessionQuery.observeSession(sourceId, { signal });
    if (source.header.id !== sourceId || source.header.origin === 'subagent') throw missing();
    if (source.cursor + 1 !== sequence) throw conflict();
    if (!source.header.cwd) throw new ForkError(409, 'fork_unavailable', 'This conversation cannot be resumed as a fork.');
    const boundary = completedBoundary(source.events);
    const inheritedEventCount = boundary + 1;
    if (inheritedEventCount >= maximumEvents) {
      throw new ForkError(409, 'conversation_history_limit', 'This fork would exceed the conversation history limit.');
    }
    const seed = buildForkSeed(source.events, boundary);
    if (seed.length > maximumEvents) {
      throw new ForkError(409, 'conversation_history_limit', 'This fork would exceed the conversation history limit.');
    }
    const suffix = seed.slice(inheritedEventCount);
    const projections = source.projections?.values;
    const currentPreset = projections && 'agentPreset' in projections ? projections.agentPreset : undefined;
    const preset = currentPreset ?? source.header.agentPreset;
    return { inheritedEventCount, suffix, ...(typeof preset === 'string' && preset ? { agentPreset: preset } : {}) };
  } catch (error) {
    if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') throw missing();
    throw error;
  }
}

type Summary = NonNullable<Awaited<ReturnType<RemotePersistence['durableSummary']>>>;

async function confirmedFork(persistence: RemotePersistence, stored: Summary | null, id: SessionId, signal: AbortSignal) {
  if (!stored || stored.header?.id !== id || !stored.header.isSeeded || stored.header.origin === 'subagent'
    || !Number.isSafeInteger(stored.header.createdAt) || stored.header.createdAt < 0
    || !Number.isSafeInteger(stored.eventCount) || stored.eventCount > maximumEvents
    || !Number.isSafeInteger(stored.inheritedEventCount) || stored.inheritedEventCount < 1
    || stored.eventCount <= stored.inheritedEventCount || stored.revision !== String(stored.eventCount)
    || typeof stored.title !== 'string') throw unavailable();
  const marker = await persistence.readDurableEvent(id, stored.inheritedEventCount, signal);
  if (marker?.type !== 'session/end-seed' || marker.seq !== stored.inheritedEventCount || !marker.data.inherited) throw unavailable();
  const title = stored.title.trim() || 'Untitled conversation';
  return { id, title: title.length <= 200 ? title : `${title.slice(0, 199)}…`,
    createdAt: stored.header.createdAt, eventCount: stored.eventCount, revision: stored.revision };
}

async function attachFork(ctx: Context, id: SessionId, sourceId: SessionId, child: Summary | null) {
  const workspaces = ctx.workspaceRegistry.list();
  if (ctx.workspaceRegistry.archivedSessionIds.includes(id)
    || workspaces.some(workspace => workspace.sessionIds.includes(id))) return;
  const sourceWorkspace = workspaces.find(workspace => workspace.sessionIds.includes(sourceId));
  if (sourceWorkspace && sourceWorkspace.path === child?.header.cwd) await sourceWorkspace.attachSession(id);
}

function json(res: ServerResponse, status: number, data: object): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
  res.end(JSON.stringify(data));
}

export function installNativeSessionFork(ctx: Context, persistence: RemotePersistence, quiescing: () => boolean) {
  return ctx.webServer.register({ kind: 'exact', path: '/__office/native-session-fork', handler: async (req, res) => {
    try {
      if (req.method !== 'POST') throw new ForkError(405, 'invalid_request', 'Conversation fork requires POST.');
      if (quiescing()) throw unavailable();
      const admissionId = req.headers['x-office-conversation-admission'];
      if (typeof admissionId !== 'string' || admissionId.length !== 36 || !admissionPattern.test(admissionId)) throw unauthorised();
      const { id, sourceId, sequence, expectedRevision } = await forkInput(req);
      const signal = AbortSignal.timeout(55_000);
      const existing = await persistence.durableSummary(id, signal);
      const source = existing ? undefined : await prepareFork(ctx, sourceId, sequence, signal).then(
        seed => ({ seed }), (error: unknown) => ({ error }),
      );
      if (quiescing() || res.destroyed) throw unavailable();
      await checkAuthority(admissionId, id, signal);
      if (quiescing() || res.destroyed) throw unavailable();
      if (source && 'error' in source) throw source.error;
      if (source) {
        // The Workspace owner checks the nonce and original source revision again,
        // then persists the complete seed in a single transaction.
        await commitFork({ conversationId: id, sourceId, expectedRevision, admissionId, ...source.seed }, signal);
      }
      const child = existing ?? await persistence.durableSummary(id, signal);
      const receipt = await confirmedFork(persistence, child, id, signal);
      if (quiescing() || res.destroyed) throw unavailable();
      await attachFork(ctx, id, sourceId, child);
      if (!res.destroyed) json(res, 200, receipt);
    } catch (error) {
      if (res.destroyed) return;
      const failure = error instanceof ForkError ? error : unavailable();
      json(res, failure.status, { error: failure.message, code: failure.code });
    }
  } });
}
