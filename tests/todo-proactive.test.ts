import { describe, expect, it, vi } from 'vitest';
import { handleTodoProactiveRequest } from '../apps/gateway/src/todo-proactive.js';
import type { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';

function harness() {
  const data = new Map<string, string>();
  const rows = (prefix: string) => [...data].filter(([key]) => key.startsWith(prefix)).sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => ({ key, value }));
  const store = { todoTransaction<T>(fn: (records: { get(key: string): string | undefined; put(key: string, value: string): void; remove(key: string): void; list(prefix: string): { key: string; value: string }[]; listPage(prefix: string, after: string, limit: number): { key: string; value: string }[]; count(prefix: string): number }) => T): T {
    return fn({
      get: key => data.get(key),
      put: (key, value) => { data.set(key, value); },
      remove: key => { data.delete(key); },
      list: rows,
      listPage: (prefix, after, limit) => rows(prefix).filter(row => row.key > after).slice(0, limit),
      count: prefix => rows(prefix).length,
    });
  } } as WorkspaceStore;
  const actor = { sessionId: 'child', rootSessionId: 'root', callId: 'call-1', rootCallId: 'call-1', turnStartSeq: 3 };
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
  it('rejects an expired or malformed proactive retry without repeating the change', async () => {
    const { call, data } = harness();
    const requestId = crypto.randomUUID();
    const input = { operation: 'create', requestId, title: 'Call the seller' };
    const first = await (await call('/proactive', 'POST', input)).json() as { task: { id: string } };
    const key = `proactive:receipt:${requestId}`;
    const receipt = JSON.parse(data.get(key)!) as Record<string, unknown>;
    data.set(key, JSON.stringify({ ...receipt, createdAt: 1 }));
    expect((await call('/proactive', 'POST', input)).status).toBe(409);
    expect(data.has(`task:${first.task.id}`)).toBe(true);
    data.set(key, '{broken');
    expect((await call('/proactive', 'POST', input)).status).toBe(409);
    expect((await call('/proactive', 'POST', { ...input, requestId: crypto.randomUUID() })).status).toBe(201);
    expect((await call('/proactive/recent', 'GET', undefined, false)).status).toBe(200);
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
  it('filters and refuses expired, future-dated and invalid receipts without changing the task', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.parse('2026-11-17T12:00:00Z');
      vi.setSystemTime(now);
      const { call, data } = harness();
      const requestId = crypto.randomUUID();
      const created = await (await call('/proactive', 'POST', { operation: 'create', requestId, title: 'Arrange viewing' })).json() as { task: { id: string } };
      const receiptKey = `proactive:receipt:${requestId}`;
      const taskKey = `task:${created.task.id}`;
      const original = JSON.parse(data.get(receiptKey)!) as Record<string, unknown>;
      const taskBefore = data.get(taskKey);
      const boardBefore = data.get('boardRevision');
      const week = 7 * 24 * 60 * 60 * 1000;
      for (const [createdAt, status] of [[now - week, 404], [now + 1, 409], [-1, 409]] as const) {
        const stored = JSON.stringify({ ...original, createdAt });
        data.set(receiptKey, stored);
        const recent = await (await call('/proactive/recent', 'GET', undefined, false)).json() as { changes: unknown[] };
        expect(recent.changes).toEqual([]);
        expect((await call(`/proactive/${requestId}/undo`, 'POST', undefined, false)).status).toBe(status);
        expect(data.get(taskKey)).toBe(taskBefore);
        expect(data.get('boardRevision')).toBe(boardBefore);
        expect(data.get(receiptKey)).toBe(stored);
      }
      // A clock moving backwards makes a formerly valid change future-dated.
      data.set(receiptKey, JSON.stringify(original));
      vi.setSystemTime(now - 1);
      expect((await (await call('/proactive/recent', 'GET', undefined, false)).json() as { changes: unknown[] }).changes).toEqual([]);
      expect((await call(`/proactive/${requestId}/undo`, 'POST', undefined, false)).status).toBe(409);
      expect(data.get(taskKey)).toBe(taskBefore);
      vi.setSystemTime(now);
      data.set(receiptKey, JSON.stringify({ ...original, createdAt: now - week + 1 }));
      expect((await (await call('/proactive/recent', 'GET', undefined, false)).json() as { changes: unknown[] }).changes).toHaveLength(1);
      expect((await call(`/proactive/${requestId}/undo`, 'POST', undefined, false)).status).toBe(200);
      expect(data.has(taskKey)).toBe(false);
    } finally { vi.useRealTimers(); }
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
  it('records the call and turn metadata from the trusted actor, not request fields', async () => {
    const { call, data } = harness();
    const requestId = crypto.randomUUID();
    const input = { operation: 'create', requestId, title: 'Follow up' };
    expect((await call('/proactive', 'POST', { ...input, callId: 'forged' })).status).toBe(400);
    expect((await call('/proactive', 'POST', input)).status).toBe(201);
    const receipt = JSON.parse(data.get(`proactive:receipt:${requestId}`)!) as Record<string, unknown>;
    expect(receipt).toMatchObject({ sessionId: 'child', rootSessionId: 'root', callId: 'call-1', rootCallId: 'call-1', turnStartSeq: 3, sourceMode: 'proactive', callMode: 'direct' });
  });
  it('pages retained changes without skipping timestamp ties or deleted tasks', async () => {
    const { call, data } = harness();
    const ids: string[] = [];
    const timestamp = Date.now();
    for (let index = 0; index < 13; index += 1) {
      const requestId = crypto.randomUUID();
      ids.push(requestId);
      await call('/proactive', 'POST', { operation: 'create', requestId, title: `Follow up ${String(index)}` });
      const key = `proactive:receipt:${requestId}`;
      const receipt = JSON.parse(data.get(key)!) as Record<string, unknown>;
      data.set(key, JSON.stringify({ ...receipt, createdAt: timestamp }));
    }
    const deleted = JSON.parse(data.get(`proactive:receipt:${ids[0]!}`)!) as { taskId: string };
    data.delete(`task:${deleted.taskId}`);
    const first = await (await call('/proactive/recent', 'GET', undefined, false)).json() as { changes: { receiptId: string }[]; nextCursor: string | null };
    expect(first.changes).toHaveLength(10);
    expect(first.nextCursor).toBeTruthy();
    const inserted = crypto.randomUUID();
    await call('/proactive', 'POST', { operation: 'create', requestId: inserted, title: 'Newer follow up' });
    const insertedKey = `proactive:receipt:${inserted}`;
    data.set(insertedKey, JSON.stringify({ ...JSON.parse(data.get(insertedKey)!) as Record<string, unknown>, createdAt: timestamp + 1_000 }));
    const second = await (await call(`/proactive/recent?cursor=${encodeURIComponent(first.nextCursor!)}`, 'GET', undefined, false)).json() as { changes: { receiptId: string }[]; nextCursor: string | null };
    expect(second.nextCursor).toBeNull();
    expect([...first.changes, ...second.changes].map(change => change.receiptId).sort()).toEqual(ids.slice(1).sort());
    expect((await call('/proactive/recent?cursor=invalid', 'GET', undefined, false)).status).toBe(400);
  });
});
