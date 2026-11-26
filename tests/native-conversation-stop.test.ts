import { expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

it('admits only an exact stop addressed to the signed-in device workspace', async () => {
  const { env, workspace, row, db } = await createWorkspaceFixture();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  env.WORKSPACES.getByName = id => {
    expect(id).toBe(row.id);
    return workspace as unknown as ReturnType<typeof env.WORKSPACES.getByName>;
  };
  const owner = (path: string, body: unknown) => workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
    method: 'POST', body: JSON.stringify(body),
  }), 'current');
  await owner('/sessions', { header: { id: 'work', createdAt: 1 } });
  await owner('/sessions', { header: { id: 'hidden', createdAt: 2, blank: true } });
  const credentials = await issueNativeSession(env, 'alice');
  const target = { expectedWorkspaceId: row.id, turnSequence: 5, turnStartedAt: 1001 };
  const stop = (id = 'work', input: object = target, organisation = 'org-a') => app.fetch(new Request(
    `${env.APP_ORIGIN}/api/mobile/v1/workspace/conversations/${id}/stop`, {
      method: 'POST', headers: {
        Authorization: `Bearer ${credentials.accessToken}`,
        'X-Office-Organisation': organisation, 'Content-Type': 'application/json',
      }, body: JSON.stringify(input),
    },
  ), env);
  const launch = vi.spyOn(workspace, 'launch').mockResolvedValue(undefined);
  const admit = (request: Request, conversationId = 'work') => owner('/native-rename/authority', {
    admissionId: request.headers.get('X-Office-Conversation-Admission'), conversationId,
  });
  const bridge = vi.fn(async (request: Request) => {
    expect(new URL(request.url).pathname).toBe('/__bridge/native-session-cancel');
    expect(request.headers.has('Authorization') || request.headers.has('Cookie')).toBe(false);
    expect(await request.json()).toEqual({ conversationId: 'work', turnSequence: 5, turnStartedAt: 1001 });
    expect((await admit(request, 'hidden')).status).toBe(401);
    expect((await admit(request)).status).toBe(204);
    expect((await admit(request)).status).toBe(401);
    return Response.json({ accepted: true });
  });
  Object.defineProperty(workspace, 'containerFetch', { value: bridge });

  expect((await stop('work', target, 'other')).status).toBe(409);
  expect(await (await stop('work', { ...target, expectedWorkspaceId: 'f'.repeat(32) })).json())
    .toMatchObject({ code: 'workspace_changed' });
  expect((await stop('work', { ...target, turnStartedAt: 10.25 })).status).toBe(400);
  expect((await stop('hidden')).status).toBe(404);
  expect(launch).not.toHaveBeenCalled();
  expect(bridge).not.toHaveBeenCalled();

  const result = await stop();
  expect(result.status).toBe(200);
  expect(result.headers.get('X-Office-Organisation')).toBe('org-a');
  expect(await result.json()).toEqual({ accepted: true });
  bridge.mockResolvedValueOnce(Response.json({ error: 'This response ended.', code: 'turn_changed' }, { status: 409 }));
  expect(await (await stop()).json()).toMatchObject({ code: 'turn_changed' });
  bridge.mockResolvedValueOnce(Response.json({ accepted: false }));
  expect(await (await stop()).json()).toMatchObject({ code: 'stop_unconfirmed' });
  bridge.mockResolvedValueOnce(new Response('Route not found', { status: 404 }));
  expect(await (await stop()).json()).toMatchObject({ code: 'stop_unavailable' });
  bridge.mockImplementationOnce(async request => {
    db.raw.exec("DELETE FROM sessions WHERE token_kind='ios' AND user_id='alice'");
    return admit(request);
  });
  expect((await stop()).status).toBe(401);
});
