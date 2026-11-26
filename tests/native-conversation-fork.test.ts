import { expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

it('recovers the exact durable fork after source changes and copies only its completed history', async () => {
  const { env, workspace, row } = await createWorkspaceFixture();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  env.TRACE_ARCHIVE = {} as R2Bucket;
  (workspace as unknown as { ctx: Pick<DurableObjectState, 'waitUntil'> }).ctx.waitUntil = vi.fn();
  vi.spyOn(workspace, 'drainTraceArchive').mockResolvedValue(new Set());
  env.WORKSPACES.getByName = id => {
    expect(id).toBe(row.id);
    return workspace as unknown as ReturnType<typeof env.WORKSPACES.getByName>;
  };
  const owner = (path: string, body?: unknown) => workspace.runtimeRequest(new Request(`http://office.internal${path}`, body === undefined
    ? undefined : { method: 'POST', body: JSON.stringify(body) }), 'current');
  expect((await owner('/sessions', { header: { id: 'source', createdAt: 1000, version: 4, cwd: '/workspace' } })).status).toBe(200);
  const message = (seq: number, text: string) => ({
    seq, time: 1000 + seq, type: 'user/message', surfaceOp: 'append',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
  });
  const prefix = [message(0, 'Completed work'), { seq: 1, time: 1001, type: 'turn/end', data: {} }];
  expect((await owner('/sessions/source/append', [...prefix, message(2, 'Next turn')])).status).toBe(200);

  const pair = await issueNativeSession(env, 'alice');
  const headers = { Authorization: `Bearer ${pair.accessToken}`, 'X-Office-Organisation': 'org-a', 'Content-Type': 'application/json' };
  const base = `${env.APP_ORIGIN}/api/mobile/v1/workspace/conversations`;
  const original = { requestId: crypto.randomUUID(), expectedWorkspaceId: row.id, expectedRevision: '3' };
  const fork = (input = original) => app.fetch(new Request(`${base}/source/fork`, { method: 'POST', headers, body: JSON.stringify(input) }), env);
  const launch = vi.spyOn(workspace, 'launch').mockResolvedValue(undefined);
  let child = '';
  let loseResponse = true;
  const bridge = vi.fn(async (request: Request) => {
    expect(new URL(request.url).pathname).toBe('/__bridge/native-session-fork');
    const body = await request.json() as { conversationId: string; sourceId: string; expectedRevision: string };
    expect(body).toMatchObject({ sourceId: 'source', expectedRevision: '3' });
    child = body.conversationId;
    const admissionId = request.headers.get('X-Office-Conversation-Admission');
    const suffix = [{ seq: 2, type: 'session/end-seed', time: 1001, data: { inherited: true } }];
    const commit = { ...body, admissionId, inheritedEventCount: 2, suffix };
    expect((await owner('/native-forks/commit', commit)).status).toBe(401);
    expect((await owner('/native-rename/authority', { admissionId, conversationId: child })).status).toBe(204);
    let summary = await (await owner(`/sessions/${child}/summary`)).json() as {
      title: string; revision: string; eventCount: number; inheritedEventCount: number; header: { createdAt: number };
    } | null;
    if (!summary) {
      const committed = await owner('/native-forks/commit', commit);
      expect(committed.status).toBe(200);
      summary = await committed.json() as NonNullable<typeof summary>;
    }
    expect(summary.inheritedEventCount).toBe(2);
    if (loseResponse) { loseResponse = false; throw new Error('Lost acknowledgement'); }
    return Response.json({ id: child, title: summary.title, revision: summary.revision, eventCount: summary.eventCount, createdAt: summary.header.createdAt });
  });
  Object.defineProperty(workspace, 'containerFetch', { value: bridge });

  expect((await fork({ ...original, expectedWorkspaceId: 'f'.repeat(32) })).status).toBe(409);
  expect(await (await fork({ ...original, expectedRevision: '2' })).json()).toMatchObject({ code: 'revision_conflict' });
  expect(launch).not.toHaveBeenCalled();
  expect(await (await fork()).json()).toMatchObject({ code: 'fork_unconfirmed' });
  const id = child;
  expect(id).toMatch(/^ios-[A-Za-z0-9_-]{43}$/u);
  expect(await (await workspace.traceStatus(id)).json()).toMatchObject({
    enabled: true, captureStart: 0, archivedThrough: 0,
  });
  expect(await (await owner(`/sessions/${id}/events`)).json()).toEqual([
    ...prefix, { seq: 2, type: 'session/end-seed', time: 1001, data: { inherited: true } },
  ]);
  expect((await owner('/sessions/source/append', [message(3, 'Source continued independently')])).status).toBe(200);

  const recovered = await fork();
  expect(recovered.status).toBe(200);
  expect(await recovered.json()).toMatchObject({ id, revision: '3', eventCount: 3 });
  expect(await (await app.fetch(new Request(`${base}/${id}/history`, { headers }), env)).json()).toMatchObject({
    conversationId: id, items: [{ kind: 'message', text: 'Completed work' }],
  });
  expect((await workspace.status()).conversations).toHaveLength(2);
});
