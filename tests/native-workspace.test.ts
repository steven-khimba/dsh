import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { privateWorkspace } from '../apps/gateway/src/db.js';
import { nativeWorkspace } from '../apps/gateway/src/native-workspace.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { app } from '../apps/gateway/src/index.js';
import { hash, now } from '../apps/gateway/src/security.js';
import type { AppBindings } from '../apps/gateway/src/types.js';
import { environment } from './helpers.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

function testApp() {
  const app = new Hono<AppBindings>();
  app.use('*', async (c, next) => {
    const principal = {
      userId: 'alice', email: 'alice@example.com', name: 'Alice',
      organisationId: 'org-a', sessionHash: 's'.repeat(43), accessHash: 'a'.repeat(43),
      accessExpiresAt: 2_000_000_000, deviceId: '11111111-1111-4111-8111-111111111111', activeCrmMembership: 1,
    };
    c.set('principal', principal);
    c.set('nativePrincipal', principal);
    await next();
  });
  app.route('/workspace', nativeWorkspace);
  return app;
}

describe('native workspace read facade', () => {
  it('registers and unregisters one valuation Live Activity through its private workspace owner', async () => {
    const { env, stub } = await environment();
    const workspaceId = (await privateWorkspace(env, { userId: 'alice', organisationId: 'org-a' })).id;
    const register = vi.fn(async () => Response.json({ conversationId: 'valuation', status: 'running' }));
    const unregister = vi.fn(async () => new Response(null, { status: 204 }));
    Object.assign(stub, {
      registerNativeValuationLiveActivity: register,
      unregisterNativeValuationLiveActivity: unregister,
    });
    const activityId = '11111111-1111-4111-8111-111111111111';
    const app = testApp();
    const request = (method: 'PUT' | 'DELETE', body: unknown) => app.fetch(new Request(
      'https://office.example.com/workspace/valuations/valuation/live-activity', {
        method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      },
    ), env);
    const accepted = await request('PUT', { expectedWorkspaceId: workspaceId, activityId, pushToken: 'ab12' });
    expect(await accepted.json()).toMatchObject({ conversationId: 'valuation', status: 'running' });
    expect(register).toHaveBeenCalledExactlyOnceWith(
      { expectedWorkspaceId: workspaceId, activityId, pushToken: 'ab12' },
      'valuation', 's'.repeat(43), 'a'.repeat(43),
    );
    expect((await request('DELETE', { expectedWorkspaceId: workspaceId, activityId })).status).toBe(204);
    expect(unregister).toHaveBeenCalledExactlyOnceWith(
      { expectedWorkspaceId: workspaceId, activityId }, 'valuation', 's'.repeat(43), 'a'.repeat(43),
    );
  });

  it('warms only the signed-in device’s selected workspace without creating a conversation', async () => {
    const { env, db, stub } = await environment();
    env.NATIVE_IOS_ORGANISATIONS = 'org-a';
    const credentials = await issueNativeSession(env, 'alice');
    await testApp().fetch(new Request('https://office.example.com/workspace'), env);
    const workspaceId = db.raw.prepare(
      "SELECT id FROM workspaces WHERE user_id='alice' AND organisation_id='org-a'",
    ).get()?.id;
    const request = (expectedWorkspaceId: unknown, organisationId: string, authenticated = true) => app.fetch(
      new Request('https://office.example.com/api/mobile/v1/workspace/prewarm', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Office-Organisation': organisationId,
          ...(authenticated ? { Authorization: `Bearer ${credentials.accessToken}` } : {}),
        },
        body: JSON.stringify({ expectedWorkspaceId }),
      }), env,
    );
    expect((await request(workspaceId, 'org-a', false)).status).toBe(401);
    expect((await request(workspaceId, 'org-b')).status).toBe(409);
    expect((await request('0'.repeat(32), 'org-a')).status).toBe(409);
    expect(stub.prewarm).not.toHaveBeenCalled();
    const accepted = await request(workspaceId, 'org-a');
    expect(accepted.status).toBe(202);
    expect(accepted.headers.get('X-Office-Organisation')).toBe('org-a');
    expect(stub.prewarm).toHaveBeenCalledExactlyOnceWith(expect.any(String), await hash(credentials.accessToken));
    expect(stub.launch).not.toHaveBeenCalled();
  });

  it('resolves the principal workspace and exposes bounded public summaries', async () => {
    const { env, db, stub } = await environment();
    stub.status.mockResolvedValue({
      runtime: 'running',
      run: { sessionId: 'private-running-session' },
      artifacts: [{ id: 'private-artifact', filename: 'private.pdf' }],
      conversations: [
        { header: { id: 'visible', createdAt: 200, privateField: 'do not return' }, eventCount: 4, revision: '4', title: '  Current work  ' },
        { header: { id: 'delegated', createdAt: 300, origin: 'subagent' }, eventCount: 2, revision: '2', title: 'Internal worker' },
        { header: { id: 'blank', createdAt: 400, blank: true }, eventCount: 0, revision: '0', title: 'Draft shell' },
        { header: { id: 'voice-11111111-1111-4111-8111-111111111111', createdAt: 500 }, eventCount: 2, revision: '2', title: 'Voice session' },
      ],
    } as never);

    const response = await testApp().fetch(new Request('https://office.example.com/workspace'), env);
    expect(response.status).toBe(200);
    const workspaceId = String(db.raw.prepare(
      "SELECT id FROM workspaces WHERE user_id='alice' AND organisation_id='org-a'",
    ).get()?.id);
    expect(await response.json()).toEqual({
      workspace: { id: workspaceId, readiness: 'ready' },
      conversations: {
        items: [{ id: 'visible', title: 'Current work', createdAt: 200, eventCount: 4, revision: '4' }],
        nextCursor: null,
      },
    });
    expect(env.WORKSPACES.getByName).toHaveBeenCalledExactlyOnceWith(workspaceId);
    expect(stub.initialise).toHaveBeenCalledExactlyOnceWith(workspaceId);
  });

  it('uses a stable bounded cursor without accepting client workspace selection', async () => {
    const { env, stub } = await environment();
    stub.status.mockResolvedValue({
      runtime: 'stopped', artifacts: [],
      conversations: [
        { header: { id: 'a', createdAt: 30 }, eventCount: 3, revision: '3', title: 'A' },
        { header: { id: 'b', createdAt: 20 }, eventCount: 2, revision: '2', title: 'B' },
        { header: { id: 'c', createdAt: 10 }, eventCount: 1, revision: '1', title: 'C' },
      ],
    } as never);
    const app = testApp();
    const first = await app.fetch(new Request('https://office.example.com/workspace/conversations?limit=2'), env);
    const firstBody = await first.json() as { items: { id: string }[]; nextCursor: string };
    expect(firstBody.items.map(item => item.id)).toEqual(['a', 'b']);
    expect(firstBody.nextCursor).toEqual(expect.any(String));

    const second = await app.fetch(new Request(
      `https://office.example.com/workspace/conversations?limit=2&cursor=${encodeURIComponent(firstBody.nextCursor)}`,
    ), env);
    expect(await second.json()).toEqual({
      items: [{ id: 'c', title: 'C', createdAt: 10, eventCount: 1, revision: '1' }],
      nextCursor: null,
    });

    const arbitraryWorkspace = await app.fetch(new Request(
      'https://office.example.com/workspace?workspaceId=another-private-workspace',
    ), env);
    expect(arbitraryWorkspace.status).toBe(400);
    expect(await arbitraryWorkspace.text()).not.toContain('another-private-workspace');
  });

  it('rejects malformed and oversized page controls', async () => {
    const { env, stub } = await environment();
    stub.status.mockResolvedValue({ runtime: 'stopped', artifacts: [], conversations: [] } as never);
    const app = testApp();
    for (const query of ['limit=0', 'limit=101', 'cursor=not-base64!']) {
      const response = await app.fetch(new Request(`https://office.example.com/workspace/conversations?${query}`), env);
      expect(response.status, query).toBe(400);
    }
  });

  it('reads history only through the principal workspace owner', async () => {
    const { env, db, stub } = await environment();
    const history = {
      conversationId: 'visible', revision: '8', eventCount: 8,
      items: [{
        kind: 'message', sequence: 7, time: 1234, role: 'assistant', text: 'Done',
        textTruncated: false, attachments: [], hasUnsupportedContent: false,
      }],
      nextBefore: 7, richParity: 'partial',
    };
    (stub as any).nativeConversationHistory = vi.fn(async () => history);

    const response = await testApp().fetch(new Request(
      'https://office.example.com/workspace/conversations/visible/history?before=8&limit=1',
    ), env);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual(history);
    const workspaceId = String(db.raw.prepare(
      "SELECT id FROM workspaces WHERE user_id='alice' AND organisation_id='org-a'",
    ).get()?.id);
    expect((stub as any).nativeConversationHistory).toHaveBeenCalledExactlyOnceWith('visible', 8, 1);
    const activityResponse = await testApp().fetch(new Request(
      'https://office.example.com/workspace/conversations/visible/history?before=8&limit=1',
      { headers: { 'X-Reagent-Activity': '1' } },
    ), env);
    expect(activityResponse.status).toBe(200);
    expect((stub as any).nativeConversationHistory).toHaveBeenLastCalledWith('visible', 8, 1, true);
    expect(env.WORKSPACES.getByName).toHaveBeenCalledTimes(2);
    expect(env.WORKSPACES.getByName).toHaveBeenLastCalledWith(workspaceId);
  });

  it('rejects unsafe history controls and maps hidden conversations to not found', async () => {
    const { env, stub } = await environment();
    (stub as any).nativeConversationHistory = vi.fn(async () => null);
    const app = testApp();
    for (const path of [
      '/workspace/conversations/visible/history?limit=101',
      '/workspace/conversations/visible/history?before=-1',
      '/workspace/conversations/visible/history?workspaceId=private',
    ]) {
      const response = await app.fetch(new Request(`https://office.example.com${path}`), env);
      expect(response.status, path).toBe(400);
    }
    const wrongWorkspace = await app.fetch(new Request(
      `https://office.example.com/workspace/conversations/visible/history?expectedWorkspaceId=${'f'.repeat(32)}`,
    ), env);
    expect(wrongWorkspace.status).toBe(409);
    expect(await wrongWorkspace.json()).toMatchObject({ code: 'workspace_changed' });
    expect((stub as any).nativeConversationHistory).not.toHaveBeenCalled();
    const hidden = await app.fetch(new Request(
      'https://office.example.com/workspace/conversations/delegated/history',
    ), env);
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).not.toContain('subagent');
  });

  it('opens the owner stream with only the validated native credential hashes', async () => {
    const { env, stub, db } = await environment();
    (stub as any).nativeConversationStream = vi.fn(async () => new Response('event: snapshot\ndata: {}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    }));
    const response = await testApp().fetch(new Request(
      'https://office.example.com/workspace/conversations/visible/stream',
    ), env);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect((stub as any).nativeConversationStream).toHaveBeenCalledExactlyOnceWith(
      'visible', 's'.repeat(43), 'a'.repeat(43), 2_000_000_000,
    );
    const workspaceId = String(db.raw.prepare(
      "SELECT id FROM workspaces WHERE user_id='alice' AND organisation_id='org-a'",
    ).get()?.id);
    const stream = 'https://office.example.com/workspace/conversations/visible/stream';
    const withControls = await testApp().fetch(new Request(`${stream}?controls=1&expectedWorkspaceId=${workspaceId}`), env);
    expect(withControls.status).toBe(200);
    expect((stub as any).nativeConversationStream).toHaveBeenLastCalledWith(
      'visible', 's'.repeat(43), 'a'.repeat(43), 2_000_000_000, true,
    );
    const withActivity = await testApp().fetch(new Request(stream, {
      headers: { 'X-Reagent-Activity': '1' },
    }), env);
    expect(withActivity.status).toBe(200);
    expect((stub as any).nativeConversationStream).toHaveBeenLastCalledWith(
      'visible', 's'.repeat(43), 'a'.repeat(43), 2_000_000_000, false, true,
    );
    const query = await testApp().fetch(new Request(
      'https://office.example.com/workspace/conversations/visible/stream?cursor=forged',
    ), env);
    expect(query.status).toBe(400);
    const wrongWorkspace = await testApp().fetch(new Request(`${stream}?expectedWorkspaceId=${'f'.repeat(32)}`), env);
    expect(wrongWorkspace.status).toBe(409);
    expect(await wrongWorkspace.json()).toMatchObject({ code: 'workspace_changed' });
    expect((stub as any).nativeConversationStream).toHaveBeenCalledTimes(3);
  });
});

