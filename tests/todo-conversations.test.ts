import { describe, expect, it } from 'vitest';
import { deleteTodoSessionReferences, handleTodoConversationRequest } from '../apps/gateway/src/todo-conversations.js';
import type { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';

const sessionId = 'aab9af0d-a615-4cf8-a19c-a6014ce6cc41';
const requestId = '1f179a73-98a6-4e0d-a13f-85766c5a1761';
const taskId = 'b1d2fb75-c248-4ad3-bf08-01999bb55c55';
function fixture() {
  const values = new Map<string, string>([[`task:${taskId}`, JSON.stringify({ id: taskId, revision: 1, archived: false, conversations: [], updatedAt: '' })]]);
  const records = { get: (key: string) => values.get(key), put: (key: string, value: string) => { values.set(key, value); }, remove: (key: string) => { values.delete(key); }, list: (prefix: string) => [...values].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) };
  return { values, store: { session: (id: string) => id === sessionId ? { header: { id } } : null, todoTransaction: (callback: (value: typeof records) => unknown) => callback(records) } as unknown as WorkspaceStore };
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
    deleteTodoSessionReferences(store, sessionId);
    expect(JSON.parse(values.get(`task:${taskId}`)!).conversations).toEqual([]);
  });
  it('rejects missing sessions and stale task revisions', async () => {
    const { store } = fixture();
    expect((await handleTodoConversationRequest(request({ sessionId: '8504019e-64ee-4653-b7d2-8dfdf611b49e' }), store, taskId)).status).toBe(404);
    expect((await handleTodoConversationRequest(request({ expectedRevision: 2 }), store, taskId)).status).toBe(409);
  });
  it('prunes expired conversation receipts at the capacity limit', async () => {
    const { values, store } = fixture();
    for (let index = 0; index < 10000; index += 1) values.set(`conversation-receipt:${index}`, JSON.stringify({ createdAt: 1 }));
    expect((await handleTodoConversationRequest(request(), store, taskId)).status).toBe(200);
    expect([...values.keys()].filter(key => key.startsWith('conversation-receipt:'))).toEqual([`conversation-receipt:${requestId}`]);
  });
});
