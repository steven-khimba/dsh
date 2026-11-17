import { estateDemoMail } from './email-mock.js';
import type { TodoSource } from './todo-sources.js';
import type { WorkspaceStore } from './workspace-store.js';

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
  if (source.type === 'message') {
    if (!source.parentId || !/^(0|[1-9][0-9]{0,8})$/u.test(source.id)) return false;
    const sequence = Number(source.id);
    try {
      const events = owner.store.readEvents(source.parentId, sequence, 1);
      const event = events[0];
      return typeof event === 'object' && event !== null && 'seq' in event && event.seq === sequence
        && 'type' in event && (event.type === 'user/message' || event.type === 'assistant/message');
    } catch { return false; }
  }
  if (source.type === 'email' && source.parentId === 'inbox@estate-demo.example.com') {
    const response = estateDemoMail(new Request(`https://office.internal/email-demo/v0/inboxes/${encodeURIComponent(source.parentId)}/messages/${encodeURIComponent(source.id)}`));
    return response.ok;
  }
  return false;
}
