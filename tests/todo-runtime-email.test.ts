import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceFixture } from './workspace-fixture.js';
import { hash, now } from '../apps/gateway/src/security.js';
import type { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';

afterEach(() => vi.unstubAllGlobals());

describe('runtime shared-email task links', () => {
  it('binds each admitted prompt to its exact live browser session and fails closed on revocation', async () => {
    const { workspace, row, db } = await createWorkspaceFixture();
    db.raw.prepare('INSERT INTO connections VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('ms-a', 'org-a', 'alice', 'microsoft', 'subject', 'alice@example.com', JSON.stringify(['Mail.Read.Shared']), 'connected', 1, now(), now());
    db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by,email_addresses_json) VALUES(?,1,?,?,?)')
      .run('org-a', now(), 'alice', JSON.stringify([{ id: 'info', label: 'Info', address: 'info@example.com' }]));
    const accountA = await hash('alice');
    const accountB = await hash('second-account-session');
    const grantA = await hash('workspace-grant-a');
    const grantB = await hash('workspace-grant-b');
    db.raw.prepare('INSERT INTO sessions(token_hash,user_id,organisation_id,expires_at,created_at) VALUES(?,?,?,?,?)').run(accountB, 'alice', 'org-a', now() + 3600, now());
    const addGrant = (grant: string, account: string) => db.raw.prepare('INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,NULL)').run(grant, row.id, account, now() + 3600);
    addGrant(grantA, accountA);
    addGrant(grantB, accountB);
    vi.spyOn(workspace, 'launch').mockResolvedValue(undefined);
    Object.defineProperty(workspace, 'containerFetch', { value: vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } })) });
    const prompt = (requestId: string, account: string, grant: string, sessionId = 'conversation') => workspace.proxy(new Request('https://workspace.example/api/session/prompt', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ payload: { args: { request: { sessionId, requestId } } } }),
    }), account, grant);
    const requestA = crypto.randomUUID();
    const requestB = crypto.randomUUID();
    expect((await prompt(requestA, accountA, grantA)).status).toBe(200);
    expect((await prompt(requestB, accountB, grantB)).status).toBe(200);
    expect((await prompt(requestA, accountB, grantB)).status).toBe(409);
    expect((await prompt(requestA, accountB, grantB, 'another-conversation')).status).toBe(200);
    const call = (path: string, body: unknown, session = false) => workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(session ? { 'x-office-session-id': 'conversation' } : {}) }, body: JSON.stringify(body),
    }), 'current');
    await call('/sessions', { header: { id: 'conversation', createdAt: 1000 } });
    await call('/sessions/conversation/append', [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'user/message', data: { source: { kind: 'user', rpcId: requestA } } },
      { seq: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: requestB } } },
    ]);
    await call('/run/start', { sessionId: 'conversation', scheduled: false });
    const fetch = vi.fn(async () => Response.json({ id: 'message-1', subject: 'Test', body: { content: 'Hello' } }));
    vi.stubGlobal('fetch', fetch);
    const create = () => call('/todo/tasks', { title: 'Follow up', sources: [{ type: 'email', id: 'message-1', parentId: 'shared:info' }] }, true);
    expect((await create()).status).toBe(201);
    const store = (workspace as unknown as { store: WorkspaceStore }).store;
    const grantKey = `prompt-grant:${await hash(`conversation\u0000${requestB}`)}`;
    const originalBinding = store.todoTransaction(records => records.get(grantKey));
    expect(originalBinding).toBeDefined();
    const binding = JSON.parse(originalBinding!) as { createdAt: number };
    store.todoTransaction(records => records.put(grantKey, JSON.stringify({ ...binding, createdAt: Date.now() - 25 * 60 * 60 * 1000 })));
    expect((await create()).status).toBe(403);
    expect((await prompt(requestB, accountB, grantB)).status).toBe(409);
    store.todoTransaction(records => records.put(grantKey, originalBinding!));
    db.raw.prepare('DELETE FROM workspace_sessions WHERE token_hash=?').run(grantB);
    expect((await create()).status).toBe(403);
    expect(fetch).toHaveBeenCalledTimes(1);
    addGrant(grantB, accountB);
    fetch.mockImplementationOnce(async () => {
      db.raw.prepare('DELETE FROM sessions WHERE token_hash=?').run(accountB);
      return Response.json({ id: 'message-1', subject: 'Test', body: { content: 'Hello' } });
    });
    expect((await create()).status).toBeGreaterThanOrEqual(400);
    expect(fetch).toHaveBeenCalledTimes(2);
    db.raw.prepare('INSERT INTO sessions(token_hash,user_id,organisation_id,expires_at,created_at) VALUES(?,?,?,?,?)').run(accountB, 'alice', 'org-a', now() + 3600, now());
    addGrant(grantB, accountB);
    fetch.mockImplementationOnce(async () => {
      db.raw.prepare('UPDATE estate_settings SET email_addresses_json=? WHERE organisation_id=?').run('[]', 'org-a');
      return Response.json({ id: 'message-1', subject: 'Test', body: { content: 'Hello' } });
    });
    expect((await create()).status).toBeGreaterThanOrEqual(400);
    db.raw.prepare('UPDATE estate_settings SET email_addresses_json=? WHERE organisation_id=?').run(JSON.stringify([{ id: 'info', label: 'Info', address: 'info@example.com' }]), 'org-a');
    fetch.mockImplementationOnce(async () => {
      db.raw.prepare("UPDATE memberships SET status='inactive' WHERE organisation_id='org-a' AND user_id='alice'").run();
      return Response.json({ id: 'message-1', subject: 'Test', body: { content: 'Hello' } });
    });
    expect((await create()).status).toBeGreaterThanOrEqual(400);
    db.raw.prepare("UPDATE memberships SET status='active' WHERE organisation_id='org-a' AND user_id='alice'").run();
    fetch.mockImplementationOnce(async () => {
      await call('/run/end', { sessionId: 'conversation' });
      return Response.json({ id: 'message-1', subject: 'Test', body: { content: 'Hello' } });
    });
    expect((await create()).status).toBeGreaterThanOrEqual(400);
    expect(fetch).toHaveBeenCalledTimes(5);
    await call('/run/start', { sessionId: 'conversation', scheduled: false });
    await call('/sessions/conversation/append', [{ seq: 3, type: 'user/message', data: { source: { kind: 'schedule' } } }]);
    expect((await create()).status).toBe(403);
    expect(fetch).toHaveBeenCalledTimes(5);
    await call('/sessions/conversation/append', [
      { seq: 4, type: 'turn/end', data: { turn: 1 } },
      { seq: 5, type: 'turn/start', data: { turn: 2 } },
      { seq: 6, type: 'user/message', data: { source: { kind: 'user', rpcId: requestA } } },
    ]);
    expect((await create()).status).toBe(201);
  });
});
