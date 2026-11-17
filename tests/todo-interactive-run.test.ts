import { describe, expect, it } from 'vitest';
import { createWorkspaceFixture } from './workspace-fixture.js';

describe('proactive To-Do run origin', () => {
  it('admits interactive runs and fails closed for scheduled and unknown origins', async () => {
    const { workspace } = await createWorkspaceFixture();
    const call = (path: string, body: unknown, session = false) => workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(session ? { 'x-office-session-id': 'todo-run' } : {}) },
      body: JSON.stringify(body),
    }), 'current');
    expect((await call('/sessions', { header: { id: 'todo-run', createdAt: 1000 } })).status).toBe(200);
    const change = () => call('/todo/proactive', { operation: 'create', requestId: crypto.randomUUID(), title: 'Call vendor' }, true);
    await call('/run/start', { sessionId: 'todo-run', scheduled: false });
    expect((await change()).status).toBe(201);
    await call('/run/start', { sessionId: 'todo-run', scheduled: true });
    expect((await change()).status).toBe(403);
    await call('/run/start', { sessionId: 'todo-run', scheduled: false });
    expect((await change()).status).toBe(403);
    await call('/run/end', { sessionId: 'todo-run' });
    await call('/run/start', { sessionId: 'todo-run' });
    expect((await change()).status).toBe(403);
  });
});
