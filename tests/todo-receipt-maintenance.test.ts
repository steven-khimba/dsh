import { describe, expect, it, vi } from 'vitest';
import { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';
import { pruneExpiredTodoReceipts, todoReceiptState, TODO_PROMPT_GRANT_RETENTION, TODO_RECEIPT_CREATED_SQL, TODO_RECEIPT_DOMAIN_SQL, TODO_RECEIPT_EXPIRY_SQL } from '../apps/gateway/src/todo-receipts.js';
import { createWorkspaceFixture } from './workspace-fixture.js';
import { database } from './helpers.js';
import { deleteTodoSessionReferences } from '../apps/gateway/src/todo-conversations.js';

describe('To-Do receipt maintenance', () => {
  it('rejects prompt grants at the expiry boundary and invalid future times', () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    expect(todoReceiptState(JSON.stringify({ createdAt: now - TODO_PROMPT_GRANT_RETENTION }), TODO_PROMPT_GRANT_RETENTION)).toBe('expired');
    expect(todoReceiptState(JSON.stringify({ createdAt: now + 1 }), TODO_PROMPT_GRANT_RETENTION)).toBe('invalid');
    expect(todoReceiptState(JSON.stringify({ createdAt: now + 23 * 60 * 60 * 1000 }), TODO_PROMPT_GRANT_RETENTION)).toBe('invalid');
    expect(todoReceiptState('{"createdAt":1e999}', TODO_PROMPT_GRANT_RETENTION)).toBe('invalid');
    clock.mockRestore();
  });
  it('scans bounded pages across receipt kinds without corrupt metadata blocking live writes', () => {
    const store = new WorkspaceStore(database().storage as never);
    store.todoTransaction(records => {
      for (let i = 0; i < 250; i += 1) records.put(`receipt:${String(i).padStart(4, '0')}`, JSON.stringify({ createdAt: 1 }));
      records.put('conversation-receipt:old', JSON.stringify({ createdAt: 1 }));
      records.put('conversation-unlink:old', JSON.stringify({ createdAt: 1 }));
      records.put('proactive:receipt:old', JSON.stringify({ createdAt: 1 }));
      records.put('prompt-grant:old', JSON.stringify({ createdAt: 1 }));
      records.put('receipt:corrupt', '{broken');
      records.put('receipt:live', JSON.stringify({ createdAt: Date.now() }));
    });
    const prefixes = ['receipt:', 'conversation-receipt:', 'conversation-unlink:', 'proactive:receipt:', 'prompt-grant:'];
    const total = () => store.todoTransaction(records => prefixes.reduce((sum, prefix) => sum + records.count(prefix), 0));
    const before = total();
    const first = store.todoTransaction(records => pruneExpiredTodoReceipts(records));
    expect(first.more).toBe(true);
    expect(total()).toBe(before - 100);
    let final = first;
    for (let i = 0; i < 10 && final.more; i += 1) final = store.todoTransaction(records => pruneExpiredTodoReceipts(records));
    expect(final).toEqual({ more: false, retained: true });
    store.todoTransaction(records => {
      expect(records.list('receipt:').map(row => row.key)).toEqual(['receipt:live']);
      expect(records.get('conversation-receipt:old')).toBeUndefined();
      expect(records.get('conversation-unlink:old')).toBeUndefined();
      expect(records.get('proactive:receipt:old')).toBeUndefined();
      expect(records.get('prompt-grant:old')).toBeUndefined();
      expect(records.get('receipt-gc:cursor')).toBeUndefined();
    });
  });

  it('rolls back bounded indexed cleanup if the enclosing mutation fails', () => {
    const store = new WorkspaceStore(database().storage as never);
    store.todoTransaction(records => {
      for (let i = 0; i < 101; i += 1) records.put(`receipt:${String(i).padStart(4, '0')}`, JSON.stringify({ createdAt: 1 }));
    });
    expect(() => store.todoTransaction(records => { pruneExpiredTodoReceipts(records); throw new Error('failed'); })).toThrow('failed');
    store.todoTransaction(records => {
      expect(records.count('receipt:')).toBe(101);
      expect(records.get('receipt-gc:cursor')).toBeUndefined();
    });
  });

  it('upgrades the existing table with a guarded index and cleans at full metadata quota', () => {
    const db = database();
    const initial = new WorkspaceStore(db.storage as never);
    initial.todoTransaction(records => {
      records.put('receipt:old', JSON.stringify({ createdAt: 1 }));
      records.put('receipt:broken', '{broken');
      records.put('receipt:infinite', '{"createdAt":1e999}');
      records.put('receipt:future', JSON.stringify({ createdAt: Date.now() + 365 * 24 * 60 * 60 * 1000 }));
      records.put('prompt-grant:future', JSON.stringify({ createdAt: Date.now() + 23 * 60 * 60 * 1000 }));
      records.put('proactive:receipt:future', JSON.stringify({ createdAt: Date.now() + 23 * 60 * 60 * 1000 }));
      records.put('conversation-receipt:future', JSON.stringify({ createdAt: Date.now() + 23 * 60 * 60 * 1000 }));
      records.put('receipt:live', JSON.stringify({ createdAt: Date.now() }));
    });
    db.raw.exec('DROP INDEX office_todo_receipt_expiry');
    const store = new WorkspaceStore(db.storage as never); // additive upgrade with malformed historical rows
    const plan = db.raw.prepare(`EXPLAIN QUERY PLAN SELECT record_key FROM office_records INDEXED BY office_todo_receipt_expiry WHERE unit='todo' AND table_name='data' AND (${TODO_RECEIPT_DOMAIN_SQL}) AND (${TODO_RECEIPT_EXPIRY_SQL})<=? ORDER BY (${TODO_RECEIPT_EXPIRY_SQL}),record_key LIMIT ?`).all(Date.now(), 101) as { detail: string }[];
    expect(plan.some(row => row.detail.includes('office_todo_receipt_expiry'))).toBe(true);
    const futurePlan = db.raw.prepare(`EXPLAIN QUERY PLAN SELECT record_key FROM office_records INDEXED BY office_todo_receipt_created WHERE unit='todo' AND table_name='data' AND (${TODO_RECEIPT_DOMAIN_SQL}) AND (${TODO_RECEIPT_CREATED_SQL})>? ORDER BY (${TODO_RECEIPT_CREATED_SQL}) DESC,record_key DESC LIMIT ?`).all(Date.now(), 101) as { detail: string }[];
    expect(futurePlan.some(row => row.detail.includes('office_todo_receipt_created') && row.detail.includes('<expr>>?'))).toBe(true);
    db.raw.exec('UPDATE office_metadata_quota SET bytes=268435456 WHERE id=1');
    expect(store.todoTransaction(records => pruneExpiredTodoReceipts(records))).toEqual({ more: false, retained: true });
    store.todoTransaction(records => {
      expect(records.get('receipt:old')).toBeUndefined();
      expect(records.get('receipt:broken')).toBeUndefined();
      expect(records.get('receipt:infinite')).toBeUndefined();
      expect(records.get('receipt:future')).toBeUndefined();
      expect(records.get('prompt-grant:future')).toBeUndefined();
      expect(records.get('proactive:receipt:future')).toBeUndefined();
      expect(records.get('conversation-receipt:future')).toBeUndefined();
      expect(records.get('receipt:live')).toBeDefined();
      expect(records.get('receipt-gc:cursor')).toBeUndefined();
    });
    expect(Number((db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get() as { bytes: number }).bytes)).toBeLessThan(268435456);
    expect(() => new WorkspaceStore(db.storage as never)).not.toThrow();
    db.raw.exec('DROP INDEX office_todo_receipt_expiry; CREATE INDEX office_todo_receipt_expiry ON office_records(unit)');
    expect(() => new WorkspaceStore(db.storage as never)).toThrow('receipt index is incompatible');
  });

  it('arms one idle wake, completes bounded batches, and stops after all receipts expire', async () => {
    const { workspace } = await createWorkspaceFixture();
    const create = (title: string) => workspace.todoRequest(new Request('http://office.internal/todo/tasks', { method: 'POST', body: JSON.stringify({ title }) }));
    expect((await create('First')).status).toBe(201);
    expect((await create('Second')).status).toBe(201);
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
    const store = (workspace as unknown as { store: WorkspaceStore }).store;
    store.todoTransaction(records => {
      for (let i = 0; i < 101; i += 1) records.put(`receipt:${String(i).padStart(4, '0')}`, JSON.stringify({ createdAt: 1 }));
    });
    await workspace.maintainTodoReceipts();
    expect(store.todoTransaction(records => records.count('receipt:'))).toBe(1);
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
    await workspace.maintainTodoReceipts();
    expect(store.todoTransaction(records => records.count('receipt:'))).toBe(0);
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(0);
  });

  it('coalesces concurrent scheduling and discovers pre-upgrade receipts when reopening', async () => {
    const { workspace, row } = await createWorkspaceFixture({ initialise: false });
    const store = (workspace as unknown as { store: WorkspaceStore }).store;
    store.todoTransaction(records => { records.put('receipt:legacy', JSON.stringify({ createdAt: 1 })); });
    await workspace.initialise(row.id);
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
    const create = (title: string) => workspace.todoRequest(new Request('http://office.internal/todo/tasks', { method: 'POST', body: JSON.stringify({ title }) }));
    expect((await Promise.all([create('First'), create('Second')])).map(response => response.status)).toEqual([201, 201]);
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
    await workspace.maintainTodoReceipts();
    expect(store.todoTransaction(records => records.get('receipt:legacy'))).toBeUndefined();
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(0);
  });

  it('rearms an idle wake after a transient cleanup failure', async () => {
    const { workspace } = await createWorkspaceFixture();
    const store = (workspace as unknown as { store: WorkspaceStore }).store;
    const fail = vi.spyOn(store, 'todoTransaction').mockImplementationOnce(() => { throw new Error('transient'); });
    await expect(workspace.maintainTodoReceipts()).rejects.toThrow('transient');
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
    fail.mockRestore();
    await workspace.maintainTodoReceipts();
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(0);
  });

  it('recovers when both callback scheduling attempts fail before creating a schedule', async () => {
    const { workspace } = await createWorkspaceFixture();
    const store = (workspace as unknown as { store: WorkspaceStore }).store;
    store.todoTransaction(records => records.put('receipt:legacy', JSON.stringify({ createdAt: Date.now() })));
    expect((await workspace.todoRequest(new Request('http://office.internal/todo/tasks', { method: 'POST', body: JSON.stringify({ title: 'Task' }) }))).status).toBe(201);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 25 * 60 * 60 * 1000);
    const schedule = vi.spyOn(workspace, 'schedule').mockRejectedValueOnce(new Error('scheduler unavailable')).mockRejectedValueOnce(new Error('scheduler unavailable'));
    // Keep a live receipt so maintenance must schedule another wake.
    await workspace.alarm();
    expect(schedule).toHaveBeenCalledTimes(3);
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
    schedule.mockRestore();
    clock.mockRestore();
  });

  it('rejects the alarm for platform retry if recovery scheduling also fails', async () => {
    const { workspace } = await createWorkspaceFixture();
    const store = (workspace as unknown as { store: WorkspaceStore }).store;
    store.todoTransaction(records => records.put('receipt:legacy', JSON.stringify({ createdAt: Date.now() })));
    expect((await workspace.todoRequest(new Request('http://office.internal/todo/tasks', { method: 'POST', body: JSON.stringify({ title: 'Task' }) }))).status).toBe(201);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 25 * 60 * 60 * 1000);
    const schedule = vi.spyOn(workspace, 'schedule').mockRejectedValue(new Error('scheduler unavailable'));
    await expect(workspace.alarm()).rejects.toThrow('scheduler unavailable');
    schedule.mockRestore();
    await workspace.alarm();
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
    clock.mockRestore();
  });

  it('rearms a persisted retry schedule when setting its platform alarm initially fails', async () => {
    const { workspace } = await createWorkspaceFixture();
    const storage = (workspace as unknown as { ctx: { storage: { setAlarm(at: number): Promise<void> } } }).ctx.storage;
    const setAlarm = vi.spyOn(storage, 'setAlarm').mockRejectedValueOnce(new Error('alarm unavailable'));
    const store = (workspace as unknown as { store: WorkspaceStore }).store;
    const fail = vi.spyOn(store, 'todoTransaction').mockImplementationOnce(() => { throw new Error('transient cleanup'); });
    await expect(workspace.maintainTodoReceipts()).rejects.toThrow('alarm unavailable');
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
    fail.mockRestore();
    const request = new Request('http://office.internal/todo/tasks', { method: 'POST', body: JSON.stringify({ title: 'Task' }) });
    expect((await workspace.todoRequest(request)).status).toBe(201);
    expect(setAlarm).toHaveBeenCalledTimes(2);
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
    setAlarm.mockRestore();
  });

  it('does not let malformed receipt metadata block deletion of a private conversation', () => {
    const store = new WorkspaceStore(database().storage as never);
    store.todoTransaction(records => {
      records.put('conversation-receipt:broken', '{broken');
      records.put('conversation-unlink:broken', '{broken');
      records.put('prompt-grant:broken', '{broken');
      records.put('prompt-grant:other', JSON.stringify({ sessionId: 'other-session', createdAt: Date.now() }));
    });
    expect(() => deleteTodoSessionReferences(store, 'deleted-session')).not.toThrow();
    store.todoTransaction(records => {
      expect(records.get('conversation-receipt:broken')).toBeUndefined();
      expect(records.get('conversation-unlink:broken')).toBeUndefined();
      expect(records.get('prompt-grant:broken')).toBeUndefined();
      expect(records.get('prompt-grant:other')).toBeDefined();
    });
  });

  it('deletes proactive receipts for an exact root or delegated session at full quota', () => {
    const db = database();
    const store = new WorkspaceStore(db.storage as never);
    store.todoTransaction(records => {
      records.put('proactive:receipt:root', JSON.stringify({ sessionId: 'child', rootSessionId: 'deleted', before: { title: 'private root' } }));
      records.put('proactive:receipt:child', JSON.stringify({ sessionId: 'deleted', rootSessionId: 'parent', before: { title: 'private child' } }));
      records.put('proactive:receipt:other', JSON.stringify({ sessionId: 'other', rootSessionId: 'other-root', before: { title: 'keep', conversations: ['unrelated'] } }));
      records.put('proactive:receipt:created', JSON.stringify({ sessionId: 'other', rootSessionId: 'other-root', before: null }));
      records.put('proactive:receipt:snapshot', JSON.stringify({ sessionId: 'other', rootSessionId: 'other-root', before: { conversations: ['deleted', 'unrelated'] } }));
      records.put('proactive:receipt:message-source', JSON.stringify({ sessionId: 'other', rootSessionId: 'other-root', before: {
        conversations: [], sources: [{ type: 'message', id: '1', parentId: 'deleted' }],
      } }));
      records.put('proactive:receipt:malformed-snapshot', JSON.stringify({ sessionId: 'other', rootSessionId: 'other-root', before: { conversations: 'invalid' } }));
      records.put('proactive:receipt:broken', '{broken');
      records.put('proactive:receipt:missing-root', JSON.stringify({ sessionId: 'other', before: { title: 'unowned' } }));
    });
    db.raw.exec('UPDATE office_metadata_quota SET bytes=268435456 WHERE id=1');
    deleteTodoSessionReferences(store, 'deleted');
    store.todoTransaction(records => {
      expect(records.list('proactive:receipt:').map(row => row.key)).toEqual(['proactive:receipt:created', 'proactive:receipt:other']);
    });
    expect(Number((db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get() as { bytes: number }).bytes)).toBeLessThan(268435456);
  });

  it('rolls back proactive cleanup and metadata accounting if deletion fails', () => {
    const db = database();
    const store = new WorkspaceStore(db.storage as never);
    store.todoTransaction(records => {
      records.put('proactive:receipt:a', JSON.stringify({ sessionId: 'deleted', rootSessionId: 'root', before: { title: 'private' } }));
      records.put('proactive:receipt:b', JSON.stringify({ sessionId: 'child', rootSessionId: 'deleted', before: { title: 'private' } }));
    });
    const before = db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get();
    const original = db.storage.sql.exec.bind(db.storage.sql);
    const fault = vi.spyOn(db.storage.sql, 'exec').mockImplementation((query, ...bindings) => {
      if (query.startsWith('DELETE FROM office_records') && bindings[0] === 'proactive:receipt:b') throw new Error('injected failure');
      return original(query, ...bindings);
    });
    expect(() => deleteTodoSessionReferences(store, 'deleted')).toThrow('injected failure');
    fault.mockRestore();
    expect(store.todoTransaction(records => records.list('proactive:receipt:'))).toHaveLength(2);
    expect(db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get()).toEqual(before);
  });

  it('does not lose the idle wake when a write interleaves with cleanup', async () => {
    const { workspace } = await createWorkspaceFixture();
    const storage = (workspace as unknown as { ctx: { storage: { get(key: string): Promise<unknown> } } }).ctx.storage;
    const originalGet = storage.get.bind(storage);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    let held = false;
    const spy = vi.spyOn(storage, 'get').mockImplementation(async key => {
      if (key === 'deleted' && !held) { held = true; entered(); await gate; }
      return originalGet(key);
    });
    const cleanup = workspace.maintainTodoReceipts();
    await started;
    const write = workspace.todoRequest(new Request('http://office.internal/todo/tasks', { method: 'POST', body: JSON.stringify({ title: 'Queued write' }) }));
    release();
    await cleanup;
    expect((await write).status).toBe(201);
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
    spy.mockRestore();
  });

  it('keeps a wake armed if cleanup fires after scheduling but before the request body commits', async () => {
    const { workspace } = await createWorkspaceFixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const bytes = new TextEncoder().encode(JSON.stringify({ title: 'Slow write' }));
    const body = new ReadableStream<Uint8Array>({ async start(controller) { await gate; controller.enqueue(bytes); controller.close(); } });
    const request = new Request('http://office.internal/todo/tasks', { method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() }, body, duplex: 'half' } as RequestInit);
    const write = workspace.todoRequest(request);
    for (let i = 0; i < 100 && !(await workspace.listSchedules('maintainTodoReceipts')).length; i += 1) await Promise.resolve();
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
    await workspace.maintainTodoReceipts();
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
    release();
    expect((await write).status).toBe(201);
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
  });

  it('rearms a persisted schedule after an alarm-set failure before accepting writes', async () => {
    const { workspace } = await createWorkspaceFixture();
    const storage = (workspace as unknown as { ctx: { storage: { setAlarm(at: number): Promise<void> } } }).ctx.storage;
    const setAlarm = vi.spyOn(storage, 'setAlarm').mockRejectedValueOnce(new Error('alarm unavailable'));
    const create = () => workspace.todoRequest(new Request('http://office.internal/todo/tasks', { method: 'POST', body: JSON.stringify({ title: 'Task' }) }));
    await expect(create()).rejects.toThrow('alarm unavailable');
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
    expect((await (await workspace.todoRequest(new Request('http://office.internal/todo/tasks'))).json() as { tasks: unknown[] }).tasks).toHaveLength(0);
    expect((await create()).status).toBe(201);
    expect(setAlarm).toHaveBeenCalledTimes(2);
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
    setAlarm.mockRestore();
  });

  it('does not rearm or clean data while durable workspace deletion is pending', async () => {
    const { workspace, values, row } = await createWorkspaceFixture();
    const store = (workspace as unknown as { store: WorkspaceStore }).store;
    store.todoTransaction(records => { records.put('receipt:old', JSON.stringify({ createdAt: 1 })); });
    values.set('deletionPending', { workspaceId: row.id });
    await workspace.maintainTodoReceipts();
    expect(store.todoTransaction(records => records.get('receipt:old'))).toBeDefined();
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(0);
    await expect(workspace.todoRequest(new Request('http://office.internal/todo/tasks', { method: 'POST', body: JSON.stringify({ title: 'Forbidden' }) }))).rejects.toThrow();
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(0);
  });

  it('removes the maintenance wake when the workspace is deleted', async () => {
    const { workspace, row } = await createWorkspaceFixture();
    expect((await workspace.todoRequest(new Request('http://office.internal/todo/tasks', { method: 'POST', body: JSON.stringify({ title: 'Private task' }) }))).status).toBe(201);
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(1);
    await workspace.deleteWorkspace(row.id);
    expect(await workspace.listSchedules('maintainTodoReceipts')).toHaveLength(0);
  });
});
