import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-api-session-controller';
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session';
import { normalizeSessionTitle } from '@deepseek-ai/dsh-session-title';
import { gateway } from './client.js';
import { isReservedVolatileIdentity, type RemotePersistence } from './persistence.js';

const maximumRequestBytes = 8192;
const maximumEventCount = 50_000;
const admissionPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
// The pinned dsh-base session-title configuration owns this UTF-8 limit.
const maximumTitleBytes = 80;

class RenameError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function invalidRename(): RenameError {
  return new RenameError(400, 'invalid_request', 'Enter a valid conversation title.');
}

function renameUnavailable(): RenameError {
  return new RenameError(503, 'service_unavailable', 'Conversation rename could not be confirmed. Try again.');
}

function missingConversation(): RenameError {
  return new RenameError(404, 'conversation_unavailable', 'Conversation is unavailable.');
}

function revisionConflict(): RenameError {
  return new RenameError(409, 'revision_conflict', 'The conversation changed. Review it before renaming.');
}

function renameUnauthorised(): RenameError {
  return new RenameError(401, 'authentication_required', 'Sign in to continue.');
}

async function checkRenameAuthority(admissionId: string, conversationId: SessionId, signal: AbortSignal): Promise<void> {
  const response = await fetch(new URL('/native-rename/authority', gateway()), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ admissionId, conversationId }), signal,
  });
  if (response.status === 204) return;
  await response.body?.cancel();
  if (response.status === 401) throw renameUnauthorised();
  throw renameUnavailable();
}

async function renameInput(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk as Uint8Array);
    length += bytes.byteLength;
    if (length > maximumRequestBytes) throw new RenameError(413, 'size_limit', 'Rename request is too large.');
    chunks.push(bytes);
  }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Buffer.concat(chunks))) as unknown; }
  catch { throw invalidRename(); }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length !== 3) {
    throw invalidRename();
  }
  const { conversationId, expectedRevision, title } = value as Record<string, unknown>;
  if (typeof expectedRevision !== 'string') throw invalidRename();
  const sequence = Number(expectedRevision);
  if (typeof conversationId !== 'string' || conversationId.length < 1 || conversationId.length > 256
    || String(sequence) !== expectedRevision || !Number.isSafeInteger(sequence) || sequence < 0 || sequence > maximumEventCount
    || typeof title !== 'string' || title.length < 1 || title.length > 512) {
    throw invalidRename();
  }
  return { id: conversationId as SessionId, sequence, title };
}

function isConfirmedRename(event: SessionEvent | undefined, sequence: number, title: string): boolean {
  return event?.type === 'session/title' && event.seq === sequence && event.data?.source?.kind === 'user'
    && Array.isArray(event.data.messageSeqs) && event.data.messageSeqs.length === 0 && event.data.title === title;
}

function json(res: ServerResponse, status: number, data: object): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
  res.end(JSON.stringify(data));
}

export function installNativeSessionRename(ctx: Context, persistence: RemotePersistence, quiescing: () => boolean) {
  return ctx.webServer.register({ kind: 'exact', path: '/__office/native-session-rename', handler: async (req, res) => {
    try {
      if (req.method !== 'POST') throw new RenameError(405, 'invalid_request', 'Conversation rename requires POST.');
      if (quiescing()) throw renameUnavailable();
      const admissionId = req.headers['x-office-rename-admission'];
      if (typeof admissionId !== 'string' || admissionId.length !== 36 || !admissionPattern.test(admissionId)) {
        throw renameUnauthorised();
      }
      const { id, sequence, title } = await renameInput(req);
      if (isReservedVolatileIdentity(id)) throw missingConversation();
      const normalized = normalizeSessionTitle(title, maximumTitleBytes);
      if (!normalized) throw new RenameError(400, 'invalid_title', 'The title must contain visible characters.');
      if (quiescing() || res.destroyed) throw renameUnavailable();
      const resolved = await ctx.sessionController.resolveAgent(id);
      const signal = AbortSignal.timeout(30_000);
      if (quiescing() || res.destroyed) throw renameUnavailable();
      await checkRenameAuthority(admissionId, id, signal);
      if (quiescing() || res.destroyed) throw renameUnavailable();
      if ('error' in resolved) {
        if (resolved.error.code === 'session/not-found') throw missingConversation();
        throw renameUnavailable();
      }
      const { session } = resolved.agent;
      if (session.seq < sequence) throw revisionConflict();
      if (session.seq > sequence) {
        await persistence.flushSession(id, signal);
        const event = await persistence.readDurableEvent(id, sequence, signal);
        if (!isConfirmedRename(event, sequence, normalized)) throw revisionConflict();
      } else {
        if (!persistence.canFlushSession(id)) throw renameUnavailable();
        if (session.seq >= maximumEventCount) {
          throw new RenameError(409, 'conversation_history_limit', 'This conversation reached its history limit.');
        }
        // No await may separate the live sequence check from the append.
        ctx.sessionTitle.rename(session, title);
      }
      if (quiescing() || res.destroyed || ctx.sessions.get(id) !== session) throw renameUnavailable();
      const current = ctx.sessionTitle.get(session);
      if (!current) throw renameUnavailable();
      const revision = session.seq;
      if (await persistence.flushSession(id, signal) < revision) throw renameUnavailable();
      if (!res.destroyed) json(res, 200, { title: current.title, revision: String(revision) });
    } catch (error) {
      if (res.destroyed) return;
      const failure = error instanceof RenameError ? error : renameUnavailable();
      json(res, failure.status, { error: failure.message, code: failure.code });
    }
  } });
}
