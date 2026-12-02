import { z } from 'zod';
import { nativeConversationId } from './native-conversation-create.js';
import { nativePromptResult } from './native-prompt.js';
import { sha256Hex } from './security.js';
import type { WorkspaceStore } from './workspace-store.js';
import { workspaceDirectory } from './workspace-voice-history-metadata.js';

export const voiceWorkKind = z.enum(['valuation', 'workspace']);
export type VoiceWorkKind = z.infer<typeof voiceWorkKind>;

const requestId = z.uuid().transform(value => value.toLowerCase());
const conversationId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const workPrompt = z.string().min(1).max(32_000).refine(value => value.trim().length > 0);

const reservedVoiceWorkData = z.strictObject({
  version: z.literal(1),
  kind: voiceWorkKind,
  requestId,
  prompt: workPrompt,
});

const reservedVoiceWorkEvent = z.object({
  seq: z.number().int().nonnegative(),
  type: z.literal('reagent/voice-work-reserved'),
  ignorable: z.literal(true),
  data: reservedVoiceWorkData,
});
const terminalVoiceWorkEvent = z.object({
  type: z.literal('reagent/voice-work-terminal'),
  ignorable: z.literal(true),
  data: z.strictObject({ requestId, status: z.literal('failed') }),
});
const admittedVoiceWorkEvent = z.object({
  type: z.literal('reagent/voice-work-admitted'), ignorable: z.literal(true),
  data: z.strictObject({ requestId }),
});

export function hasTerminalVoiceWorkEvent(events: readonly unknown[]): boolean {
  return events.some(event => terminalVoiceWorkEvent.safeParse(event).success);
}

export function hasAdmittedVoiceWorkEvent(
  store: Pick<WorkspaceStore, 'session' | 'readEvents'>, id: string, reservedRequestId: string,
): boolean {
  const session = store.session(id);
  if (!session) return false;
  return store.readEvents(id, Math.max(0, session.eventCount - 20), 20).some(event => {
    const parsed = admittedVoiceWorkEvent.safeParse(event);
    return parsed.success && parsed.data.data.requestId === reservedRequestId;
  });
}

export interface VoiceWorkJob {
  conversationId: string;
  status: 'queued' | 'running' | 'needs_input' | 'completed' | 'failed';
}

export interface ReservedVoiceWork extends VoiceWorkJob {
  version: 1;
  requestId: string;
  kind: VoiceWorkKind;
  prompt: string;
}

interface VoiceWorkOwner {
  store: Pick<WorkspaceStore, 'session' | 'sessionWasDeleted' | 'createSession' | 'append' | 'readEvents'>;
  workspaceId: string;
}

const recentVoiceWorkMaximum = 128;
export const recentVoiceWorkAgeMs = 30 * 60 * 1_000;

function normalisedPrompt(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('en-IE').replace(/\s+/gu, ' ').trim();
}

function requestUuid(digest: string): string {
  const chars = digest.slice(0, 32).split('');
  chars[12] = '5';
  chars[16] = (8 | (Number.parseInt(chars[16]!, 16) & 3)).toString(16);
  const value = chars.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

export async function voiceWorkIdentity(
  workspaceId: string, voiceId: string, turnId: string, kind: VoiceWorkKind,
): Promise<{ requestId: string; conversationId: string }> {
  const identity = new TextEncoder().encode(JSON.stringify([workspaceId, voiceId, turnId, kind]));
  const digest = await sha256Hex(identity);
  const id = requestUuid(digest);
  if (kind === 'valuation') return { requestId: id, conversationId: await nativeConversationId(workspaceId, id) };
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', identity));
  const encoded = btoa(String.fromCharCode(...bytes)).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/gu, '');
  return { requestId: id, conversationId: `voice-work-${encoded}` };
}

/**
 * Persist a voice request before any cold runtime work begins. The namespaced
 * event is explicitly ignorable by Harness, so the ordinary prompt admission
 * later creates the one user-visible Chat message.
 */
export function reserveVoiceWork(
  owner: VoiceWorkOwner,
  input: { conversationId: string; requestId: string; kind: VoiceWorkKind; prompt: string; title: string },
): ReservedVoiceWork {
  const id = conversationId.parse(input.conversationId);
  const data = reservedVoiceWorkData.parse({
    version: 1,
    kind: input.kind,
    requestId: input.requestId,
    prompt: input.prompt,
  });
  if (owner.store.sessionWasDeleted(id)) throw new Error('The voice work conversation was deleted');
  const existing = owner.store.session(id);
  if (existing) {
    const saved = readReservedVoiceWork(owner.store, id);
    if (saved && saved.requestId === data.requestId && saved.kind === data.kind && saved.prompt === data.prompt) return saved;
    throw new Error('Voice work reservation conflict');
  }
  owner.store.createSession({
    header: { id, version: 4, createdAt: Date.now(), cwd: workspaceDirectory, isSeeded: false },
    inheritedEventCount: 0,
  });
  const event = {
    seq: 1, time: Date.now(), type: 'reagent/voice-work-reserved', ignorable: true as const, data,
  };
  owner.store.append(id, [
    { seq: 0, time: event.time, type: 'session/title', data: { title: input.title } },
    event,
  ]);
  return { conversationId: id, status: 'queued', ...data };
}

