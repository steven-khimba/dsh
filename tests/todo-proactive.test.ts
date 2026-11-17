import { describe, expect, it } from 'vitest';
import { handleTodoProactiveRequest } from '../apps/gateway/src/todo-proactive.js';
import type { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';
import { createTodoClient } from '../apps/frontend/src/adapters/todo-client.js';

function harness() {
  const data = new Map<string, string>();
  const store = { todoTransaction<T>(fn: (records: { get(key: string): string | undefined; put(key: string, value: string): void; remove(key: string): void; list(prefix: string): { key: string; value: string }[] }) => T): T {
    return fn({ get: key => data.get(key), put: (key, value) => { data.set(key, value); }, remove: key => { data.delete(key); }, list: prefix => [...data].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) });
  } } as WorkspaceStore;
  const actor = { sessionId: 'child', rootSessionId: 'root', callId: 'call-1', turnStartSeq: 3 };
  const call = (path: string, method: string, value?: unknown, withActor = true) => handleTodoProactiveRequest(new Request(`https://office.invalid/todo${path}`, { method, ...(value === undefined ? {} : { body: JSON.stringify(value) }) }), store, withActor ? actor : undefined);
  return { data, call };
}

describe('proactive To-Do owner', () => {
  it('enforces preference and idempotently captures an interactive commitment', async () => {
    const { call } = harness();
    const input = { operation: 'create', requestId: crypto.randomUUID(), title: 'Call the seller' };
    expect((await call('/proactive', 'POST', input, false)).status).toBe(403);
    expect((await call('/preferences', 'PATCH', { proactive: false }, false)).status).toBe(200);
    expect((await call('/proactive', 'POST', input)).status).toBe(403);
    await call('/preferences', 'PATCH', { proactive: true }, false);
    const first = await (await call('/proactive', 'POST', input)).json() as { task: { id: string } };
    const replay = await (await call('/proactive', 'POST', input)).json() as { task: { id: string } };
    expect(replay.task.id).toBe(first.task.id);
    const recent = await (await call('/proactive/recent', 'GET', undefined, false)).json() as { changes: { receiptId: string; taskId: string; undoable: boolean }[] };
    expect(recent.changes).toEqual([expect.objectContaining({ receiptId: input.requestId, taskId: first.task.id, undoable: true })]);
    expect((await call('/proactive', 'POST', { ...input, title: 'Different' })).status).toBe(409);
  });
  it('refuses undo after another edit, and restores the prior task when unchanged', async () => {
    const { call, data } = harness();
    const requestId = crypto.randomUUID();
    const first = await (await call('/proactive', 'POST', { operation: 'create', requestId, title: 'Arrange viewing' })).json() as { task: { id: string; revision: number } };
    const taskKey = `task:${first.task.id}`;
    const task = JSON.parse(data.get(taskKey)!) as { revision: number };
    data.set(taskKey, JSON.stringify({ ...task, revision: 2 }));
    expect((await call(`/proactive/${requestId}/undo`, 'POST', undefined, false)).status).toBe(409);
    data.set(taskKey, JSON.stringify(task));
    expect((await call(`/proactive/${requestId}/undo`, 'POST', undefined, false)).status).toBe(200);
    expect(data.has(taskKey)).toBe(false);
  });
  it('returns recent changes in the frontend client contract', async () => {
    const { call } = harness();
    const requestId = crypto.randomUUID();
    await call('/proactive', 'POST', { operation: 'create', requestId, title: 'Call the seller' });
    const client = createTodoClient({ request: async <T>(path: string): Promise<T> => {
      const response = await call(path.replace('/api/todo', ''), 'GET', undefined, false);
      return await response.json() as T;
    } });
    const changes = await client.recent();
    expect(changes).toEqual([expect.objectContaining({ receiptId: requestId, createdAt: expect.any(String), sessionId: 'child', rootSessionId: 'root' })]);
  });
  it('validates and persists the workspace time zone', async () => {
    const { call } = harness();
    const defaults = await (await call('/preferences', 'GET', undefined, false)).json() as { timeZone: string };
    expect(defaults.timeZone).toBe('Europe/Dublin');
    expect((await call('/preferences', 'PATCH', { timeZone: 'Not/A_Zone' }, false)).status).toBe(400);
    expect((await call('/preferences', 'PATCH', { timeZone: 'Europe/Lisbon' }, false)).status).toBe(200);
    const changed = await (await call('/preferences', 'GET', undefined, false)).json() as { timeZone: string };
    expect(changed.timeZone).toBe('Europe/Lisbon');
  });
});
