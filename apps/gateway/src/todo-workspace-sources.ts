import { estateDemoMail } from './email-mock.js';
import { isLiveVoiceIdentity } from './live-voice-identity.js';
import type { TodoSource } from './todo-sources.js';
import type { WorkspaceStore } from './workspace-store.js';

/** A durable, human-visible text message that may be linked from To-Do. */
export function todoCaptureMessage(event: unknown): { sequence: number; label: string } | undefined {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return undefined;
  const value = event as { seq?: unknown; type?: unknown; surfaceOp?: unknown; data?: unknown };
  if (!Number.isSafeInteger(value.seq) || (value.seq as number) < 0 || value.surfaceOp !== 'append'
    || (value.type !== 'user/message' && value.type !== 'assistant/message')
    || !value.data || typeof value.data !== 'object' || Array.isArray(value.data)) return undefined;
  const data = value.data as { source?: { kind?: unknown }; content?: unknown; message?: { content?: unknown } };
  if (value.type === 'user/message' && data.source?.kind !== 'user') return undefined;
  const blocks = value.type === 'user/message' ? data.content : data.message?.content;
  if (!Array.isArray(blocks)) return undefined;
  let text = '';
  for (const block of blocks) {
    if (!block || typeof block !== 'object' || (block as { type?: unknown }).type !== 'text' || typeof (block as { text?: unknown }).text !== 'string') continue;
    const part = (block as { text: string }).text.trim().replace(/\s+/gu, ' ');
    if (!part) continue;
    text = text ? `${text} ${part}` : part;
    if (text.length >= 140) break;
  }
  const limit = (text.codePointAt(139) ?? 0) > 0xffff ? 139 : 140;
  text = text.slice(0, limit).trimEnd().replace(/[\uD800-\uDFFF]/gu, '\ufffd');
  return text ? { sequence: value.seq as number, label: `${value.type === 'user/message' ? 'You' : 'Assistant'}: ${text}` } : undefined;
}

export function todoMessagePageResponse(store: WorkspaceStore, sessionId: string, before?: number): Response {
  try {
    if (!isTodoMessageSession(store, sessionId)) throw new Error('Session is unavailable');
    const page = store.todoMessageEvents(sessionId, before);
    const messages = page.events.flatMap(event => {
      const item = todoCaptureMessage(event);
      return item ? [item] : [];
    });
    const replaced = store.replacedMessageSequences(sessionId, messages.map(item => item.sequence));
    return Response.json({ messages: messages.filter(item => !replaced.has(item.sequence)), nextBefore: page.nextBefore },
      { headers: { 'cache-control': 'private, no-store' } });
  } catch {
    return Response.json({ error: { code: 'not_found', message: 'Conversation is unavailable.' } }, { status: 404, headers: { 'cache-control': 'private, no-store' } });
  }
}

function isTodoMessageSession(store: WorkspaceStore, id: string): boolean {
  if (isLiveVoiceIdentity(id)) return false;
  const session = store.session(id);
  return !!session && session.header.origin !== 'subagent' && !session.header.parentSession
    && session.header.blank !== true;
}

export function todoMessageSourceExists(source: TodoSource, store: WorkspaceStore): boolean {
  if (!source.parentId || !/^(0|[1-9][0-9]{0,8})$/u.test(source.id)) return false;
  const sequence = Number(source.id);
  try {
    if (!isTodoMessageSession(store, source.parentId)) return false;
    const [event] = store.readEvents(source.parentId, sequence, 1);
    return todoCaptureMessage(event)?.sequence === sequence
      && !store.replacedMessageSequences(source.parentId, [sequence]).has(sequence);
  } catch { return false; }
}

/** Check private workspace identities through their existing owners. */
export async function resolveTodoWorkspaceSource(source: TodoSource, owner: {
  readonly calendarRequest: (request: Request) => Promise<Response>;
  readonly artifact: (id: string) => Promise<Response>;
  readonly store: WorkspaceStore;
}): Promise<boolean> {
  if (source.type === 'calendar') {
    const response = await owner.calendarRequest(new Request(`https://office.internal/calendar-mock/events/${encodeURIComponent(source.id)}`));
    if (!response.ok) return false;
    const value = await response.json().catch(() => null) as { event?: { id?: unknown; calendarId?: unknown } } | null;
    return value?.event?.id === source.id && (!source.parentId || value.event.calendarId === source.parentId);
  }
  if (source.type === 'file') {
    const response = await owner.artifact(source.id);
    await response.body?.cancel();
    return response.ok;
  }
  if (source.type === 'message') return todoMessageSourceExists(source, owner.store);
  if (source.type === 'email' && source.parentId === 'inbox@estate-demo.example.com') {
    const response = estateDemoMail(new Request(`https://office.internal/email-demo/v0/inboxes/${encodeURIComponent(source.parentId)}/messages/${encodeURIComponent(source.id)}`));
    return response.ok;
  }
  return false;
}