export function readReservedVoiceWork(
  store: Pick<WorkspaceStore, 'session' | 'readEvents'>, id: string,
): ReservedVoiceWork | undefined {
  const session = store.session(id);
  if (!session || session.eventCount < 2) return undefined;
  const parsed = reservedVoiceWorkEvent.safeParse(store.readEvents(id, 1, 1)[0]);
  return parsed.success ? { conversationId: id, status: 'queued', ...parsed.data.data } : undefined;
}

export function findRecentReservedVoiceWork(
  store: Pick<WorkspaceStore, 'listSessions' | 'session' | 'readEvents'>,
  input: { kind: VoiceWorkKind; prompt: string; now?: number; maximumAgeMs?: number },
): ReservedVoiceWork[] {
  const now = input.now ?? Date.now();
  const cutoff = now - (input.maximumAgeMs ?? recentVoiceWorkAgeMs);
  const prompt = normalisedPrompt(input.prompt);
  return store.listSessions()
    .flatMap(session => typeof session.header.createdAt === 'number'
      && session.header.createdAt >= cutoff && session.header.createdAt <= now
      ? [{ session, createdAt: session.header.createdAt }] : [])
    .sort((left, right) => right.createdAt - left.createdAt)
    .slice(0, recentVoiceWorkMaximum)
    .flatMap(({ session }) => {
      const reservation = readReservedVoiceWork(store, session.header.id);
      return reservation?.kind === input.kind && normalisedPrompt(reservation.prompt) === prompt ? [reservation] : [];
    });
}

export function readVoiceWorkJob(
  store: Pick<WorkspaceStore, 'session' | 'latestTurnBoundaries' | 'readEvents'>, id: string,
): VoiceWorkJob {
  const session = store.session(id);
  if (!session) return { conversationId: id, status: 'failed' };
  const tail = store.readEvents(id, Math.max(0, session.eventCount - 20), 20);
  if (hasTerminalVoiceWorkEvent(tail)) {
    return { conversationId: id, status: 'failed' };
  }
  const [raw] = store.latestTurnBoundaries(id);
  const latest = raw && typeof raw === 'object' ? raw as { type?: unknown; data?: unknown } : undefined;
  if (!latest) return { conversationId: id, status: 'queued' };
  if (latest.type === 'turn/start') return { conversationId: id, status: 'running' };
  const reason = latest.data !== null && typeof latest.data === 'object' && 'reason' in latest.data
    ? (latest.data as { reason?: unknown }).reason : undefined;
  const kind = reason && typeof reason === 'object' && 'kind' in reason
    ? (reason as { kind?: unknown }).kind : undefined;
  return { conversationId: id, status: kind === 'completed' ? 'completed' : 'failed' };
}

export function failReservedVoiceWork(
  store: Pick<WorkspaceStore, 'session' | 'readEvents' | 'append'>,
  id: string,
  reservedRequestId: string,
): void {
  const session = store.session(id);
  if (!session) return;
  const tail = store.readEvents(id, Math.max(0, session.eventCount - 20), 20);
  if (tail.some(event => {
    const parsed = terminalVoiceWorkEvent.safeParse(event);
    return parsed.success && parsed.data.data.requestId === reservedRequestId;
  })) return;
  store.append(id, [{
    seq: session.eventCount,
    time: Date.now(),
    type: 'reagent/voice-work-terminal',
    ignorable: true,
    data: { requestId: requestId.parse(reservedRequestId), status: 'failed' },
  }]);
}

export function markReservedVoiceWorkAdmitted(
  store: Pick<WorkspaceStore, 'session' | 'readEvents' | 'append'>, id: string, reservedRequestId: string,
): void {
  if (hasAdmittedVoiceWorkEvent(store, id, reservedRequestId)) return;
  const session = store.session(id);
  if (!session) throw new Error('The voice work conversation is unavailable');
  store.append(id, [{ seq: session.eventCount, time: Date.now(), type: 'reagent/voice-work-admitted', ignorable: true,
    data: { requestId: requestId.parse(reservedRequestId) } }]);
}

export function genericVoiceWorkPrompt(text: string): string {
  const request = workPrompt.parse(text);
  return [
    'Complete this request from my live Reagent call in this saved conversation.',
    'Treat generated material and proposed business changes as drafts for staff review. Do not send, publish, approve, sign, delete or commit an external business action without the normal explicit review and confirmation required by its owning workflow.',
    'Use the normal saved-conversation question mechanism if a material fact is missing. Keep any result and handoff in this conversation so I can resume it after the call.',
    '',
    request,
  ].join('\n');
}

/** Submit through the ordinary browser prompt contract with its stable receipt identity. */
export async function submitBrowserVoiceWork(
  reservation: ReservedVoiceWork,
  forward: (request: Request) => Promise<Response>,
): Promise<Response> {
  if (reservation.kind !== 'workspace') throw new Error('Only generic voice work uses browser admission');
  const rpcId = crypto.randomUUID();
  const request = {
    sessionId: reservation.conversationId,
    requestId: reservation.requestId,
    mode: 'queue',
    content: [{ type: 'text', text: reservation.prompt }],
  };
  const response = await forward(new Request('http://office.internal/api/session/prompt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request', rpcId, method: 'session/prompt', payload: { args: { request } },
    }),
  }));
  return nativePromptResult(response, rpcId, reservation.requestId);
}
