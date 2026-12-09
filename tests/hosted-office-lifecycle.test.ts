import { describe, expect, it, vi } from 'vitest';
import { RUN_TASK_LIMIT_MS, RunLeaseCheckpoint, armRunTaskTimer, clearRunTaskTimer, runLeaseRetryDelay, shouldEndRunLease, shouldRecheckRunLeaseAfterTreeWork, shouldRetryRunLeaseCheckpoint } from '../packages/hosted-office/src/lifecycle.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

describe('hosted office task leases', () => {
  it('retains the lease while an idle agent owns detached work', () => {
    expect(shouldEndRunLease('idle', 3, 3, [{ owner: 'session', status: 'running' }], 'session')).toBe(false);
    expect(shouldEndRunLease('idle', 3, 3, [{ owner: 'session', status: 'stopping' }], 'session')).toBe(false);
  });

  it('rechecks joined or concurrently updated idle subagent trees', () => {
    expect(shouldRecheckRunLeaseAfterTreeWork(true, 'idle', 3, 3, 20, 20)).toBe(true);
    expect(shouldRecheckRunLeaseAfterTreeWork(false, 'idle', 3, 3, 20, 21)).toBe(true);
    expect(shouldRecheckRunLeaseAfterTreeWork(false, 'idle', 3, 3, 20, 20)).toBe(false);
    expect(shouldRecheckRunLeaseAfterTreeWork(true, 'running', 3, 3, 20, 20)).toBe(false);
    expect(shouldRecheckRunLeaseAfterTreeWork(true, 'idle', 3, 4, 20, 20)).toBe(false);
  });

  it('deletes the task timer when it fires so a later turn can re-arm it', () => {
    vi.useFakeTimers();
    try {
      const timers = new Map<string, ReturnType<typeof setTimeout>>();
      const onFire = vi.fn();
      armRunTaskTimer(timers, 'session', onFire);
      // Arming twice while pending is a no-op.
      armRunTaskTimer(timers, 'session', onFire);
      expect(timers.size).toBe(1);
      vi.advanceTimersByTime(RUN_TASK_LIMIT_MS - 1);
      expect(onFire).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onFire).toHaveBeenCalledTimes(1);
      expect(timers.has('session')).toBe(false);
      // A new generation arms a fresh timer instead of inheriting the spent one.
      armRunTaskTimer(timers, 'session', onFire);
      expect(timers.has('session')).toBe(true);
      clearRunTaskTimer(timers, 'session');
      expect(timers.has('session')).toBe(false);
      vi.advanceTimersByTime(RUN_TASK_LIMIT_MS * 2);
      expect(onFire).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it('cancels an idle tree wait when a newer turn supersedes its checkpoint', () => {
    const checkpoint = new RunLeaseCheckpoint();
    checkpoint.supersede();
    expect(checkpoint.superseded).toBe(true);
    expect(checkpoint.controller.signal.aborted).toBe(true);
  });

  it('ends only the unchanged idle generation after owned jobs settle', () => {
    expect(shouldEndRunLease('idle', 3, 3, [{ owner: 'session', status: 'completed' }], 'session')).toBe(true);
    expect(shouldEndRunLease('running', 3, 3, [], 'session')).toBe(false);
    expect(shouldEndRunLease('idle', 3, 4, [], 'session')).toBe(false);
  });

  it('backs off checkpoint retries and fences stale generations and shutdown', () => {
    expect([0, 1, 2, 10].map(runLeaseRetryDelay)).toEqual([1000, 2000, 4000, 30000]);
    expect(shouldRetryRunLeaseCheckpoint(false, 'idle', 3, 3)).toBe(true);
    expect(shouldRetryRunLeaseCheckpoint(false, undefined, 3, 3)).toBe(true);
    expect(shouldRetryRunLeaseCheckpoint(false, 'running', 3, 3)).toBe(false);
    expect(shouldRetryRunLeaseCheckpoint(false, 'idle', 3, 4)).toBe(false);
    expect(shouldRetryRunLeaseCheckpoint(true, 'idle', 3, 3)).toBe(false);
  });

  it('keeps a root To-Do write valid across child run transitions', async () => {
    const { workspace } = await createWorkspaceFixture();
    const call = (path: string, body: unknown, headers: Record<string, string> = {}) => workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    }), 'current');
    await call('/sessions', { header: { id: 'root', createdAt: 1000, delegationDepth: 0 } });
    await call('/sessions', { header: { id: 'child', createdAt: 1001, origin: 'subagent', parentSession: 'root', delegationDepth: 1 } });
    await call('/sessions', { header: { id: 'unrelated', createdAt: 1002 } });
    await call('/sessions/root/append', [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'tool/call', data: { turn: 1, step: 1, callId: 'direct', name: 'todo_capture', arguments: '{}' } },
    ]);
    await call('/run/start', { sessionId: 'root', scheduled: false });
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const original = workspace.todoRequest.bind(workspace);
    vi.spyOn(workspace, 'todoRequest').mockImplementationOnce(async (...args) => { entered(); await wait; return original(...args); });
    const pending = call('/todo/proactive', { operation: 'create', requestId: crypto.randomUUID(), title: 'Root task' }, {
      'x-office-session-id': 'root', 'x-office-todo-call-id': 'direct', 'x-office-todo-root-call-id': 'direct', 'x-office-todo-turn-start': '0',
    });
    await ready;
    expect((await call('/run/start', { sessionId: 'child' })).status).toBe(200);
    await call('/run/end', { sessionId: 'child' });
    expect((await call('/run/start', { sessionId: 'unrelated' })).status).toBe(409);
    await call('/run/end', { sessionId: 'unrelated' });
    release();
    expect((await pending).status).toBe(201);
  });

  it('fences an admitted To-Do write when a different root acquires a missing lease', async () => {
    const { workspace, values } = await createWorkspaceFixture();
    const call = (path: string, body: unknown, headers: Record<string, string> = {}) => workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    }), 'current');
    await call('/sessions', { header: { id: 'old-root', createdAt: 1000, delegationDepth: 0 } });
    await call('/sessions', { header: { id: 'new-root', createdAt: 1001, delegationDepth: 0 } });
    await call('/sessions/old-root/append', [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'tool/call', data: { turn: 1, step: 1, callId: 'direct', name: 'todo_capture', arguments: '{}' } },
    ]);
    await call('/run/start', { sessionId: 'old-root', scheduled: false });
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const original = workspace.todoRequest.bind(workspace);
    vi.spyOn(workspace, 'todoRequest').mockImplementationOnce(async (...args) => { entered(); await wait; return original(...args); });
    const pending = call('/todo/proactive', { operation: 'create', requestId: crypto.randomUUID(), title: 'Stale task' }, {
      'x-office-session-id': 'old-root', 'x-office-todo-call-id': 'direct', 'x-office-todo-root-call-id': 'direct', 'x-office-todo-turn-start': '0',
    });
    await ready;
    values.delete('run');
    expect((await call('/run/start', { sessionId: 'new-root', scheduled: false })).status).toBe(200);
    release();
    expect((await pending).status).toBeGreaterThanOrEqual(400);
    const list = await workspace.todoRequest(new Request('http://office.internal/todo/tasks'));
    expect((await list.json() as { tasks: unknown[] }).tasks).toHaveLength(0);
  });
});
