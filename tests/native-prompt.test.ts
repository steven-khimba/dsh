import { expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { sha256Hex } from '../apps/gateway/src/security.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

it.each(['queue', 'steer'] as const)('preserves native %s delivery through the receipt-protected bridge', async mode => {
  const { env, workspace, row } = await createWorkspaceFixture();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  env.WORKSPACES.getByName = id => {
    if (id !== row.id) throw new Error('Unexpected private workspace');
    return workspace as unknown as ReturnType<typeof env.WORKSPACES.getByName>;
  };
  const owner = await workspace.runtimeRequest(new Request('http://office.internal/sessions', {
    method: 'POST', body: JSON.stringify({ header: { id: 'welcome', createdAt: 1000 } }),
  }), 'current');
  expect(owner.status).toBe(200);
  const pair = await issueNativeSession(env, 'alice');
  const authorization = `Bearer ${pair.accessToken}`;
  const scope = { authorization, 'x-office-organisation': 'org-a', 'content-type': 'application/json' };
  const launch = vi.spyOn(workspace, 'launch').mockResolvedValue(undefined);
  const savedRequests: unknown[] = [];
  const claim = (body: unknown, admissionId?: string) => workspace.runtimeRequest(new Request('http://office.internal/prompt-receipts/claim', {
    method: 'POST', body: JSON.stringify(body), headers: admissionId ? { 'X-Office-Prompt-Admission': admissionId } : {},
  }), 'current');
  const descriptor = async (body: { sessionId: string; requestId: string }) => ({
    sessionId: body.sessionId, requestId: body.requestId, owner: 'native-runtime',
    fingerprint: await sha256Hex(new TextEncoder().encode(JSON.stringify(body))),
  });
  const sendToRuntime = vi.fn(async (request: Request) => {
    expect(new URL(request.url).pathname).toBe('/api/session/prompt');
    expect(request.headers.get('cookie')).toBeNull();
    expect(request.headers.get('authorization')).toBeNull();
    expect(request.headers.get('origin')).toBeNull();
    const body = await request.json() as { rpcId: string; payload: { args: { request: { sessionId: string; requestId: string } } } };
    savedRequests.push(body.payload.args.request);
    const proof = await descriptor(body.payload.args.request);
    const admission = request.headers.get('X-Office-Prompt-Admission')!;
    expect((await claim(proof)).status).toBe(401);
    expect((await claim({ ...proof, requestId: proof.requestId + '-other' }, admission)).status).toBe(401);
    expect((await claim(proof, admission)).status).toBe(200);
    expect((await claim(proof, admission)).status).toBe(401);
    return Response.json({ rpcId: body.rpcId, result: { ok: true, value: { accepted: true } } });
  });
  Object.defineProperty(workspace, 'containerFetch', { value: sendToRuntime });
  const requestId = crypto.randomUUID();
  const submit = (conversation = 'welcome', expectedWorkspaceId?: string) => app.fetch(new Request(`${env.APP_ORIGIN}/api/mobile/v1/workspace/conversations/${conversation}/messages`, {
    method: 'POST', headers: scope, body: JSON.stringify({ requestId, mode, expectedWorkspaceId, text: 'Check the status', timeZone: 'Europe/Dublin' }),
  }), env);
  expect((await submit()).status).toBe(403);
  expect(launch).not.toHaveBeenCalled();
  const disclosureURL = `${env.APP_ORIGIN}/api/mobile/v1/preferences/ai`;
  const disclosure = await app.fetch(new Request(disclosureURL, { headers: { authorization } }), env);
  const policy = await disclosure.json() as { disclosure: { version: string } };
  const consent = (value: unknown) => app.fetch(new Request(disclosureURL, {
    method: 'PUT', headers: scope, body: JSON.stringify(value),
  }), env);
  expect((await consent({ consent: true, version: 'previous-provider' })).status).toBe(409);
  expect((await consent({ consent: true, version: policy.disclosure.version })).status).toBe(200);
  expect((await submit('missing-conversation')).status).toBe(404);
  expect(await (await submit('welcome', 'f'.repeat(32))).json()).toMatchObject({ code: 'workspace_changed' });
  expect(sendToRuntime).not.toHaveBeenCalled();
  for (let retry = 0; retry < 2; retry++) {
    const sent = await submit('welcome', mode === 'steer' ? row.id : undefined);
    expect(sent.status).toBe(200);
    expect(sent.headers.get('X-Office-Organisation')).toBe('org-a');
    expect(await sent.json()).toEqual({ requestId, accepted: true });
  }
  expect(savedRequests).toEqual(Array.from({ length: 2 }, () => ({
    sessionId: 'welcome', requestId: `reagent-ios:${requestId}`, mode,
    content: [{ type: 'text', text: 'Check the status' }], clientTimeZone: 'Europe/Dublin',
  })));
  sendToRuntime.mockImplementationOnce(async request => {
    const body = await request.json() as { payload: { args: { request: { sessionId: string; requestId: string } } } };
    expect((await consent({ consent: false })).status).toBe(200);
    return claim(await descriptor(body.payload.args.request), request.headers.get('X-Office-Prompt-Admission')!);
  });
  expect(await (await submit()).json()).toMatchObject({ code: 'prompt_unconfirmed' });
  expect((await consent({ consent: true, version: policy.disclosure.version })).status).toBe(200);
  sendToRuntime.mockImplementationOnce(async request => {
    const body = await request.json() as { rpcId: string; payload: { args: { request: { sessionId: string; requestId: string } } } };
    expect((await claim(await descriptor(body.payload.args.request), request.headers.get('X-Office-Prompt-Admission')!)).status).toBe(200);
    expect((await consent({ consent: false })).status).toBe(200);
    return Response.json({ rpcId: body.rpcId, result: { ok: true, value: { accepted: true } } });
  });
  expect(await (await submit()).json()).toMatchObject({ code: 'prompt_unconfirmed' });
  env.DEEPSEEK_MODEL = 'changed-model';
  expect((await submit()).status).toBe(403);
  expect(sendToRuntime).toHaveBeenCalledTimes(4);
});
