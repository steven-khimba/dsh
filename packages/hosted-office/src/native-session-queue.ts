import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-api-session-controller';
import type { QueueAction } from '@deepseek-ai/dsh-api-session-controller/types';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import { gateway } from './client.js';
import { isReservedVolatileIdentity, type RemotePersistence } from './persistence.js';

const maximumRequestBytes = 256 * 1024;
const maximumPageBytes = 768 * 1024;
const maximumEventCount = 50_000;
const maximumTextLength = 32_000;
const maximumItemIdLength = 256;
const maximumPageSize = 10;
const admissionPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const revisionPattern = /^[0-9a-f]{64}$/u;
const cursorPattern = /^([1-9][0-9]{0,4})\.([a-f0-9]{64})$/u;

class QueueError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const invalidInput = () => new QueueError(400, 'invalid_request', 'The queue request is invalid.');
const unauthorised = () => new QueueError(401, 'authentication_required', 'Sign in to continue.');
const changed = () => new QueueError(409, 'queue_changed', 'The queue changed. Refresh it and try again.');
const unavailable = () => new QueueError(503, 'service_unavailable', 'The queue is temporarily unavailable.');
const unconfirmed = () => new QueueError(503, 'queue_unconfirmed', 'The queue change could not be confirmed. Refresh the queue.');

type Placement = 'queued' | 'steering';
type QueueLocation = { readonly message: UserMessage; readonly placement: Placement };
type QueueItem = {
  id: string; revision: string; text: string; placement: Placement; canEdit: boolean; canSteer: boolean; hasAttachments: boolean;
};
type QueueCursor = { offset: number; tag: string };
type QueueInput = { sessionId: SessionId } & (
  { kind: 'list'; cursor?: QueueCursor } | { kind: 'edit' | 'remove' | 'steer'; itemId: string; expectedRevision: string; action: QueueAction }
);

async function queueInput(req: IncomingMessage): Promise<QueueInput> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk as Uint8Array);
    length += bytes.byteLength;
    if (length > maximumRequestBytes) throw new QueueError(413, 'size_limit', 'The queue request is too large.');
    chunks.push(bytes);
  }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Buffer.concat(chunks))) as unknown; }
  catch { throw invalidInput(); }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalidInput();
  const { conversationId, kind, cursor, itemId, expectedRevision, text } = value as Record<string, unknown>;
  const keys = Object.keys(value).length;
  if (typeof conversationId !== 'string' || !conversationId.length || conversationId.length > 256) throw invalidInput();
  const sessionId = conversationId as SessionId;
  if (kind === 'list') {
    if (keys === 2) return { sessionId, kind };
    if (keys !== 3 || typeof cursor !== 'string' || cursor.length > 70) throw invalidInput();
    const parts = cursorPattern.exec(cursor);
    const offset = Number(parts?.[1]);
    if (!parts || parts[0] !== cursor || offset > maximumEventCount) throw invalidInput();
    return { sessionId, kind, cursor: { offset, tag: parts[2]! } };
  }
  if (typeof itemId !== 'string' || !itemId.length || itemId.length > maximumItemIdLength
    || typeof expectedRevision !== 'string' || expectedRevision.length !== 64 || !revisionPattern.test(expectedRevision)) throw invalidInput();
  if ((kind === 'remove' || kind === 'steer') && keys === 4) {
    return { sessionId, kind, itemId, expectedRevision, action: { kind } };
  }
  if (kind === 'edit' && keys === 5 && typeof text === 'string' && text.length <= maximumTextLength && text.trim()) {
    return { sessionId, kind, itemId, expectedRevision, action: { kind, content: [{ type: 'text', text }] } };
  }
  throw invalidInput();
}

async function checkAuthority(admissionId: string, sessionId: SessionId, signal: AbortSignal): Promise<void> {
  const response = await fetch(new URL('/native-rename/authority', gateway()), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ admissionId, conversationId: sessionId }), signal,
  });
  if (response.status === 204) return;
  await response.body?.cancel().catch(() => {});
  if (response.status === 401) throw unauthorised();
  throw unavailable();
}

function humanItem(message: UserMessage): boolean {
  return message.role === 'user' && (message.source.kind === 'user' || message.source.kind === 'retry')
    && message.id.length > 0 && message.id.length <= maximumItemIdLength;
}

function* pendingItems(agent: Agent): Iterable<QueueLocation> {
  for (const message of agent.inbox.nextTurn) if (humanItem(message)) yield { message, placement: 'queued' };
  for (const message of agent.inbox.nextStep) if (humanItem(message)) yield { message, placement: 'steering' };
}

function itemText(message: UserMessage) {
  let text = '';
  let clipped = false;
  let nonText = false;
  let hasAttachments = false;
  for (const block of message.content) {
    if (block.type !== 'text') {
      nonText = true;
      if (block.type === 'image' || block.type === 'file') hasAttachments = true;
      continue;
    }
    if (clipped) continue;
    const separator = text.length ? '\n' : '';
    const remaining = maximumTextLength - text.length;
    clipped = separator.length + block.text.length > remaining;
    text += separator.slice(0, remaining) + block.text.slice(0, Math.max(0, remaining - separator.length));
  }
  if (clipped) text = `${text.slice(0, -1).replace(/[\uD800-\uDBFF]$/u, '')}…`;
  // Unicode mode matches lone surrogates without splitting any valid supplementary character.
  const safeText = text.replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  return { text: safeText, canEdit: !clipped && !nonText && safeText === text && text.trim().length > 0, hasAttachments };
}

