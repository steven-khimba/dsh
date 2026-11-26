import { realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-api-session-controller';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-workspace';
import { gateway } from './client.js';
import { withNativeCreateAdmission, type RemotePersistence } from './persistence.js';

const maximumRequestBytes = 1024;
const admissionPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const conversationPattern = /^ios-[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;

class CreateError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function createUnavailable(): CreateError {
  return new CreateError(503, 'service_unavailable', 'Conversation creation could not be confirmed. Try again.');
}

function createUnauthorised(): CreateError {
  return new CreateError(401, 'authentication_required', 'Sign in to continue.');
}

function invalidCreate(): CreateError {
  return new CreateError(400, 'invalid_request', 'Invalid conversation creation request.');
}

async function checkCreateAuthority(admissionId: string, conversationId: SessionId, signal: AbortSignal): Promise<void> {
  const response = await fetch(new URL('/native-rename/authority', gateway()), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ admissionId, conversationId }), signal,
  });
  if (response.status === 204) return;
  await response.body?.cancel().catch(() => {});
  if (response.status === 401) throw createUnauthorised();
  throw createUnavailable();
}

async function createInput(req: IncomingMessage): Promise<SessionId> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk as Uint8Array);
    length += bytes.byteLength;
    if (length > maximumRequestBytes) throw new CreateError(413, 'size_limit', 'Conversation creation request is too large.');
    chunks.push(bytes);
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Buffer.concat(chunks))) as unknown;
  } catch { throw invalidCreate(); }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length !== 1) throw invalidCreate();
  const { conversationId } = value as Record<string, unknown>;
  if (typeof conversationId !== 'string' || conversationId.length !== 47 || !conversationPattern.test(conversationId)) {
    throw invalidCreate();
  }
  return conversationId as SessionId;
}

type Summary = NonNullable<Awaited<ReturnType<RemotePersistence['durableSummary']>>>;

function confirmedSummary(summary: Summary | null, id: SessionId, cwd: string, minimumEventCount = 0) {
  if (!summary || summary.header?.id !== id || summary.header.cwd !== cwd
    || summary.header.origin === 'subagent' || summary.header.isSeeded
    || !Number.isSafeInteger(summary.header.createdAt) || summary.header.createdAt < 0
    || !Number.isSafeInteger(summary.eventCount) || summary.eventCount < minimumEventCount || summary.eventCount > 50_000
    || summary.revision !== String(summary.eventCount) || typeof summary.title !== 'string') {
    throw createUnavailable();
  }
  const title = summary.title.trim() || 'Untitled conversation';
  return { id, title: title.length <= 200 ? title : `${title.slice(0, 199)}…`,
    createdAt: summary.header.createdAt, eventCount: summary.eventCount, revision: summary.revision };
}

function json(res: ServerResponse, status: number, data: object): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'private, no-store' });
  res.end(JSON.stringify(data));
}

export function installNativeSessionCreate(ctx: Context, persistence: RemotePersistence, quiescing: () => boolean) {
  const creations = new Map<SessionId, Promise<void>>();
  return ctx.webServer.register({ kind: 'exact', path: '/__office/native-session-create', handler: async (req, res) => {
    try {
      if (req.method !== 'POST') throw new CreateError(405, 'invalid_request', 'Conversation creation requires POST.');
      if (quiescing()) throw createUnavailable();
      const admissionId = req.headers['x-office-conversation-admission'];
      if (typeof admissionId !== 'string' || admissionId.length !== 36 || !admissionPattern.test(admissionId)) {
        throw createUnauthorised();
      }
      const id = await createInput(req);
      const operation = (creations.get(id) ?? Promise.resolve()).then(async () => {
        if (quiescing() || res.destroyed) throw createUnavailable();
        const signal = AbortSignal.timeout(30_000);
        const cwd = await realpath(process.env.OFFICE_WORKSPACE_ROOT ?? process.cwd());
        const existing = await persistence.durableSummary(id, signal);
        if (quiescing() || res.destroyed) throw createUnavailable();
        await checkCreateAuthority(admissionId, id, signal);
        if (quiescing() || res.destroyed) throw createUnavailable();
        const workspaces = ctx.workspaceRegistry.list();
        const workspace = workspaces.find(candidate => candidate.path === cwd);
        if (existing) {
          const receipt = confirmedSummary(existing, id, cwd);
          if (workspace && !ctx.workspaceRegistry.archivedSessionIds.includes(id)
            && !workspaces.some(candidate => candidate.sessionIds.includes(id))) {
            await workspace.attachSession(id);
          }
          return receipt;
        }
        const created = await withNativeCreateAdmission(id, admissionId, () => ctx.sessionController.create({
          sessionId: id, ...(workspace ? { workspaceId: workspace.id } : { cwd }),
        }));
        if (created.sessionId !== id) throw createUnavailable();
        const eventCount = await persistence.flushSession(id, signal);
        return confirmedSummary(await persistence.durableSummary(id, signal), id, cwd, eventCount);
      });
      const tail = operation.then(() => undefined, () => undefined);
      creations.set(id, tail);
      try {
        const receipt = await operation;
        if (!res.destroyed) json(res, 200, receipt);
      } finally {
        if (creations.get(id) === tail) creations.delete(id);
      }
    } catch (error) {
      if (res.destroyed) return;
      const failure = error instanceof CreateError ? error : createUnavailable();
      json(res, failure.status, { error: failure.message, code: failure.code });
    }
  } });
}
