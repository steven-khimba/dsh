import { expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

it('recovers a lost create acknowledgement from the same durable conversation, including after its first event', async () => {
  const { env, workspace, row, db, values } = await createWorkspaceFixture();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  env.WORKSPACES.getByName = id => {
    expect(id).toBe(row.id);
    return workspace as unknown as ReturnType<typeof env.WORKSPACES.getByName>;
  };
  const owner = (path: string, body?: unknown) => workspace.runtimeRequest(new Request(`http://office.internal${path}`, body === undefined
    ? undefined : { method: 'POST', body: JSON.stringify(body) }), 'current');
  const pair = await issueNativeSession(env, 'alice');
  const headers = { Authorization: `Bearer ${pair.accessToken}`, 'X-Office-Organisation': 'org-a', 'Content-Type': 'application/json' };
  const base = `${env.APP_ORIGIN}/api/mobile/v1/workspace/conversations`;
  const launch = vi.spyOn(workspace, 'launch').mockResolvedValue(undefined);
  const original = { requestId: crypto.randomUUID(), expectedWorkspaceId: row.id };
  const send = (body = original) => app.fetch(new Request(base, { method: 'POST', headers, body: JSON.stringify(body) }), env);
  let conversationId = '';
  let loseResponse = true;
  let revokeAfterAdmission = false;
  const bridge = vi.fn(async (request: Request) => {
    expect(new URL(request.url).pathname).toBe('/__bridge/native-session-create');
    expect(request.headers.get('Authorization')).toBeNull();
    const { conversationId: id } = await request.json() as { conversationId: string };
    expect(id).toMatch(/^ios-[A-Za-z0-9_-]{43}$/u);
    conversationId = id;
    const admission = () => owner('/native-rename/authority', {
      admissionId: request.headers.get('X-Office-Conversation-Admission'), conversationId: id,
    });
    const header = { id, createdAt: 1000, cwd: '/workspace' };
    expect((await owner('/sessions', { header })).status).toBe(401);
    expect((await admission()).status).toBe(204);
    const path = `/sessions/${id}/summary`;
    expect((await owner('/sessions', { header })).status).toBe(401);
    expect((await owner('/sessions', { header, nativeCreateAdmissionId: false })).status).toBe(401);
    const nativeCreateAdmissionId = request.headers.get('X-Office-Conversation-Admission');
    expect(nativeCreateAdmissionId).not.toBeNull();
    const existing = await (await owner(path)).json();
    if (!existing) {
      if (revokeAfterAdmission) {
        db.raw.exec("DELETE FROM sessions WHERE token_kind='ios' AND user_id='alice'");
        const rejected = await owner('/sessions', { header, nativeCreateAdmissionId });
        expect(rejected.status).toBe(401);
        return rejected;
      }
      expect((await owner('/sessions', { header, nativeCreateAdmissionId })).status).toBe(200);
    }
    const summary = await (await owner(path)).json() as { title: string; eventCount: number; revision: string };
    if (loseResponse) { loseResponse = false; throw new Error('Lost create acknowledgement'); }
    return Response.json({ id, title: summary.title, createdAt: header.createdAt, eventCount: summary.eventCount, revision: summary.revision });
  });
  Object.defineProperty(workspace, 'containerFetch', { value: bridge });
  const mismatch = await send({ ...original, expectedWorkspaceId: 'f'.repeat(32) });
  expect(mismatch.status).toBe(409);
  expect(launch).not.toHaveBeenCalled();
  expect(await (await send()).json()).toMatchObject({ code: 'create_unconfirmed' });
  const id = conversationId;
  const opened = await (await app.fetch(new Request(`${base}/${id}/history`, { headers }), env)).json();
  expect(opened).toMatchObject({ conversationId: id, revision: '0', items: [] });

  await owner(`/sessions/${id}/append`, [{ seq: 0, type: 'session/title', time: 1001,
    data: { title: 'Already started', messageSeqs: [], source: { kind: 'user' } } }]);
  const capacity = vi.spyOn((workspace as unknown as { store: { sessionCapacityReached(): boolean } }).store,
    'sessionCapacityReached').mockReturnValue(true);
  const replay = await send({ ...original, requestId: original.requestId.toUpperCase() });
  expect(replay.status).toBe(200);
  expect(replay.headers.get('X-Office-Organisation')).toBe('org-a');
  expect(await replay.json()).toMatchObject({ id, title: 'Already started', eventCount: 1, revision: '1' });
  expect((await workspace.status()).conversations).toHaveLength(1);
  const blocked = await send({ ...original, requestId: crypto.randomUUID() });
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({ code: 'workspace_conversation_limit' });
  capacity.mockRestore();

  const deleted = await app.fetch(new Request(`${base}/${id}`, { method: 'DELETE', headers,
    body: JSON.stringify({ expectedRevision: '1', expectedWorkspaceId: row.id }) }), env);
  expect(deleted.status).toBe(204);
  expect(await (await send()).json()).toMatchObject({ code: 'conversation_deleted' });
  expect(bridge).toHaveBeenCalledTimes(2);

  values.set('epoch', 'current');
  revokeAfterAdmission = true;
  expect((await send({ ...original, requestId: crypto.randomUUID() })).status).toBe(401);
  expect((await workspace.status()).conversations).toHaveLength(0);
});