function queuePage(agent: Agent, offset: number, project: (location: QueueLocation) => QueueItem) {
  const items: QueueItem[] = [];
  let index = 0;
  let size = 0;
  for (const location of pendingItems(agent)) {
    if (index < offset) { index += 1; continue; }
    if (items.length >= maximumPageSize) return { items, nextOffset: index, available: true };
    const item = project(location);
    size += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (size > maximumPageBytes) return { items, nextOffset: index, available: true };
    items.push(item);
    index += 1;
  }
  return { items, nextOffset: null, available: true };
}

function json(res: ServerResponse, status: number, data: object): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
  res.end(JSON.stringify(data));
}

/** A scoped projection and CAS bridge into the ordinary web queue controller. */
export function installNativeSessionQueue(ctx: Context, persistence: RemotePersistence, quiescing: () => boolean) {
  const secret = randomBytes(32);
  // Inbox splices retain the committed, frozen message objects. An edit inserts a new object.
  const identities = new WeakMap<Agent | UserMessage, string>();
  const identity = (value: Agent | UserMessage) => {
    const known = identities.get(value);
    if (known) return known;
    const id = randomUUID();
    identities.set(value, id);
    return id;
  };
  const membership = (sessionId: SessionId, agent: Agent) => {
    const mac = createHmac('sha256', secret).update(`queue-membership:${sessionId}:${identity(agent)}:`);
    for (const { message, placement } of pendingItems(agent)) mac.update(`${placement}:${identity(message)}:`);
    return mac.digest('hex');
  };
  const cursorTag = (membershipTag: string, offset: number) =>
    createHmac('sha256', secret).update(`queue-cursor:${membershipTag}:${offset}`).digest('hex');
  return ctx.webServer.register({ kind: 'exact', path: '/__office/native-session-queue', handler: async (req, res) => {
    try {
      if (req.method !== 'POST') throw new QueueError(405, 'invalid_request', 'The queue request requires POST.');
      if (quiescing()) throw unavailable();
      const admissionId = req.headers['x-office-conversation-admission'];
      if (typeof admissionId !== 'string' || admissionId.length !== 36 || !admissionPattern.test(admissionId)) throw unauthorised();
      const input = await queueInput(req);
      const { sessionId } = input;
      if (isReservedVolatileIdentity(sessionId)) throw changed();
      if (quiescing() || res.destroyed) throw unavailable();
      const signal = AbortSignal.timeout(30_000);
      await checkAuthority(admissionId, sessionId, signal);
      if (quiescing() || res.destroyed) throw unavailable();
      const agent = ctx.agents.get(sessionId);
      if (!agent || ctx.sessions.get(sessionId) !== agent.session || agent.session.header.origin === 'subagent') {
        if (input.kind !== 'list' || input.cursor) throw changed();
        json(res, 200, { items: [], nextCursor: null, available: false });
        return;
      }
      const session = agent.session;
      const stillAttached = () => ctx.agents.get(sessionId) === agent && ctx.sessions.get(sessionId) === session;
      const { openTurnStartSeq, lastTurn } = ctx.agents.turnBoundaryOf(session);
      const status = agent.status;
      const project = ({ message, placement }: QueueLocation): QueueItem => ({
        id: message.id, placement, ...itemText(message), canSteer: placement === 'queued' && status === 'running' && openTurnStartSeq !== null,
        revision: createHmac('sha256', secret).update(JSON.stringify([
          sessionId, identity(agent), identity(message), placement, status, openTurnStartSeq, lastTurn,
        ])).digest('hex'),
      });
      if (input.kind === 'list') {
        let membershipTag: string | undefined;
        if (input.cursor) {
          membershipTag = membership(sessionId, agent);
          if (input.cursor.tag !== cursorTag(membershipTag, input.cursor.offset)) throw changed();
        }
        const { items, nextOffset, available } = queuePage(agent, input.cursor?.offset ?? 0, project);
        const nextCursor = nextOffset === null ? null : `${nextOffset}.${cursorTag(membershipTag ?? membership(sessionId, agent), nextOffset)}`;
        json(res, 200, { items, nextCursor, available });
        return;
      }
      let target: QueueLocation | undefined;
      for (const location of pendingItems(agent)) {
        if (location.message.id === input.itemId) { target = location; break; }
      }
      if (!target) throw changed();
      const current = project(target);
      if (current.revision !== input.expectedRevision || (input.kind === 'edit' && !current.canEdit)
        || (input.kind === 'steer' && !current.canSteer)) throw changed();
      if (session.seq + (input.kind === 'steer' ? 2 : 1) > maximumEventCount) {
        throw new QueueError(409, 'conversation_history_limit', 'This conversation reached its history limit.');
      }
      if (!persistence.canFlushSession(sessionId)) throw unavailable();
      // The pinned command reaches the inbox synchronously for an attached Agent. No await may split this check and invocation.
      try {
        const group = input.kind === 'steer' ? persistence.prepareNativeSteer(sessionId, session.seq, target.message.id) : undefined;
        const mutation = ctx.sessionController.updateQueue({ sessionId, itemId: target.message.id, action: input.action });
        const requiredEventCount = session.seq;
        let grouped: boolean;
        try { grouped = group?.(requiredEventCount) ?? true; }
        catch (error) { await mutation.catch(() => {}); throw error; }
        const receipt = await mutation;
        if (!grouped || !stillAttached()) throw unconfirmed();
        const storedEventCount = await persistence.flushSession(sessionId, signal);
        if (!stillAttached() || storedEventCount < requiredEventCount) throw unconfirmed();
        if (!res.destroyed) json(res, 200, receipt);
      } catch { throw unconfirmed(); }
    } catch (error) {
      if (res.destroyed) return;
      const failure = error instanceof QueueError ? error : unavailable();
      json(res, failure.status, { error: failure.message, code: failure.code });
    }
  } });
}
