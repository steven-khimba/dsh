import { expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

it('binds native rename to the original private workspace and the shared runtime', async () => {
  const { env, workspace, row, db } = await createWorkspaceFixture();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  env.WORKSPACES.getByName = id => {
    expect(id).toBe(row.id);
    return workspace as unknown as ReturnType<typeof env.WORKSPACES.getByName>;
  };
  const owner = (path: string, body: unknown) => workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
    method: 'POST', body: JSON.stringify(body),
  }), 'current');
  await owner('/sessions', { header: { id: 'visible', createdAt: 1 } });
  await owner('/sessions', { header: { id: 'hidden', createdAt: 2, blank: true } });
  const pair = await issueNativeSession(env, 'alice');
  const launch = vi.spyOn(workspace, 'launch').mockResolvedValue(undefined);
  const admission = (request: Request) => owner('/native-rename/authority', {
    admissionId: request.headers.get('X-Office-Rename-Admission'), conversationId: 'visible',
  });
  const bridge = vi.fn(async (request: Request) => {
    expect(new URL(request.url).pathname).toBe('/__bridge/native-session-rename');
    expect(request.headers.get('Authorization')).toBeNull();
    expect(request.headers.get('Cookie')).toBeNull();
    expect(await request.json()).toEqual({ conversationId: 'visible', expectedRevision: '0', title: 'Updated title' });
    expect((await admission(request)).status).toBe(204);
    expect((await admission(request)).status).toBe(401);
    await owner('/sessions/visible/append', [{
      type: 'session/title', seq: 0, time: 2, data: { title: 'Updated title', messageSeqs: [], source: { kind: 'user' } },
    }]);
    return Response.json({ title: 'Updated title', revision: '1' });
  });
  Object.defineProperty(workspace, 'containerFetch', { value: bridge });
  const rename = (id: string, expectedWorkspaceId = row.id, organisation = 'org-a') => app.fetch(new Request(
    `${env.APP_ORIGIN}/api/mobile/v1/workspace/conversations/${id}`, { method: 'PATCH',
      headers: { Authorization: `Bearer ${pair.accessToken}`, 'X-Office-Organisation': organisation, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedWorkspaceId, expectedRevision: '0', title: 'Updated title' }), },
  ), env);

  expect((await rename('visible', row.id, 'org-b')).status).toBe(409);
  expect(await (await rename('visible', 'f'.repeat(32))).json()).toMatchObject({ code: 'workspace_changed' });
  expect(await (await rename('hidden')).json()).toMatchObject({ code: 'conversation_unavailable' });
  expect(launch).not.toHaveBeenCalled();
  expect(bridge).not.toHaveBeenCalled();

  const result = await rename('visible');
  expect(result.status).toBe(200);
  expect(result.headers.get('X-Office-Organisation')).toBe('org-a');
  expect(await result.json()).toEqual({ id: 'visible', title: 'Updated title', revision: '1' });
  expect((await workspace.status()).conversations).toContainEqual(expect.objectContaining({ title: 'Updated title', revision: '1' }));

  bridge.mockResolvedValueOnce(Response.json({ error: 'The conversation changed.', code: 'revision_conflict' }, { status: 409 }));
  expect(await (await rename('visible')).json()).toMatchObject({ code: 'revision_conflict' });
  bridge.mockResolvedValueOnce(Response.json({ title: 'Unconfirmed', revision: '0' }));
  expect(await (await rename('visible')).json()).toMatchObject({ code: 'rename_unconfirmed' });
  bridge.mockImplementationOnce(async request => {
    db.raw.exec("DELETE FROM sessions WHERE token_kind='ios' AND user_id='alice'");
    return admission(request);
  });
  expect((await rename('visible')).status).toBe(401);
  expect((await workspace.status()).conversations).toContainEqual(expect.objectContaining({ revision: '1' }));
});
