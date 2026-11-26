import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

async function fixture() {
  const { env, workspace, row, db, values } = await createWorkspaceFixture();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  env.WORKSPACES.getByName = id => {
    expect(id).toBe(row.id);
    return workspace as unknown as ReturnType<typeof env.WORKSPACES.getByName>;
  };
  const credentials = await issueNativeSession(env, 'alice');
  const request = (path: string, method = 'GET', body?: unknown) => app.fetch(new Request(
    `${env.APP_ORIGIN}/api/mobile/v1/todo${path}`, {
      method, headers: { Authorization: `Bearer ${credentials.accessToken}`, 'X-Office-Organisation': 'org-a',
        'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  ), env);
  const create = await request('/tasks', 'POST', { title: 'Arrange viewing', notes: 'Call the vendor.' });
  expect(create.status).toBe(201);
  const { task } = await create.json() as { task: { id: string; revision: number } };
  const path = `/tasks/${task.id}`;
  const start = { requestId: crypto.randomUUID(), expectedWorkspaceId: row.id, expectedRevision: task.revision };
  const owner = (path: string, body?: unknown) => workspace.runtimeRequest(new Request(`http://office.internal${path}`,
    body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) }), 'current');
  let competingEdit = false;
  let loseAcknowledgement = false;
  let sessionId = '';
  let beforeRuntimeWrite: (() => void) | undefined;
  const bridge = vi.fn(async (incoming: Request) => {
    expect(new URL(incoming.url).pathname).toBe('/__bridge/native-session-create');
    const { conversationId } = await incoming.json() as { conversationId: string };
    sessionId = conversationId;
    const admissionId = incoming.headers.get('X-Office-Conversation-Admission');
    expect((await owner('/native-rename/authority', { admissionId, conversationId })).status).toBe(204);
    if (competingEdit) {
      expect((await request(path, 'PATCH', { expectedRevision: task.revision, title: 'Changed by user' })).status).toBe(200);
    }
    beforeRuntimeWrite?.();
    const header = { id: conversationId, createdAt: 1000, cwd: '/workspace' };
    await owner('/sessions', { header, nativeCreateAdmissionId: admissionId });
    if (loseAcknowledgement) throw new Error('Lost runtime acknowledgement');
    const stored = await (await owner(`/sessions/${conversationId}/summary`)).json() as {
      title: string; eventCount: number; revision: string;
    };
    return Response.json({ id: conversationId, title: stored.title, createdAt: header.createdAt,
      eventCount: stored.eventCount, revision: stored.revision });
  });
  vi.spyOn(workspace, 'launch').mockResolvedValue(undefined);
  Object.defineProperty(workspace, 'containerFetch', { value: bridge });
  return { env, request, path, start, bridge, workspace, db, values, session: () => sessionId,
    beforeRuntimeWrite(callback: () => void) { beforeRuntimeWrite = callback; },
    editBeforeCommit() { competingEdit = true; }, loseBridgeAcknowledgement() { loseAcknowledgement = true; } };
}

describe('native launch from To-Do', () => {
  it('atomically links a real Work session and recovers the same draft after a lost runtime acknowledgement', async () => {
    const { request, path, start, bridge, loseBridgeAcknowledgement, values } = await fixture();
    const query = new URLSearchParams({
      expectedWorkspaceId: start.expectedWorkspaceId, expectedRevision: String(start.expectedRevision),
    });
    expect(await (await request(`${path}/conversation-context?${query}`)).json()).toEqual({ properties: [], revision: 1 });
    const launch = () => request(`${path}/conversation-launches`, 'POST', start);
    values.delete('todoReceiptMaintenanceNeeded');
    loseBridgeAcknowledgement();
    const result = await launch();
    expect(result.status).toBe(200);
    const receipt = await result.json() as { conversation: { id: string }; taskRevision: number; draft: { text: string; baseRevision: string } | null };
    expect(receipt).toMatchObject({
      conversation: { id: expect.stringMatching(/^ios-/u), eventCount: 0 },
      taskRevision: 2, draft: { text: expect.stringContaining('Call the vendor.'), baseRevision: '0' },
    });
    expect(await (await launch()).json()).toEqual(receipt);
    expect(bridge).toHaveBeenCalledOnce();
    expect(values.get('todoReceiptMaintenanceNeeded')).toBe(true);
    expect(await (await request(path)).json()).toMatchObject({ task: { conversations: [receipt.conversation.id], revision: 2 } });
    expect((await request(path, 'PATCH', { expectedRevision: 2, title: 'A new instruction' })).status).toBe(200);
    expect(await (await launch()).json()).toMatchObject({ conversation: { id: receipt.conversation.id }, draft: null, taskRevision: 3 });
  });

  it('rejects a competing task edit during runtime creation without leaving a private conversation behind', async () => {
    const { request, path, start, editBeforeCommit, workspace, session } = await fixture();
    const wrongWorkspace = await request(`${path}/conversation-launches`, 'POST', { ...start, expectedWorkspaceId: 'f'.repeat(32) });
    expect(await wrongWorkspace.json()).toMatchObject({ code: 'workspace_changed' });
    editBeforeCommit();
    const conflict = await request(`${path}/conversation-launches`, 'POST', start);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: 'revision_conflict' });
    expect(await workspace.nativeConversationHistory(session())).toBeNull();
    expect(await (await request(path)).json()).toMatchObject({ task: { title: 'Changed by user', conversations: [] } });
  });

  it('requires property selection and revalidates both the selected property and its To-Do source during cold startup', async () => {
    const { env, request, path, start, bridge, beforeRuntimeWrite, workspace, session } = await fixture();
    const propertyId = 'coach-house';
    let revision = 3;
    let crmTaskAllowed = true;
    env.CRM = { fetch: async (call: Request) => {
      const operation = new URL(call.url).pathname.split('/').at(-1);
      if (operation === 'agency.access.get') return Response.json({ result: { releaseScope: 'full', peopleEnabled: true } });
      if (operation === 'property.work.get') return Response.json({ result: { property: { id: propertyId, revision }, selectedInstruction: null } });
      if (operation === 'property.work.authorize') return Response.json({ result: {
        propertyId, authorised: crmTaskAllowed ? [{ kind: 'task', id: 'booking-1' }] : [],
      } });
      expect(operation).toBe('property.marketing.get');
      return Response.json({ result: { id: propertyId, address: 'Coach House Yard', revision, organisation_id: 'org-a',
        category: 'residential', marketing_type: 'sale', is_auction: 0, price: null, price_qualifier: null, bedrooms: null,
        bathrooms: null, status: 'draft', facts_json: '{}', fact_suggestions_json: '[]', fact_suggestions_job_id: null,
        facts_status: 'unconfirmed', created_at: 1000, updated_at: 1000 } });
    } } as unknown as Fetcher;
    expect((await request(path, 'PATCH', { expectedRevision: 1, sources: [{ type: 'crm_task', id: 'booking-1', parentId: propertyId }] })).status).toBe(200);
    const query = `expectedWorkspaceId=${start.expectedWorkspaceId}&expectedRevision=2`;
    expect(await (await request(`${path}/conversation-context?${query}`)).json()).toMatchObject({
      properties: [{ id: propertyId, title: 'Coach House Yard' }],
    });
    const launch = (choice?: string) => request(`${path}/conversation-launches`, 'POST', { ...start, expectedRevision: 2, propertyId: choice });
    expect(await (await launch()).json()).toMatchObject({ code: 'property_choice_required' });
    expect(bridge).not.toHaveBeenCalled();
    beforeRuntimeWrite(() => { crmTaskAllowed = false; });
    expect(await (await launch(propertyId)).json()).toMatchObject({ code: 'property_context_changed' });
    expect(await workspace.nativeConversationHistory(session())).toBeNull();
    crmTaskAllowed = true;
    beforeRuntimeWrite(() => { revision += 1; });
    const rejected = await launch(propertyId);
    expect(await rejected.json()).toMatchObject({ code: 'property_context_changed' });
    expect(await workspace.nativeConversationHistory(session())).toBeNull();
    beforeRuntimeWrite(() => undefined);
    const bound = await launch(propertyId);
    expect(await bound.json()).toMatchObject({ taskRevision: 3, draft: { text: expect.stringContaining('coach-house') } });
    expect(await workspace.propertySessionContext(session())).toMatchObject({ propertyId, propertyRevision: 4 });
  });

  it('does not return a prepared context to a device revoked during the final linked-task read', async () => {
    const { request, path, start, workspace, db, session } = await fixture();
    const read = workspace.todoRequest.bind(workspace);
    vi.spyOn(workspace, 'todoRequest').mockImplementation(async (input, ...args) => {
      const response = await read(input, ...args);
      if (session() && new URL(input.url).pathname === `/todo${path}` && input.method === 'GET') {
        db.raw.exec("DELETE FROM sessions WHERE token_kind='ios'");
      }
      return response;
    });
    const revoked = await request(`${path}/conversation-launches`, 'POST', start);
    expect(revoked.status).toBe(401);
    expect(await revoked.text()).not.toContain('Call the vendor');
  });
});
