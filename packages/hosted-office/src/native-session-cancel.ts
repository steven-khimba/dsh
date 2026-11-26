import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-api-session-controller';
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session';
import { gateway } from './client.js';
import { isReservedVolatileIdentity } from './persistence.js';

const maximumRequestBytes = 8192;
const maximumEventCount = 50_000;
const admissionPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

class CancelError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const invalidInput = () => new CancelError(400, 'invalid_request', 'The response stop request is invalid.');
const unauthorised = () => new CancelError(401, 'authentication_required', 'Sign in to continue.');
const changed = () => new CancelError(409, 'turn_changed', 'This response has already ended or changed.');
const unavailable = () => new CancelError(503, 'service_unavailable', 'The response stop could not be confirmed. Try again.');

async function cancelInput(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk as Uint8Array);
    length += bytes.byteLength;
    if (length > maximumRequestBytes) throw new CancelError(413, 'size_limit', 'The response stop request is too large.');
    chunks.push(bytes);
  }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Buffer.concat(chunks))) as unknown; }
  catch { throw invalidInput(); }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length !== 3) throw invalidInput();
  const { conversationId, turnSequence, turnStartedAt } = value as Record<string, unknown>;
  if (typeof conversationId !== 'string' || conversationId.length < 1 || conversationId.length > 256
    || typeof turnSequence !== 'number' || !Number.isSafeInteger(turnSequence) || turnSequence < 0 || turnSequence >= maximumEventCount
    || typeof turnStartedAt !== 'number' || !Number.isSafeInteger(turnStartedAt) || turnStartedAt < 0) throw invalidInput();
  return { sessionId: conversationId as SessionId, turnSequence: SessionSeq(turnSequence), turnStartedAt };
}

async function checkCancelAuthority(admissionId: string, sessionId: SessionId, signal: AbortSignal): Promise<void> {
  const response = await fetch(new URL('/native-rename/authority', gateway()), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ admissionId, conversationId: sessionId }), signal,
  });
  if (response.status === 204) return;
  await response.body?.cancel();
  if (response.status === 401) throw unauthorised();
  throw unavailable();
}

function json(res: ServerResponse, status: number, data: object): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
  res.end(JSON.stringify(data));
}

/** Apply the existing Web Stop command only to the exact observed response. */
export function installNativeSessionCancel(ctx: Context, quiescing: () => boolean) {
  return ctx.webServer.register({ kind: 'exact', path: '/__office/native-session-cancel', handler: async (req, res) => {
    try {
      if (req.method !== 'POST') throw new CancelError(405, 'invalid_request', 'Stopping a response requires POST.');
      if (quiescing()) throw unavailable();
      const admissionId = req.headers['x-office-conversation-admission'];
      if (typeof admissionId !== 'string' || admissionId.length !== 36 || !admissionPattern.test(admissionId)) throw unauthorised();
      const { sessionId, turnSequence, turnStartedAt } = await cancelInput(req);
      if (isReservedVolatileIdentity(sessionId)) throw changed();
      if (quiescing() || res.destroyed) throw unavailable();
      const agent = ctx.agents.get(sessionId);
      if (!agent || agent.status !== 'running') throw changed();
      const session = agent.session;
      const sameTurn = () => ctx.agents.get(sessionId) === agent && ctx.sessions.get(sessionId) === session
        && agent.status === 'running' && session.isOwnSeq(turnSequence)
        && ctx.agents.turnBoundaryOf(session).openTurnStartSeq === turnSequence;
      if (!sameTurn()) throw changed();
      const signal = AbortSignal.timeout(30_000);
      {
        // Followers can receive committed live events before the persistence writer flushes.
        using live = await ctx.sessionQuery.observeSession(sessionId, { signal, projectionMode: 'none' });
        const start = live.source === 'live' ? live.events[turnSequence] : undefined;
        if (start?.type !== 'turn/start' || start.seq !== turnSequence || start.time !== turnStartedAt) throw changed();
      }
      if (quiescing() || res.destroyed) throw unavailable();
      if (!sameTurn()) throw changed();
      await checkCancelAuthority(admissionId, sessionId, signal);
      if (quiescing() || res.destroyed) throw unavailable();
      if (!sameTurn()) throw changed();
      // The same immutable log slot remains open. The controller cancels synchronously and keeps the inbox.
      json(res, 200, ctx.sessionController.cancel({ sessionId }));
    } catch (error) {
      if (res.destroyed) return;
      const failure = error instanceof CancelError ? error : unavailable();
      json(res, failure.status, { error: failure.message, code: failure.code });
    }
  } });
}