it('deletes only a confirmed native conversation revision and completes scoped draft cleanup on retry', async () => {
  const { env, db, workspace, row, values } = await createWorkspaceFixture();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  env.WORKSPACES.getByName = id => {
    expect(id).toBe(row.id);
    return workspace as unknown as ReturnType<typeof env.WORKSPACES.getByName>;
  };
  const ownerWrite = (path: string, body: unknown) => workspace.runtimeRequest(new Request(
    `http://office.internal${path}`, { method: 'POST', body: JSON.stringify(body) },
  ), 'current');
  await ownerWrite('/sessions', { header: { id: 'confirmed-chat', createdAt: 1000 } });
  await ownerWrite('/sessions/confirmed-chat/append', [
    { seq: 0, time: 1000, type: 'session/title', data: { title: 'Confirmed chat' } },
  ]);
  await ownerWrite('/sessions', { header: { id: 'hidden-chat', createdAt: 1001, blank: true } });
  let pair = await issueNativeSession(env, 'alice');
  const deletion = (id: string, expectedRevision: string, organisation = 'org-a', expectedWorkspaceId = row.id) => app.fetch(new Request(
    `${env.APP_ORIGIN}/api/mobile/v1/workspace/conversations/${id}`, { method: 'DELETE',
      headers: { Authorization: `Bearer ${pair.accessToken}`, 'X-Office-Organisation': organisation,
        'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRevision, expectedWorkspaceId }), },
  ), env);
  const history = () => workspace.nativeConversationHistory('confirmed-chat');

  expect((await deletion('confirmed-chat', '1', 'org-b')).status).toBe(409);
  const wrongWorkspace = await deletion('confirmed-chat', '1', 'org-a', 'f'.repeat(32));
  expect(wrongWorkspace.status).toBe(409);
  expect(await wrongWorkspace.json()).toMatchObject({ code: 'workspace_changed' });
  const hidden = await deletion('hidden-chat', '0');
  expect(hidden.status).toBe(404);
  expect(await hidden.json()).toMatchObject({ code: 'conversation_unavailable' });
  expect(await (await deletion('confirmed-chat', '0')).json()).toMatchObject({ code: 'revision_conflict' });
  values.set('run', { sessionId: 'another-chat', startedAt: now() });
  expect(await (await deletion('confirmed-chat', '1')).json()).toMatchObject({ code: 'workspace_busy' });
  values.delete('run');
  expect(await history()).toMatchObject({ revision: '1' });

  const stop = workspace.stopWorkspace.bind(workspace);
  const stopping = vi.spyOn(workspace, 'stopWorkspace').mockImplementationOnce(async () => {
    expect((await ownerWrite('/run/start', { sessionId: 'hidden-chat' })).status).toBe(409);
    await stop();
    db.raw.exec("DELETE FROM sessions WHERE token_kind='ios' AND user_id='alice'");
  });
  expect((await deletion('confirmed-chat', '1')).status).toBe(401);
  expect(stopping).toHaveBeenCalledOnce();
  expect(await history()).toMatchObject({ revision: '1' });
  stopping.mockRestore();
  pair = await issueNativeSession(env, 'alice');

  db.raw.prepare(`INSERT INTO office_drafts(organisation_id,user_id,id,kind,resource_id,base_revision,revision,data_json,updated_at)
    VALUES('org-a','alice','local-draft','chat','confirmed-chat','null',?,'{}',?)`).run(crypto.randomUUID(), now());
  db.raw.prepare(`INSERT INTO office_drafts(organisation_id,user_id,id,kind,resource_id,base_revision,revision,data_json,updated_at)
    VALUES('org-a','alice','pre-session-draft','chat','never-existed','null',?,'{}',?)`).run(crypto.randomUUID(), now());
  db.raw.exec("CREATE TRIGGER interrupted_native_cleanup BEFORE DELETE ON office_drafts BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  expect((await deletion('confirmed-chat', '1')).status).toBe(500);
  expect(await history()).toBeNull();
  db.raw.exec('DROP TRIGGER interrupted_native_cleanup');
  const replay = await deletion('confirmed-chat', '1');
  expect(replay.status).toBe(204);
  expect(replay.headers.get('X-Office-Organisation')).toBe('org-a');
  expect((await deletion('confirmed-chat', '1')).status).toBe(204);
  expect((await deletion('never-existed', '1')).status).toBe(404);
  expect(db.raw.prepare("SELECT 1 FROM office_drafts WHERE id='local-draft'").get()).toBeUndefined();
  expect(db.raw.prepare("SELECT id FROM office_drafts WHERE id='pre-session-draft'").get()).toEqual({ id: 'pre-session-draft' });
  expect(db.raw.prepare("SELECT target_id FROM audit_events WHERE action='conversation.deleted'").all()).toEqual([
    { target_id: 'confirmed-chat' },
  ]);
});
