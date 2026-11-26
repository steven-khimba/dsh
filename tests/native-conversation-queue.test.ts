import { expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

it('scopes pending messages and rechecks consent before changing a prompt', async () => {
  const { env, workspace, row } = await createWorkspaceFixture();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  env.WORKSPACES.getByName = id => {
    expect(id).toBe(row.id);
    return workspace as unknown as ReturnType<typeof env.WORKSPACES.getByName>;
  };
  const owner = (path: string, body: unknown) => workspace.runtimeRequest(new Request(`http://office.internal${path}`, {
    method: 'POST', body: JSON.stringify(body),
  }), 'current');
  await owner('/sessions', { header: { id: 'visible', createdAt: 1 } });
  await owner('/sessions', { header: { id: 'hidden', createdAt: 1, blank: true } });
  const credentials = await issueNativeSession(env, 'alice');
  const headers = {
    Authorization: `Bearer ${credentials.accessToken}`, 'X-Office-Organisation': 'org-a', 'Content-Type': 'application/json',
  };
  const disclosure = `${env.APP_ORIGIN}/api/mobile/v1/preferences/ai`;
  const preference = await (await app.fetch(new Request(disclosure, { headers }), env)).json() as { disclosure: { version: string } };
  const consent = (accepted: boolean) => app.fetch(new Request(disclosure, {
    method: 'PUT', headers, body: JSON.stringify(accepted ? { consent: true, version: preference.disclosure.version } : { consent: false }),
  }), env);
  const queueURL = (id: string) => `${env.APP_ORIGIN}/api/mobile/v1/workspace/conversations/${id}/queue`;
  const list = (query = '', id = 'visible', expectedWorkspaceId = row.id) => app.fetch(new Request(
    queueURL(id) + '?expectedWorkspaceId=' + expectedWorkspaceId + query, { headers },
  ), env);
  const mutate = (input: object) => app.fetch(new Request(queueURL('visible'), {
    method: 'POST', headers, body: JSON.stringify({ expectedWorkspaceId: row.id, ...input }),
  }), env);
  const rowView = {
    id: 'pending', revision: 'a'.repeat(64), text: 'Follow up next',
    placement: 'queued', canEdit: true, canSteer: true, hasAttachments: false,
  };
  const target = { itemId: rowView.id, expectedRevision: rowView.revision };
  const cursor = `10.${'b'.repeat(64)}`;
  const admission = (request: Request, conversationId = 'visible') => owner('/native-rename/authority', {
    admissionId: request.headers.get('X-Office-Conversation-Admission'), conversationId,
  });
  const bridge = vi.fn(async (request: Request) => {
    expect(new URL(request.url).pathname).toBe('/__bridge/native-session-queue');
    expect(request.headers.has('Authorization') || request.headers.has('Cookie')).toBe(false);
    expect((await admission(request, 'hidden')).status).toBe(401);
    expect((await admission(request)).status).toBe(204);
    expect((await admission(request)).status).toBe(401);
    const body = await request.json() as { kind: string };
    if (body.kind === 'list') {
      expect(body).toEqual({ conversationId: 'visible', kind: 'list', cursor });
      return Response.json({ available: true, items: [rowView], nextCursor: null });
    }
    expect(body).toEqual({ conversationId: 'visible', kind: body.kind, ...target,
      ...(body.kind === 'edit' ? { text: 'A revised follow-up' } : {}) });
    return Response.json({ accepted: true });
  });
  vi.spyOn(workspace, 'launch').mockResolvedValue(undefined);
  Object.defineProperty(workspace, 'containerFetch', { value: bridge });

  expect((await list(`&cursor=${cursor}&cursor=${cursor}`)).status).toBe(400);
  expect((await list('&cursor=forged')).status).toBe(400);
  expect((await list('&unexpected=1')).status).toBe(400);
  expect((await list('', 'visible', 'f'.repeat(32))).status).toBe(409);
  expect((await list('', 'hidden')).status).toBe(404);
  expect((await mutate({ kind: 'remove', ...target, expectedWorkspaceId: 'f'.repeat(32) })).status).toBe(409);
  expect(await (await mutate({ kind: 'edit', ...target, text: 'A revised follow-up' })).json())
    .toMatchObject({ code: 'ai_consent_required' });
  expect(bridge).not.toHaveBeenCalled();

  const listed = await list(`&cursor=${cursor}`);
  expect(listed.status).toBe(200);
  expect(listed.headers.get('X-Office-Organisation')).toBe('org-a');
  expect(await listed.json()).toEqual({ available: true, items: [rowView], nextCursor: null });
  expect((await mutate({ kind: 'remove', ...target })).status).toBe(200);
  expect((await consent(true)).status).toBe(200);
  expect((await mutate({ kind: 'edit', ...target, text: 'A revised follow-up' })).status).toBe(200);
  expect((await mutate({ kind: 'steer', ...target })).status).toBe(200);

  bridge.mockImplementationOnce(async request => {
    expect((await consent(false)).status).toBe(200);
    return admission(request);
  });
  const withdrawn = await mutate({ kind: 'steer', ...target });
  expect(withdrawn.status).toBe(403);
  expect(await withdrawn.json()).toMatchObject({ code: 'ai_consent_required' });
  bridge.mockResolvedValueOnce(Response.json({ error: 'The pending message changed.', code: 'queue_changed' }, { status: 409 }));
  expect(await (await mutate({ kind: 'remove', ...target })).json()).toMatchObject({ code: 'queue_changed' });
  bridge.mockResolvedValueOnce(Response.json({ accepted: false }));
  expect(await (await mutate({ kind: 'remove', ...target })).json()).toMatchObject({ code: 'queue_unconfirmed' });
});
