import { describe, expect, it } from 'vitest';
import { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';
import { guardedTodoStore, handleTodoRequest } from '../apps/gateway/src/todo.js';
import { todoTaskCapacityReached } from '../apps/gateway/src/todo-records.js';
import { database } from './helpers.js';

function api(store: WorkspaceStore, path: string, method = 'GET', body?: unknown, requestId?: string) {
  return handleTodoRequest(new Request(`http://office.internal/todo${path}`, {
    method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(requestId ? { 'idempotency-key': requestId } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), store);
}

describe('private to-do storage', () => {
  it('checks task capacity in bounded keyset pages', () => {
    const values = new Map(Array.from({ length: 205 }, (_, index) => [
      `task:${String(index).padStart(3, '0')}`,
      JSON.stringify({ archived: true }),
    ]));
    const calls: Array<{ after: string; limit: number }> = [];
    const records = {
      count: () => values.size,
      list: () => { throw new Error('whole-prefix read'); },
      listPage: (_prefix: string, after: string, limit: number) => {
        calls.push({ after, limit });
        return [...values].filter(([key]) => key > after).slice(0, limit).map(([key, value]) => ({ key, value }));
      },
    };

    expect(todoTaskCapacityReached(records as never)).toBe(false);
    expect(calls).toHaveLength(3);
    expect(calls.map(call => call.limit)).toEqual([100, 100, 100]);
  });

  it('binds pagination to a board snapshot and the complete query', async () => {
    const store = new WorkspaceStore(database().storage as never);
    const a = await (await api(store, '/tasks', 'POST', { title: 'A', priority: 'high' })).json() as { task: { id: string; revision: number } };
    const b = await (await api(store, '/tasks', 'POST', { title: 'B', priority: 'high' })).json() as { task: { id: string; revision: number }; boardRevision: number };
    const first = await (await api(store, '/tasks?limit=1&priority=high')).json() as { tasks: { id: string }[]; nextCursor: string; boardRevision: number };
    expect(first.nextCursor).toBeTruthy();
    const next = `/tasks?limit=1&priority=high&cursor=${encodeURIComponent(first.nextCursor)}`;
    const page = await (await api(store, next)).json() as { tasks: { id: string }[] };
    expect(page.tasks).toHaveLength(1);
    expect(page.tasks[0]?.id).not.toBe(first.tasks[0]?.id);
    expect((await api(store, next)).status).toBe(200); // Read retries remain safe.
    expect((await api(store, `/tasks?limit=1&priority=low&cursor=${encodeURIComponent(first.nextCursor)}`)).status).toBe(400);
    expect((await api(store, '/tasks?limit=1&cursor=1')).status).toBe(409); // Legacy offset requires a refresh.

    expect((await api(store, `/tasks/${a.task.id}/move`, 'POST', { expectedRevision: 1, expectedBoardRevision: b.boardRevision, status: 'waiting', beforeId: null })).status).toBe(200);
    expect((await api(store, next)).status).toBe(409);

    const beforeCreate = await (await api(store, '/tasks?limit=1')).json() as { nextCursor: string };
    await api(store, '/tasks', 'POST', { title: 'C' });
    expect((await api(store, `/tasks?limit=1&cursor=${encodeURIComponent(beforeCreate.nextCursor)}`)).status).toBe(409);

    const current = await (await api(store, `/tasks/${b.task.id}`)).json() as { task: { revision: number } };
    await api(store, `/tasks/${b.task.id}`, 'PATCH', { expectedRevision: current.task.revision, archived: true });
    const archivedSecond = await (await api(store, '/tasks', 'POST', { title: 'Archived too' })).json() as { task: { id: string } };
    await api(store, `/tasks/${archivedSecond.task.id}`, 'PATCH', { expectedRevision: 1, archived: true });
    const beforeDelete = await (await api(store, '/tasks?archived=true&limit=1')).json() as { nextCursor: string };
    expect((await api(store, `/tasks/${b.task.id}`, 'DELETE', { expectedRevision: current.task.revision + 1 })).status).toBe(200);
    expect((await api(store, `/tasks?archived=true&limit=1&cursor=${encodeURIComponent(beforeDelete.nextCursor)}`)).status).toBe(409);
  });
  it('rejects source substitution before and during owner validation', async () => {
    const store = new WorkspaceStore(database().storage as never);
    const make = new Request('http://office.internal/todo/tasks', { method: 'POST', body: JSON.stringify({ title: 'Follow up', sources: [{ type: 'property', id: 'one' }] }) });
    const created = await (await handleTodoRequest(make, store, async () => {})).json() as { task: { id: string } };
    const path = `/tasks/${created.task.id}/sources/0?revision=1&type=property&id=one`;
    const validate = async () => {
      const edit = new Request(`http://office.internal/todo/tasks/${created.task.id}`, { method: 'PATCH', body: JSON.stringify({ expectedRevision: 1, sources: [{ type: 'property', id: 'two' }] }) });
      expect((await handleTodoRequest(edit, store, async () => {})).status).toBe(200);
    };
    expect((await handleTodoRequest(new Request(`http://office.internal/todo${path}`), store, validate)).status).toBe(409);
    expect((await handleTodoRequest(new Request(`http://office.internal/todo${path}`), store, async () => {})).status).toBe(409);
    const valid = `/tasks/${created.task.id}/sources/0?revision=2&type=property&id=two`;
    expect((await handleTodoRequest(new Request(`http://office.internal/todo${valid}`), store, async () => {})).status).toBe(200);
  });
  it('persists and deduplicates creates while rejecting conflicting retries', async () => {
    const db = database();
    const store = new WorkspaceStore(db.storage as never);
    const requestId = crypto.randomUUID();
    const first = await api(store, '/tasks', 'POST', { title: 'Call vendor' }, requestId);
    expect(first.status).toBe(201);
    const created = await first.json() as { task: { id: string } };
    const retry = await api(new WorkspaceStore(db.storage as never), '/tasks', 'POST', { title: 'Call vendor' }, requestId);
    expect((await retry.json() as { task: { id: string } }).task.id).toBe(created.task.id);
    expect((await api(store, '/tasks', 'POST', { title: 'Different' }, requestId)).status).toBe(409);
    expect((await api(new WorkspaceStore(database().storage as never), `/tasks/${created.task.id}`)).status).toBe(404);
  });

  it('pages receipt cleanup when permanently deleting an archived task', async () => {
    const store = new WorkspaceStore(database().storage as never);
    const created = await (await api(store, '/tasks', 'POST', { title: 'Delete me' })).json() as { task: { id: string } };
    expect((await api(store, `/tasks/${created.task.id}`, 'PATCH', { expectedRevision: 1, archived: true })).status).toBe(200);
    store.todoTransaction(records => {
      for (let index = 0; index < 101; index += 1) {
        const suffix = String(index).padStart(3, '0');
        for (const prefix of ['proactive:receipt:', 'conversation-receipt:', 'conversation-unlink:']) {
          records.put(`${prefix}${suffix}`, JSON.stringify({ taskId: created.task.id, createdAt: Date.now() }));
        }
      }
      for (const prefix of ['proactive:receipt:', 'conversation-receipt:', 'conversation-unlink:']) {
        records.put(`${prefix}unrelated`, JSON.stringify({ taskId: crypto.randomUUID(), createdAt: Date.now() }));
      }
    });

    expect((await api(store, `/tasks/${created.task.id}`, 'DELETE', { expectedRevision: 2 })).status).toBe(200);
    store.todoTransaction(records => {
      for (const prefix of ['proactive:receipt:', 'conversation-receipt:', 'conversation-unlink:']) {
        expect(records.list(prefix).map(row => row.key)).toEqual([`${prefix}unrelated`]);
      }
    });
  });

  it('rejects an expired retry and reclaims expired receipts on ordinary low-volume writes', async () => {
    const store = new WorkspaceStore(database().storage as never);
    const requestId = crypto.randomUUID();
    const first = await (await api(store, '/tasks', 'POST', { title: 'Call vendor' }, requestId)).json() as { task: { id: string } };
    store.todoTransaction(records => {
      const raw = JSON.parse(records.get(`receipt:${requestId}`)!) as Record<string, unknown>;
      records.put(`receipt:${requestId}`, JSON.stringify({ ...raw, createdAt: 1 }));
      records.put('conversation-receipt:expired', JSON.stringify({ createdAt: 1 }));
      records.put('conversation-unlink:expired', JSON.stringify({ createdAt: 1 }));
      records.put('conversation-unlink:recent', JSON.stringify({ createdAt: Date.now() }));
    });
    const retry = await api(store, '/tasks', 'POST', { title: 'Call vendor' }, requestId);
    expect(retry.status).toBe(409);
    expect((await retry.json() as { error: { code: string } }).error.code).toBe('request_expired');
    expect((await (await api(store, `/tasks/${first.task.id}`)).json() as { task: { id: string } }).task.id).toBe(first.task.id);
    expect((await api(store, '/tasks', 'POST', { title: 'Another task' })).status).toBe(201);
    store.todoTransaction(records => {
      expect(records.get('conversation-receipt:expired')).toBeUndefined();
      expect(records.get('conversation-unlink:expired')).toBeUndefined();
      expect(records.get('conversation-unlink:recent')).toBeDefined();
      expect(records.get(`receipt:${requestId}`)).toBeUndefined();
    });
    const all = await (await api(store, '/tasks')).json() as { tasks: unknown[] };
    expect(all.tasks).toHaveLength(2);
  });

  it('protects task and board revisions and returns due work before pagination', async () => {
    const store = new WorkspaceStore(database().storage as never);
    const first = await (await api(store, '/tasks', 'POST', { title: 'Later', dueDate: '2026-12-10' })).json() as { task: { id: string; revision: number } };
    const second = await (await api(store, '/tasks', 'POST', { title: 'Soon', dueDate: '2026-11-18' })).json() as { task: { id: string; revision: number }; boardRevision: number };
    const today = await (await api(store, '/tasks?dueThrough=2026-11-20&limit=1')).json() as { tasks: { id: string }[]; total: number };
    expect(today.total).toBe(1);
    expect(today.tasks[0]?.id).toBe(second.task.id);
    expect((await api(store, `/tasks/${first.task.id}`, 'PATCH', { expectedRevision: 2, title: 'Stale' })).status).toBe(409);
    const move = await api(store, `/tasks/${first.task.id}/move`, 'POST', { expectedRevision: 1, expectedBoardRevision: second.boardRevision, status: 'waiting', beforeId: null });
    expect(move.status).toBe(200);
    expect((await api(store, `/tasks/${second.task.id}/move`, 'POST', { expectedRevision: 1, expectedBoardRevision: second.boardRevision, status: 'waiting', beforeId: null })).status).toBe(409);
  });

  it('returns the due summary using the saved workspace time zone', async () => {
    const store = new WorkspaceStore(database().storage as never);
    store.todoTransaction(records => { records.put('preference:timeZone', 'Pacific/Honolulu'); });
    await api(store, '/tasks', 'POST', { title: 'Due in Honolulu', dueDate: '2026-11-16' });
    await api(store, '/tasks', 'POST', { title: 'Tomorrow in Honolulu', dueDate: '2026-11-17' });
    const response = await handleTodoRequest(
      new Request('http://office.internal/todo/tasks/due-summary'),
      store,
      undefined,
      new Date('2026-11-17T08:00:00.000Z'),
    );
    const summary = await response.json() as { today: string; tasks: { title: string }[] };
    expect(summary.today).toBe('2026-11-16');
    expect(summary.tasks.map(task => task.title)).toEqual(['Due in Honolulu']);
  });

  it('rejects source references when no owner validator is available', async () => {
    const store = new WorkspaceStore(database().storage as never);
    expect((await api(store, '/tasks', 'POST', { title: 'Follow up', sources: [{ type: 'property', id: 'property-1' }] })).status).toBe(503);
  });

  it('retries updates safely and rejects a reused key with different contents', async () => {
    const store = new WorkspaceStore(database().storage as never);
    const created = await (await api(store, '/tasks', 'POST', { title: 'First' })).json() as { task: { id: string } };
    const requestId = crypto.randomUUID();
    const input = { expectedRevision: 1, title: 'Updated' };
    expect((await api(store, `/tasks/${created.task.id}`, 'PATCH', input, requestId)).status).toBe(200);
    const retry = await api(store, `/tasks/${created.task.id}`, 'PATCH', input, requestId);
    expect(retry.status).toBe(200);
    expect((await retry.json() as { task: { revision: number } }).task.revision).toBe(2);
    expect((await api(store, `/tasks/${created.task.id}`, 'PATCH', { ...input, title: 'Different' }, requestId)).status).toBe(409);
  });

  it('replays a committed source update after the owner becomes unavailable', async () => {
    const store = new WorkspaceStore(database().storage as never);
    const created = await (await api(store, '/tasks', 'POST', { title: 'Follow up' })).json() as { task: { id: string } };
    const requestId = crypto.randomUUID();
    const edit = () => new Request(`http://office.internal/todo/tasks/${created.task.id}`, {
      method: 'PATCH', headers: { 'idempotency-key': requestId },
      body: JSON.stringify({ expectedRevision: 1, sources: [{ type: 'property', id: 'linked-property' }] }),
    });
    const first = await handleTodoRequest(edit(), store, async () => {});
    expect(first.status).toBe(200);
    const retry = await handleTodoRequest(edit(), store);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(await first.json());
  });

  it('rejects a write if its agent run ends while source validation is pending', async () => {
    const store = new WorkspaceStore(database().storage as never);
    let live = true;
    let resume!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const request = new Request('http://office.internal/todo/tasks', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Follow up', sources: [{ type: 'property', id: 'property-1' }] }),
    });
    const pending = handleTodoRequest(request, guardedTodoStore(store, () => live), async () => { entered(); await gate; });
    await started;
    live = false;
    resume();
    expect((await pending).status).toBe(403);
    expect((await (await api(store, '/tasks')).json() as { tasks: unknown[] }).tasks).toHaveLength(0);
  });
});
