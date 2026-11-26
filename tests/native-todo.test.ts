import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { nativeTodoSourceDetail } from '../apps/gateway/src/native-todo-source-detail.js';
import { handleTodoProactiveRequest } from '../apps/gateway/src/todo-proactive.js';
import type { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';
import { accountRequest } from './helpers.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

async function fixture() {
  const { env, workspace, row } = await createWorkspaceFixture();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  env.WORKSPACES.getByName = id => {
    if (id !== row.id) throw new Error('Unexpected workspace');
    return workspace as unknown as ReturnType<typeof env.WORKSPACES.getByName>;
  };
  const pair = await issueNativeSession(env, 'alice');
  const request = (path: string, method = 'GET', body?: unknown, requestId?: string, organisationId = 'org-a') => app.fetch(new Request(
    `${env.APP_ORIGIN}/api/mobile/v1/todo${path}`, { method,
      headers: { Authorization: `Bearer ${pair.accessToken}`, 'X-Office-Organisation': organisationId,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(requestId ? { 'Idempotency-Key': requestId } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body), },
  ), env);
  return { env, request, workspace, row };
}

describe('native To-Do gateway', () => {
  it('uses exact assistant change receipts across web and iPhone and refuses undo of edited tasks', async () => {
    const { env, request, workspace, row } = await fixture();
    const store = (workspace as unknown as { store: WorkspaceStore }).store;
    const rootSessionId = 'assistant-change-root';
    store.createSession({ header: { id: rootSessionId, createdAt: 1000 } });
    store.append(rootSessionId, [{ seq: 0, type: 'session/title', data: { title: 'Arrange the viewing' } }]);
    const actor = { sessionId: 'child-run', rootSessionId, callId: 'tool-call', rootCallId: 'root-call', turnStartSeq: 0 };
    const assistant = (input: unknown) => handleTodoProactiveRequest(new Request('https://office.internal/todo/proactive', {
      method: 'POST', body: JSON.stringify(input),
    }), store, actor);
    const edited = await request('/tasks', 'POST', { title: 'Original' }, crypto.randomUUID());
    const original = (await edited.json() as { task: { id: string } }).task;
    const updateId = crypto.randomUUID().toUpperCase();
    const createId = crypto.randomUUID();
    expect((await assistant({ operation: 'update', requestId: updateId, taskId: original.id,
      expectedRevision: 1, title: 'Assistant edit' })).status).toBe(200);
    const created = await assistant({ operation: 'create', requestId: createId, title: 'Assistant task' });
    const { task } = await created.json() as { task: { id: string } };
    const route = (suffix = '', scope = row.id) => `/assistant-changes${suffix}?expectedWorkspaceId=${scope}`;
    const receiptRoute = (receipt: string, action: string, taskID: string, afterRevision: number, scope = row.id) =>
      `${route(`/${receipt}/${action}`, scope)}&expectedTaskId=${taskID}&expectedAfterRevision=${afterRevision}`;
    const updated = (action: string) => receiptRoute(updateId, action, original.id, 2);
    const expired = await request(receiptRoute(crypto.randomUUID(), 'undo', original.id, 2), 'POST');
    expect(await expired.json()).toMatchObject({ code: 'undo_expired' });
    expect((await request('/assistant-changes')).status).toBe(400);
    expect((await request(route(`/${updateId}/undo`), 'POST')).status).toBe(400);
    const wrong = await request(receiptRoute(updateId, 'undo', original.id, 2, 'f'.repeat(32)), 'POST');
    expect(await wrong.json()).toMatchObject({ code: 'workspace_changed' });
    const list = await request(route());
    const actual = await list.json() as { changes: { receiptId: string; title: string; undoable: boolean; taskId: string; createdAt: string }[] };
    expect(actual.changes.find(change => change.receiptId === updateId)).toEqual({
      receiptId: updateId, taskId: original.id, afterRevision: 2, title: 'Assistant edit', undoable: true, createdAt: expect.any(String),
    });
    expect(await (await request(updated('conversation'))).json()).toMatchObject({
      id: rootSessionId, title: 'Arrange the viewing', revision: '1',
    });
    const wrongTarget = await request(receiptRoute(createId, 'undo', original.id, 1), 'POST');
    expect(await wrongTarget.json()).toMatchObject({ code: 'undo_conflict' });
    const sibling = await request('/tasks', 'POST', { title: 'Keep this card first' }, crypto.randomUUID());
    const arrangement = await sibling.json() as { task: { id: string }; boardRevision: number };
    const moved = await request(`/tasks/${arrangement.task.id}/move`, 'POST', {
      expectedRevision: 1, expectedBoardRevision: arrangement.boardRevision, status: 'todo', beforeId: original.id,
    }, crypto.randomUUID());
    expect(moved.status).toBe(200);
    const beforeUndo = await (await request(`/tasks/${original.id}`)).json() as { task: { order: number } };
    const undone = await request(updated('undo'), 'POST');
    const acknowledgement = { undone: true, receiptId: updateId, taskId: original.id, afterRevision: 2 };
    expect(await undone.json()).toEqual(acknowledgement);
    expect(await (await request(updated('undo'), 'POST')).json()).toEqual(acknowledgement);
    expect(await (await app.fetch(accountRequest(`/api/todo/tasks/${original.id}`), env)).json()).toMatchObject({
      task: { title: 'Original', revision: 3, order: beforeUndo.task.order },
    });
    expect((await request(updated('conversation'))).status).toBe(404);
    expect((await request(`/tasks/${task.id}`, 'PATCH', { title: 'Edited by user', expectedRevision: 1 }, crypto.randomUUID())).status).toBe(200);
    const conflict = await request(receiptRoute(createId, 'undo', task.id, 1), 'POST');
    expect(await conflict.json()).toMatchObject({ code: 'undo_conflict' });
    expect(await (await request(route())).json()).toMatchObject({
      changes: [{ receiptId: createId, title: 'Edited by user', undoable: false }],
    });
    // Removing an old receipt frees the UUID in the owner. A fresher edit to
    // the same task still has a different generation.
    store.todoTransaction(records => records.remove(`proactive:receipt:${updateId}`));
    expect((await assistant({ operation: 'update', requestId: updateId, taskId: original.id,
      expectedRevision: 3, title: 'New assistant edit' })).status).toBe(200);
    expect(await (await request(updated('undo'), 'POST')).json()).toMatchObject({ code: 'undo_conflict' });
    expect((await request(updated('conversation'))).status).toBe(404);
    expect(await (await request(`/tasks/${original.id}`)).json()).toMatchObject({
      task: { title: 'New assistant edit', revision: 4 },
    });
    expect((await request('/proactive/recent')).status).toBe(404);
    expect((await request(`/proactive/${updateId}/undo`, 'POST')).status).toBe(404);
  });

  it('captures a visible Work message once, scopes recovery, and rejects replaced or hidden sources', async () => {
    const { request, workspace, row } = await fixture();
    const runtime = (path: string, body: unknown) => workspace.runtimeRequest(new Request(`https://office.internal${path}`, {
      method: 'POST', body: JSON.stringify(body),
    }), 'current');
    const message = { seq: 0, type: 'user/message', surfaceOp: 'append',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: `${' '.repeat(150)}Call the vendor` }] } };
    for (const [id, blank] of [['visible-capture', false], ['hidden-capture', true]] as const) {
      expect((await runtime('/sessions', { header: { id, createdAt: 1000, blank } })).status).toBe(200);
      expect((await runtime(`/sessions/${id}/append`, [message])).status).toBe(200);
    }
    const source = { type: 'message', id: '0', parentId: 'visible-capture' };
    const body = { title: 'Call vendor', sources: [source] };
    const requestId = crypto.randomUUID();
    const scoped = `/tasks/from-message?expectedWorkspaceId=${row.id}`;
    expect((await request('/tasks/from-message', 'POST', body, requestId)).status).toBe(400);
    expect((await request(scoped, 'POST', { title: body.title }, requestId)).status).toBe(400);
    const wrong = await request(`/tasks/from-message?expectedWorkspaceId=${'f'.repeat(32)}`, 'POST', body, requestId);
    expect(wrong.status).toBe(409);
    expect(await wrong.json()).toMatchObject({ code: 'workspace_changed' });
    expect((await request(scoped, 'POST', { ...body, sources: [{ ...source, parentId: 'hidden-capture' }] }, requestId)).status).toBe(403);
    const created = await request(scoped, 'POST', body, requestId);
    expect(created.status).toBe(201);
    const { task } = await created.json() as { task: { id: string; sources: unknown[] } };
    expect(task.sources).toEqual([source]);
    expect((await runtime('/sessions/visible-capture/append', [{
      ...message, seq: 1, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
    }])).status).toBe(200);
    expect(await workspace.nativeConversationHistory('visible-capture')).toMatchObject({
      items: [{ kind: 'message', sequence: 0, captureUnavailable: true }],
    });
    const stale = await request(scoped, 'POST', body, crypto.randomUUID());
    expect(stale.status).toBe(403);
    expect(await stale.json()).toMatchObject({ code: 'source_unavailable' });
    const substituted = await request(scoped, 'POST', { ...body, title: 'Different request' }, requestId);
    expect(substituted.status).toBe(409);
    expect(await substituted.json()).toMatchObject({ code: 'request_conflict' });
    await workspace.deleteHistory('visible-capture');
    const replay = await request(scoped, 'POST', body, requestId);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ task: { id: task.id, sources: [] } });
    expect(await (await request('/tasks')).json()).toMatchObject({ total: 1 });
  });

  it('opens exact private conversations linked in web and fences task and workspace changes', async () => {
    const { request, workspace, row } = await fixture();
    const created = await request('/tasks', 'POST', { title: 'Review work' }, crypto.randomUUID());
    const { task } = await created.json() as { task: { id: string } };
    const path = `/tasks/${task.id}/conversations`;
    const visible = crypto.randomUUID();
    const hidden = crypto.randomUUID();
    const unrelated = crypto.randomUUID();
    const owner = (path: string, body: unknown) => workspace.runtimeRequest(new Request(`https://office.internal${path}`, {
      method: 'POST', body: JSON.stringify(body),
    }), 'current');
    for (const id of [visible, hidden, unrelated]) {
      expect((await owner('/sessions', { header: { id, createdAt: 1000, ...(id === hidden ? { blank: true } : {}) } })).status).toBe(200);
    }
    const titlePrefix = 'a'.repeat(198);
    expect((await owner(`/sessions/${visible}/append`, [
      { seq: 0, time: 1001, type: 'session/title', data: { title: `${titlePrefix}🏠 follow-up` } },
    ])).status).toBe(200);
    const query = (revision: number, workspaceID = row.id) => `${path}?expectedRevision=${revision}&expectedWorkspaceId=${workspaceID}`;
    expect(await (await request(query(1))).json()).toEqual({ items: [] });
    for (const [expectedRevision, sessionId] of [visible, hidden].entries()) {
      const link = await workspace.todoRequest(new Request(`https://office.internal/todo${path}`, {
        method: 'POST', body: JSON.stringify({ sessionId, requestId: crypto.randomUUID(), expectedRevision: expectedRevision + 1 }),
      }));
      expect(link.status).toBe(200);
    }
    const result = await request(query(3));
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect(await result.json()).toEqual({
      items: [{ id: visible, title: `${titlePrefix}…`, createdAt: 1000, eventCount: 1, revision: '1' }],
    });
    expect(await (await request(query(1))).json()).toMatchObject({ code: 'revision_conflict' });
    expect(await (await request(query(3, 'f'.repeat(32)))).json()).toMatchObject({ code: 'workspace_changed' });
    expect((await request(path)).status).toBe(400);
  });

  it('keeps even verified campaign details web-only', async () => {
    const source = { type: 'marketing', id: crypto.randomUUID(), parentId: 'property-1' };
    const verify = vi.fn(async () => Response.json({ source }));
    const routes = nativeTodoSourceDetail(verify);
    const response = await routes.request('/tasks/todo-1/sources/0/detail');
    expect(verify).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ message: 'Details are unavailable for this linked item' });
  });

  it('returns an exact CRM work detail only while its persisted link remains authorised', async () => {
    const { env, request } = await fixture();
    let authorised = true;
    let revokeOnRead = false;
    const fetch = vi.fn(async (input: Request) => {
      expect(input.headers.get('x-crm-agency-id')).toBe('org-a');
      expect(input.headers.get('x-crm-user-id')).toBe('alice');
      const operation = new URL(input.url).pathname.split('/').at(-1);
      if (operation === 'agency.access.get') return Response.json({ result: { releaseScope: 'full', peopleEnabled: true } });
      if (operation === 'property.work.authorize') return Response.json({ result: {
        propertyId: 'property-1', authorised: authorised ? [{ kind: 'task', id: 'crm-task-1' }] : [],
      } });
      expect(operation).toBe('record.get');
      expect(await input.json()).toEqual({ input: { kind: 'task', id: 'crm-task-1' } });
      if (revokeOnRead) authorised = false;
      return Response.json({ result: { id: 'crm-task-1', kind: 'task', revision: 4,
        updatedAt: '2026-11-24T09:00:00Z', data: { title: 'Arrange viewing', internalOwnerKey: 'private' },
      } });
    });
    env.CRM = { fetch } as unknown as Fetcher;
    const source = { type: 'crm_task', id: 'crm-task-1', parentId: 'property-1' };
    const created = await request('/tasks', 'POST', { title: 'Review CRM task', sources: [source] }, crypto.randomUUID());
    expect(created.status).toBe(201);
    const { task } = await created.json() as { task: { id: string } };
    const detail = `/tasks/${task.id}/sources/0/detail`;
    const exact = `${detail}?${new URLSearchParams({ revision: '1', ...source })}`;
    const response = await request(exact);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ type: 'work', record: {
      id: source.id, kind: 'task', revision: 4, propertyId: source.parentId,
      updatedAt: '2026-11-24T09:00:00Z', data: { title: 'Arrange viewing' },
    } });
    fetch.mockClear();
    const wrong = `${detail}?${new URLSearchParams({ revision: '1', ...source, parentId: 'property-2' })}`;
    expect((await request(wrong)).ok).toBe(false);
    expect(fetch).not.toHaveBeenCalled();

    revokeOnRead = true;
    const revoked = await request(exact);
    expect(revoked.status).toBe(403);
    expect(await revoked.text()).not.toContain('Arrange viewing');
  });

  it('shares To-Do records with web and preserves idempotency and revision conflicts', async () => {
    const { env, request } = await fixture();
    expect((await request('/tasks', 'POST', { title: 'Follow up' })).status).toBe(400);
    const requestId = crypto.randomUUID();
    const created = await request('/tasks', 'POST', { title: 'Follow up' }, requestId);
    expect(created.status).toBe(201);
    expect(created.headers.get('X-Office-Organisation')).toBe('org-a');
    const { task } = await created.json() as { task: { id: string } };
    const repeated = await request('/tasks', 'POST', { title: 'Follow up' }, requestId);
    expect(await repeated.json()).toMatchObject({ task: { id: task.id } });
    const fromWeb = await app.fetch(accountRequest('/api/todo/tasks'), env);
    expect(await fromWeb.json()).toMatchObject({ tasks: [{ id: task.id, title: 'Follow up' }], total: 1 });
    const changed = await request(`/tasks/${task.id}`, 'PATCH', { expectedRevision: 1, title: 'Arrange viewing' }, crypto.randomUUID());
    expect(await changed.json()).toMatchObject({ task: { id: task.id, revision: 2, title: 'Arrange viewing' } });
    const stale = await request(`/tasks/${task.id}`, 'PATCH', { expectedRevision: 1, title: 'Stale update' }, crypto.randomUUID());
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'revision_conflict', requestId: expect.any(String), retryable: false,
      current: { id: task.id, revision: 2, title: 'Arrange viewing' } });
  });

  it('requires organisation context and keeps conversation-only operations private', async () => {
    const { request } = await fixture();
    expect((await request('/tasks', 'GET', undefined, undefined, 'org-b')).status).toBe(409);
    expect((await request('/proactive', 'POST', { operation: 'create', title: 'No live chat' })).status).toBe(404);
  });

  it('shares archive and restore state with web and replays an acknowledged deletion exactly once', async () => {
    const { env, request } = await fixture();
    const created = await request('/tasks', 'POST', { title: 'Arrange viewing' }, crypto.randomUUID());
    expect(created.status).toBe(201);
    const { task } = await created.json() as { task: { id: string } };
    const path = `/tasks/${task.id}`;
    const activeDelete = await request(path, 'DELETE', { expectedRevision: 1 }, crypto.randomUUID());
    expect(await activeDelete.json()).toMatchObject({ code: 'not_archived' });

    const archive = await request(path, 'PATCH', { expectedRevision: 1, archived: true }, crypto.randomUUID());
    expect(await archive.json()).toMatchObject({ task: { id: task.id, archived: true, revision: 2 } });
    const webArchive = await app.fetch(accountRequest('/api/todo/tasks?archived=true'), env);
    expect(await webArchive.json()).toMatchObject({ tasks: [{ id: task.id, archived: true }] });

    const restore = await request(path, 'PATCH', { expectedRevision: 2, archived: false }, crypto.randomUUID());
    expect(await restore.json()).toMatchObject({ task: { id: task.id, archived: false, revision: 3 } });
    const webActive = await app.fetch(accountRequest('/api/todo/tasks'), env);
    expect(await webActive.json()).toMatchObject({ tasks: [{ id: task.id, archived: false }] });

    const rearchived = await request(path, 'PATCH', { expectedRevision: 3, archived: true }, crypto.randomUUID());
    expect(rearchived.status).toBe(200);
    const staleDelete = await request(path, 'DELETE', { expectedRevision: 2 }, crypto.randomUUID());
    expect(await staleDelete.json()).toMatchObject({ code: 'revision_conflict', current: { revision: 4 } });
    const key = crypto.randomUUID();
    const deleted = await request(path, 'DELETE', { expectedRevision: 4 }, key);
    expect(deleted.status).toBe(200);
    const receipt: unknown = await deleted.json();
    expect(receipt).toMatchObject({ boardRevision: 5 });
    expect(await (await request(path, 'DELETE', { expectedRevision: 4 }, key)).json()).toEqual(receipt);
    expect((await request(path)).status).toBe(404);
  });

  it('moves tasks before an anchor or to the end through the shared revisioned board', async () => {
    const { env, request } = await fixture();
    const create = async (title: string, status: string) => {
      const response = await request('/tasks', 'POST', { title, status }, crypto.randomUUID());
      expect(response.status).toBe(201);
      return (await response.json() as { task: { id: string } }).task.id;
    };
    const mover = await create('Move me', 'todo');
    const anchor = await create('Review first', 'waiting');
    const path = `/tasks/${mover}/move`;
    const key = crypto.randomUUID();
    const payload = { expectedRevision: 1, expectedBoardRevision: 2, status: 'waiting', beforeId: anchor };
    expect((await request(path, 'POST', payload)).status).toBe(400);
    const moved = await request(path, 'POST', payload, key);
    expect(await moved.json()).toMatchObject({ task: { id: mover, revision: 2, status: 'waiting' }, boardRevision: 3 });
    const readWebColumn = () => app.fetch(accountRequest('/api/todo/tasks?status=waiting'), env);
    expect(await (await readWebColumn()).json()).toMatchObject({ tasks: [{ id: mover }, { id: anchor }] });
    expect(await (await request(path, 'POST', payload, key)).json()).toMatchObject({ boardRevision: 3 });

    const stale = await request(path, 'POST', {
      ...payload, expectedRevision: 2, beforeId: null,
    }, crypto.randomUUID());
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'revision_conflict', current: { revision: 2 } });
    const last = await request(path, 'POST', {
      ...payload, expectedRevision: 2, expectedBoardRevision: 3, beforeId: null,
    }, crypto.randomUUID());
    expect(await last.json()).toMatchObject({ task: { id: mover, revision: 3 }, boardRevision: 4 });
    expect(await (await readWebColumn()).json()).toMatchObject({ tasks: [{ id: anchor }, { id: mover }] });
  });

  it('revalidates an exact linked file against its task revision and current private owner', async () => {
    const { env, request, workspace } = await fixture();
    const bytes = new TextEncoder().encode('%PDF');
    env.FILES.get = vi.fn(async () => ({ body: new Response(bytes).body }) as R2ObjectBody);
    const file = await workspace.putArtifact('report.pdf', bytes, 'application/pdf');
    const source = { type: 'file', id: file.id };
    const created = await request('/tasks', 'POST', { title: 'Read report', sources: [source] }, crypto.randomUUID());
    expect(created.status).toBe(201);
    const { task } = await created.json() as { task: { id: string } };
    const taskPath = `/tasks/${task.id}`;
    const link = (revision: number, id = file.id) =>
      `${taskPath}/sources/0?${new URLSearchParams({ revision: String(revision), type: 'file', id })}`;

    expect(await (await request(link(1))).json()).toEqual({ source });
    expect((await request(link(1, crypto.randomUUID()))).status).toBe(409);
    expect((await request(link(1), 'GET', undefined, undefined, 'org-b')).status).toBe(409);
    const edit = await request(taskPath, 'PATCH', { expectedRevision: 1, title: 'Recheck report' }, crypto.randomUUID());
    expect(edit.status).toBe(200);
    expect((await request(link(1))).status).toBe(409);
    expect(await (await request(link(2))).json()).toEqual({ source });
    await expect(workspace.deleteArtifact(file.id, file.version)).resolves.toBe(true);
    const removed = await request(link(2));
    expect(removed.status).toBe(403);
    expect(await removed.json()).toMatchObject({ code: 'source_unavailable' });
  });
});
