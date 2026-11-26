import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { privateWorkspace } from '../apps/gateway/src/db.js';
import { hash, now } from '../apps/gateway/src/security.js';
import { handleTodoRequest } from '../apps/gateway/src/todo.js';
import type { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

describe('workspace message capture', () => {
  it('creates a task only for an actual message in the authenticated workspace', async () => {
    const { workspace, env, db, row } = await createWorkspaceFixture();
    env.WORKSPACE_ROUTING = 'subdomain';
    env.WORKSPACES.getByName = vi.fn(() => workspace) as never;
    const runtime = (path: string, body: unknown) => workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }), 'current');
    expect((await runtime('/sessions', { header: { id: 'session-one', createdAt: 1000 } })).status).toBe(200);
    expect((await runtime('/sessions/session-one/append', [
      { seq: 0, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Call the vendor' }] } },
      { seq: 1, type: 'tool/result', data: { content: [{ type: 'text', text: 'Internal output' }] } },
    ])).status).toBe(200);
    const grant = 'workspace-message-grant';
    db.raw.prepare('INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,NULL)')
      .run(await hash(grant), row.id, await hash('alice'), now() + 3600);
    const origin = `https://w-${row.id}.${env.WORKSPACE_DOMAIN}`;
    const add = (id: string) => app.fetch(new Request(`${origin}/office-todo/tasks`, {
      method: 'POST', headers: { cookie: `__Host-office_workspace=${grant}`, origin, 'content-type': 'application/json', 'x-office-organisation': 'org-a' },
      body: JSON.stringify({ title: 'Follow up', sources: [{ type: 'message', id, parentId: 'session-one' }] }),
    }), env);
    const saved = await add('0');
    expect(saved.status).toBe(201);
    const { task } = await saved.json() as { task: { id: string; revision: number } };
    expect((await add('1')).status).toBe(403);
    expect((await add('999')).status).toBe(403);

    const store = (workspace as unknown as { store: WorkspaceStore }).store;
    const inFlight = await handleTodoRequest(new Request('http://office.internal/todo/tasks', {
      method: 'POST', body: JSON.stringify({ title: 'Late link', sources: [{ type: 'message', id: '0', parentId: 'session-one' }] }),
    }), store, async () => { await workspace.deleteHistory('session-one'); });
    expect(inFlight.status).toBe(403);
    const remaining = await handleTodoRequest(new Request(`http://office.internal/todo/tasks/${task.id}`), store);
    expect(await remaining.json()).toMatchObject({ task: { title: 'Follow up', sources: [], revision: task.revision + 1 } });
  });

  it('pages independently through old messages and never exposes internal or replaced events', async () => {
    const { workspace, env, db, row } = await createWorkspaceFixture();
    env.WORKSPACE_ROUTING = 'subdomain';
    env.WORKSPACES.getByName = vi.fn(() => workspace) as never;
    const runtime = (path: string, body: unknown) => workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }), 'current');
    expect((await runtime('/sessions', { header: { id: 'history-one', createdAt: 1000 } })).status).toBe(200);
    const events = Array.from({ length: 65 }, (_, seq) => ({
      seq, type: 'user/message', surfaceOp: seq === 30 ? { op: 'replace', startSeq: 1, endSeq: 1 } : 'append',
      data: { source: { kind: seq === 31 ? 'inject' : 'user' }, content: [{ type: 'text', text: `Message ${seq}` }] },
    }));
    events[32] = { seq: 32, type: 'tool/result', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Hidden tool output' }] } };
    expect((await runtime('/sessions/history-one/append', events)).status).toBe(200);
    const grant = 'workspace-history-grant';
    db.raw.prepare('INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,NULL)')
      .run(await hash(grant), row.id, await hash('alice'), now() + 3600);
    const origin = `https://w-${row.id}.${env.WORKSPACE_DOMAIN}`;
    const read = (query: string, cookie = `__Host-office_workspace=${grant}`) => app.fetch(new Request(`${origin}/office-todo/messages?${query}`, { headers: { cookie } }), env);
    const first = await read('sessionId=history-one');
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('private, no-store');
    let page = await first.json() as { messages: { sequence: number; label: string }[]; nextBefore: number | null };
    const found = [...page.messages];
    expect((await runtime('/sessions/history-one/append', [{ seq: 65, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Later message' }] } }])).status).toBe(200);
    while (page.nextBefore !== null) {
      const response = await read(`sessionId=history-one&before=${page.nextBefore}`);
      expect(response.status).toBe(200);
      page = await response.json() as typeof page;
      expect(page.messages.length).toBeLessThanOrEqual(20);
      found.push(...page.messages);
    }
    expect(found).toHaveLength(61);
    expect(found.map(item => item.sequence)).not.toContain(1);
    expect(found.map(item => item.sequence)).not.toContain(30);
    expect(found.map(item => item.sequence)).not.toContain(31);
    expect(found.map(item => item.sequence)).not.toContain(32);
    expect(found.map(item => item.sequence)).not.toContain(65);
    expect(found.at(-1)).toEqual({ sequence: 0, label: 'You: Message 0' });
    expect((await read('sessionId=other-workspace-session')).status).toBe(404);
    expect((await read('sessionId=history-one&before=50001')).status).toBe(400);
    expect((await read('sessionId=history-one', '')).status).toBe(401);
    const add = (id: string) => app.fetch(new Request(`${origin}/office-todo/tasks`, {
      method: 'POST', headers: { cookie: `__Host-office_workspace=${grant}`, origin, 'content-type': 'application/json', 'x-office-organisation': 'org-a' },
      body: JSON.stringify({ title: 'Follow up', sources: [{ type: 'message', id, parentId: 'history-one' }] }),
    }), env);
    expect((await add('30')).status).toBe(403);
    expect((await add('1')).status).toBe(403);
    expect((await add('31')).status).toBe(403);
    expect((await add('32')).status).toBe(403);
    expect((await add('0')).status).toBe(201);

    expect((await runtime('/sessions', { header: { id: 'history-exact', createdAt: 1000 } })).status).toBe(200);
    expect((await runtime('/sessions/history-exact/append', Array.from({ length: 20 }, (_, seq) => ({
      seq, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `Exact ${seq}` }] },
    })))).status).toBe(200);
    const exact = await (await read('sessionId=history-exact')).json() as typeof page;
    expect(exact.messages).toHaveLength(20);
    expect(exact.nextBefore).toBeNull();

    expect((await runtime('/sessions', { header: { id: 'history-internal', createdAt: 1000 } })).status).toBe(200);
    expect((await runtime('/sessions/history-internal/append', Array.from({ length: 21 }, (_, seq) => ({
      seq, type: 'user/message', surfaceOp: 'append', data: { source: { kind: seq === 0 ? 'user' : 'inject' }, content: [{ type: 'text', text: `Message ${seq}` }] },
    })))).status).toBe(200);
    const empty = await (await read('sessionId=history-internal')).json() as typeof page;
    expect(empty).toEqual({ messages: [], nextBefore: 1 });
    const older = await (await read(`sessionId=history-internal&before=${empty.nextBefore}`)).json() as typeof page;
    expect(older).toEqual({ messages: [{ sequence: 0, label: 'You: Message 0' }], nextBefore: null });
  });

  it('keeps conversation history isolated between workspace grants', async () => {
    const a = await createWorkspaceFixture();
    const b = await createWorkspaceFixture({ initialise: false });
    a.env.WORKSPACE_ROUTING = 'subdomain';
    b.env.DB = a.env.DB;
    const bob = await privateWorkspace(a.env, { userId: 'bob', organisationId: 'org-b' });
    await b.workspace.initialise(bob.id);
    a.env.WORKSPACES.getByName = vi.fn((id: string) => id === a.row.id ? a.workspace : b.workspace) as never;
    const runtime = (path: string, body: unknown) => b.workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }), 'current');
    expect((await runtime('/sessions', { header: { id: 'bob-session', createdAt: 1000 } })).status).toBe(200);
    expect((await runtime('/sessions/bob-session/append', [{ seq: 0, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Private Bob' }] } }])).status).toBe(200);
    const statement = a.db.raw.prepare('INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,NULL)');
    statement.run(await hash('alice-grant'), a.row.id, await hash('alice'), now() + 3600);
    statement.run(await hash('bob-grant'), bob.id, await hash('bob'), now() + 3600);
    const read = (workspaceId: string, grant: string) => app.fetch(new Request(`https://w-${workspaceId}.${a.env.WORKSPACE_DOMAIN}/office-todo/messages?sessionId=bob-session`, { headers: { cookie: `__Host-office_workspace=${grant}` } }), a.env);
    expect((await read(a.row.id, 'alice-grant')).status).toBe(404);
    expect((await read(bob.id, 'alice-grant')).status).toBe(401);
    const authorised = await read(bob.id, 'bob-grant');
    expect(authorised.status).toBe(200);
    expect(await authorised.json()).toEqual({ messages: [{ sequence: 0, label: 'You: Private Bob' }], nextBefore: null });
  });
});
