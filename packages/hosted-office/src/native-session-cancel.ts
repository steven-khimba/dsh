import type { IncomingMessage } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-api-session-controller';
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session';
import { checkNativeAuthority, nativeAdmissionId, readBoundedJson, writeJson } from './http.js';
import { isReservedVolatileIdentity } from './persistence.js';

const maximumRequestBytes = 8192;
const maximumEventCount = 50_000;

class CancelError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

const invalidInput = () => new CancelError(400, 'invalid_request', 'The response stop request is invalid.');
const unauthorised = () => new CancelError(401, 'authentication_required', 'Sign in to continue.');
const changed = () => new CancelError(409, 'turn_changed', 'This response has already ended or changed.');
const unavailable = () => new CancelError(503, 'service_unavailable', 'The response stop could not be confirmed. Try again.');

async function cancelInput(req: IncomingMessage) {
  const value = await readBoundedJson(req, maximumRequestBytes, {
    tooLarge: () => new CancelError(413, 'size_limit', 'The response stop request is too large.'),
    invalid: invalidInput,
  });
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length !== 3) throw invalidInput();
  const { conversationId, turnSequence, turnStartedAt } = value as Record<string, unknown>;
  if (typeof conversationId !== 'string' || conversationId.length < 1 || conversationId.length > 256
    || typeof turnSequence !== 'number' || !Number.isSafeInteger(turnSequence) || turnSequence < 0 || turnSequence >= maximumEventCount
    || typeof turnStartedAt !== 'number' || !Number.isSafeInteger(turnStartedAt) || turnStartedAt < 0) throw invalidInput();
  return { sessionId: conversationId as SessionId, turnSequence: SessionSeq(turnSequence), turnStartedAt };
}

/** Apply the existing Web Stop command only to the exact observed response. */
export function installNativeSessionCancel(ctx: Context, quiescing: () => boolean) {
  return ctx.webServer.register({ kind: 'exact', path: '/__office/native-session-cancel', handler: async (req, res) => {
    try {
      if (req.method !== 'POST') throw new CancelError(405, 'invalid_request', 'Stopping a response requires POST.');
      if (quiescing()) throw unavailable();
      const admissionId = nativeAdmissionId(req, 'x-office-conversation-admission');
      if (admissionId === undefined) throw unauthorised();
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
      await checkNativeAuthority(admissionId, sessionId, signal, { unauthorised, unavailable });
      if (quiescing() || res.destroyed) throw unavailable();
      if (!sameTurn()) throw changed();
      // The same immutable log slot remains open. The controller cancels synchronously and keeps the inbox.
      writeJson(res, 200, ctx.sessionController.cancel({ sessionId }));
    } catch (error) {
      if (res.destroyed) return;
      const failure = error instanceof CancelError ? error : unavailable();
      writeJson(res, failure.status, { error: failure.message, code: failure.code });
    }
  } });
}
