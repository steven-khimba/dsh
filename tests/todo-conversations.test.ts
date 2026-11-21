import { describe, expect, it } from 'vitest';
import { deleteTodoSessionReferences, handleTodoConversationRequest, handleTodoConversationReservation, handleTodoConversationReservationCancel, handleTodoConversationUnlink } from '../apps/gateway/src/todo-conversations.js';
import type { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';

const sessionId = 'aab9af0d-a615-4cf8-a19c-a6014ce6cc41';
const requestId = '1f179a73-98a6-4e0d-a13f-85766c5a1761';
const taskId = 'b1d2fb75-c248-4ad3-bf08-01999bb55c55';
function fixture() {
  const values = new Map<string, string>([[`task:${taskId}`, JSON.stringify({ id: taskId, revision: 1, archived: false, conversations: [], updatedAt: '' })]]);
  const sessions = new Set([sessionId]);
  const listCalls: string[] = [];
  const listPageCalls: Array<{ prefix: string; after: string; limit: number }> = [];
  const rows = (prefix: string) => [...values].filter(([key]) => key.startsWith(prefix)).sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => ({ key, value }));
  const records = {
    get: (key: string) => values.get(key),
    put: (key: string, value: string) => { values.set(key, value); },
    remove: (key: string) => { values.delete(key); },
    list: (prefix: string) => { listCalls.push(prefix); return rows(prefix); },
    listPage: (prefix: string, after: string, limit: number) => {
      listPageCalls.push({ prefix, after, limit });
      return rows(prefix).filter(row => row.key > after).slice(0, limit);
    },
  };
  return { values, sessions, listCalls, listPageCalls, store: { session: (id: string) => sessions.has(id) ? { header: { id } } : null, todoTransaction: (callback: (value: typeof records) => unknown) => callback(records) } as unknown as WorkspaceStore };
}
function request(overrides: Record<string, unknown> = {}) {
  return new Request(`http://test/todo/tasks/${taskId}/conversations`, { method: 'POST', body: JSON.stringify({ requestId, sessionId, expectedRevision: 1, ...overrides }) });
}
describe('To-Do conversation links', () => {
  it('replays the same request without adding a duplicate and cleans up on session deletion', async () => {
    const { values, store } = fixture();
    expect((await handleTodoConversationRequest(request(), store, taskId)).status).toBe(200);
    expect((await handleTodoConversationRequest(request(), store, taskId)).status).toBe(200);
    expect((await handleTodoConversationRequest(request({ expectedRevision: 2 }), store, taskId)).status).toBe(409);
    expect(JSON.parse(values.get(`task:${taskId}`)!).conversations).toEqual([sessionId]);
    values.set('prompt-grant:linked', JSON.stringify({ sessionId }));
    values.set('prompt-grant:other', JSON.stringify({ sessionId: 'another-session' }));
    values.set('conversation-unlink:broken', '{broken');
    values.set('prompt-grant:broken', '{broken');
    deleteTodoSessionReferences(store, sessionId);
    expect(JSON.parse(values.get(`task:${taskId}`)!).conversations).toEqual([]);
    expect(values.has('prompt-grant:linked')).toBe(false);
    expect(values.has('prompt-grant:other')).toBe(true);
    expect(values.has('conversation-unlink:broken')).toBe(false);
    expect(values.has('prompt-grant:broken')).toBe(false);
  });
  it('pages session cleanup instead of materialising whole task and receipt prefixes', () => {
    const { values, listCalls, listPageCalls, store } = fixture();
    for (let index = 0; index < 101; index += 1) {
      const suffix = String(index).padStart(3, '0');
      values.set(`task:${suffix}`, JSON.stringify({
        id: crypto.randomUUID(), revision: 1, archived: false, conversations: [sessionId, 'other-session'],
        sources: [{ type: 'message', id: crypto.randomUUID(), parentId: sessionId }], updatedAt: '',
      }));
      values.set(`conversation-receipt:${suffix}`, JSON.stringify({ sessionId, createdAt: Date.now() }));
      values.set(`conversation-unlink:${suffix}`, JSON.stringify({ sessionId, createdAt: Date.now() }));
      values.set(`prompt-grant:${suffix}`, JSON.stringify({ sessionId, createdAt: Date.now() }));
      values.set(`proactive:receipt:${suffix}`, JSON.stringify({ sessionId, rootSessionId: 'other-session', before: null }));
    }

    deleteTodoSessionReferences(store, sessionId);

    const lastTask = JSON.parse(values.get('task:100')!) as { conversations: string[]; sources: unknown[]; revision: number };
    expect(lastTask).toMatchObject({ conversations: ['other-session'], sources: [], revision: 2 });
    for (const prefix of ['conversation-receipt:', 'conversation-unlink:', 'prompt-grant:', 'proactive:receipt:']) {
      expect([...values.keys()].some(key => key.startsWith(prefix))).toBe(false);
    }
    expect(listCalls).toEqual([]);
    for (const prefix of ['task:', 'conversation-receipt:', 'conversation-unlink:', 'prompt-grant:', 'proactive:receipt:']) {
      expect(listPageCalls.filter(call => call.prefix === prefix).length).toBeGreaterThan(1);
    }
    expect(new Set(listPageCalls.map(call => call.limit))).toEqual(new Set([100]));
  });
  it('rejects missing sessions and stale task revisions', async () => {
    const { store } = fixture();
    expect((await handleTodoConversationRequest(request({ sessionId: '8504019e-64ee-4653-b7d2-8dfdf611b49e' }), store, taskId)).status).toBe(404);
    expect((await handleTodoConversationRequest(request({ expectedRevision: 2 }), store, taskId)).status).toBe(409);
  });
  it('requires the real root session after the exact owner reservation', async () => {
    const { store, values, sessions } = fixture();
    const absentSessionId = '8504019e-64ee-4653-b7d2-8dfdf611b49e';
    const reserved = request({ sessionId: absentSessionId });
    expect((await handleTodoConversationReservation(reserved, store, taskId)).status).toBe(200);
    expect(JSON.parse(values.get(`conversation-receipt:${requestId}`)!).state).toBe('reserved');
    expect((await handleTodoConversationRequest(request({ sessionId: absentSessionId }), store, taskId)).status).toBe(404);
    expect(JSON.parse(values.get(`task:${taskId}`)!).conversations).toEqual([]);
    sessions.add(absentSessionId);
    expect((await handleTodoConversationRequest(request({ sessionId: absentSessionId }), store, taskId)).status).toBe(200);
    expect(JSON.parse(values.get(`task:${taskId}`)!).conversations).toEqual([absentSessionId]);
    expect(JSON.parse(values.get(`conversation-receipt:${requestId}`)!).state).toBe('linked');
  });
  it('does not reserve a conversation for a stale, archived or full task', async () => {
    const { store, values } = fixture();
    expect((await handleTodoConversationReservation(request({ expectedRevision: 2 }), store, taskId)).status).toBe(409);
    const task = JSON.parse(values.get(`task:${taskId}`)!);
    values.set(`task:${taskId}`, JSON.stringify({ ...task, archived: true }));
    expect((await handleTodoConversationReservation(request(), store, taskId)).status).toBe(409);
    values.set(`task:${taskId}`, JSON.stringify({ ...task, conversations: Array.from({ length: 20 }, () => crypto.randomUUID()) }));
    expect((await handleTodoConversationReservation(request(), store, taskId)).status).toBe(409);
    expect(values.has(`conversation-receipt:${requestId}`)).toBe(false);
  });
  it('bounds concurrent reservations by the remaining task link capacity and releases exact unused reservations', async () => {
    const { store, values } = fixture();
    const task = JSON.parse(values.get(`task:${taskId}`)!);
    values.set(`task:${taskId}`, JSON.stringify({ ...task, conversations: Array.from({ length: 19 }, () => crypto.randomUUID()) }));
    const secondRequestId = crypto.randomUUID(); const secondSessionId = crypto.randomUUID();
    expect((await handleTodoConversationReservation(request(), store, taskId)).status).toBe(200);
    expect((await handleTodoConversationReservation(request({ requestId: secondRequestId, sessionId: secondSessionId }), store, taskId)).status).toBe(409);
    expect((await handleTodoConversationReservationCancel(request(), store, taskId)).status).toBe(200);
    expect(values.has(`conversation-receipt:${requestId}`)).toBe(false);
    expect((await handleTodoConversationReservation(request({ requestId: secondRequestId, sessionId: secondSessionId }), store, taskId)).status).toBe(200);
  });
  it('pages reservation history and stops when the remaining link capacity is exhausted', async () => {
    const { store, values, listPageCalls } = fixture();
    const task = JSON.parse(values.get(`task:${taskId}`)!);
    values.set(`task:${taskId}`, JSON.stringify({ ...task, conversations: Array.from({ length: 19 }, () => crypto.randomUUID()) }));
    for (let index = 0; index < 101; index += 1) {
      values.set(`conversation-receipt:${String(index).padStart(3, '0')}`, JSON.stringify({
        taskId: crypto.randomUUID(), sessionId: crypto.randomUUID(), expectedRevision: 1, state: 'reserved', createdAt: Date.now(),
      }));
    }
    values.set('conversation-receipt:zzz', JSON.stringify({
      taskId, sessionId: crypto.randomUUID(), expectedRevision: 1, state: 'reserved', createdAt: Date.now(),
    }));

    expect((await handleTodoConversationReservation(request(), store, taskId)).status).toBe(409);
    expect(listPageCalls.some(call => call.prefix === 'conversation-receipt:' && call.after !== '')).toBe(true);
    expect(values.has(`conversation-receipt:${requestId}`)).toBe(false);
  });
  it('prunes a bounded page of expired receipts at the capacity limit', async () => {
    const { values, store } = fixture();
    for (let index = 0; index < 10000; index += 1) values.set(`conversation-receipt:${index}`, JSON.stringify({ createdAt: 1 }));
    expect((await handleTodoConversationRequest(request(), store, taskId)).status).toBe(200);
    expect([...values.keys()].filter(key => key.startsWith('conversation-receipt:'))).toHaveLength(9901);
    expect(values.has(`conversation-receipt:${requestId}`)).toBe(true);
  });
  it('prunes expired receipt categories on low-volume link and unlink writes', async () => {
    const { values, store } = fixture();
    values.set('receipt:old', JSON.stringify({ createdAt: 1 }));
    values.set('conversation-receipt:old', JSON.stringify({ createdAt: 1 }));
    values.set('conversation-unlink:old', JSON.stringify({ createdAt: 1 }));
    values.set('receipt:recent', JSON.stringify({ createdAt: Date.now() }));
    expect((await handleTodoConversationRequest(request(), store, taskId)).status).toBe(200);
    expect(values.has('receipt:old')).toBe(false);
    expect(values.has('conversation-receipt:old')).toBe(false);
    expect(values.has('conversation-unlink:old')).toBe(false);
    expect(values.has('receipt:recent')).toBe(true);
    values.set('receipt:expired-again', JSON.stringify({ createdAt: 1 }));
    const unlink = new Request('http://test/unlink', { method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID(), expectedRevision: 2 }) });
    expect((await handleTodoConversationUnlink(unlink, store, taskId, sessionId)).status).toBe(200);
    expect(values.has('receipt:expired-again')).toBe(false);
    expect(values.has(`conversation-receipt:${requestId}`)).toBe(true);
  });
  it('unlinks only the expected revision and leaves concurrent task edits and the session intact', async () => {
    const { store, values } = fixture();
    expect((await handleTodoConversationRequest(request(), store, taskId)).status).toBe(200);
    const unlink = (revision: number) => new Request('http://test/unlink', { method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID(), expectedRevision: revision }) });
    expect((await handleTodoConversationUnlink(unlink(1), store, taskId, sessionId)).status).toBe(409);
    expect(JSON.parse(values.get(`task:${taskId}`)!).conversations).toEqual([sessionId]);
    expect((await handleTodoConversationUnlink(unlink(2), store, taskId, sessionId)).status).toBe(200);
    expect(JSON.parse(values.get(`task:${taskId}`)!).conversations).toEqual([]);
    expect(store.session(sessionId)).not.toBeNull();
  });
  it('records a no-op unlink and rejects reused or expired requests without mutating', async () => {
    const { store, values } = fixture();
    const unlinkId = crypto.randomUUID();
    const unlink = (revision: number) => new Request('http://test/unlink', { method: 'POST', body: JSON.stringify({ requestId: unlinkId, expectedRevision: revision }) });
    expect((await handleTodoConversationUnlink(unlink(1), store, taskId, sessionId)).status).toBe(200);
    expect(values.has(`conversation-unlink:${unlinkId}`)).toBe(true);
    expect((await handleTodoConversationUnlink(unlink(1), store, taskId, sessionId)).status).toBe(200);
    expect((await handleTodoConversationUnlink(unlink(2), store, taskId, sessionId)).status).toBe(409);
    const raw = JSON.parse(values.get(`conversation-unlink:${unlinkId}`)!) as Record<string, unknown>;
    values.set(`conversation-unlink:${unlinkId}`, JSON.stringify({ ...raw, createdAt: 1 }));
    expect((await handleTodoConversationUnlink(unlink(1), store, taskId, sessionId)).status).toBe(409);
    expect(JSON.parse(values.get(`task:${taskId}`)!).revision).toBe(1);
  });
});
