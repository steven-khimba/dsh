import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

async function fixture() {
  const { env, workspace, row } = await createWorkspaceFixture();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  env.WORKSPACES.getByName = id => {
    expect(id).toBe(row.id);
    return workspace as unknown as ReturnType<typeof env.WORKSPACES.getByName>;
  };
  let propertyId = 'coach-house';
  let revision = 3;
  let crmReads = 0;
  env.CRM = { fetch: async (request: Request) => {
    expect(new URL(request.url).pathname).toBe('/crm/v1/operations/property.work.get');
    const body = await request.json() as { input: { propertyId: string } };
    expect(body.input.propertyId).toBe(propertyId);
    crmReads += 1;
    return Response.json({ result: { property: { id: propertyId, revision }, selectedInstruction: null } });
  } } as unknown as Fetcher;
  const credentials = await issueNativeSession(env, 'alice');
  const headers = {
    Authorization: `Bearer ${credentials.accessToken}`,
    'X-Office-Organisation': 'org-a',
    'Content-Type': 'application/json',
  };
  const post = (path: string, body: unknown) => app.fetch(new Request(
    `${env.APP_ORIGIN}/api/mobile/v1/workspace/${path}`,
    { method: 'POST', headers, body: JSON.stringify(body) },
  ), env);
  const owner = (path: string, body?: unknown) => workspace.runtimeRequest(new Request(
    `http://office.internal${path}`,
    body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) },
  ), 'current');
  let conversationId = '';
  let loseAcknowledgement = false;
  let beforeCommit: (() => void) | undefined;
  const bridge = vi.fn(async (incoming: Request) => {
    const { conversationId: id } = await incoming.json() as { conversationId: string };
    conversationId = id;
    const admissionId = incoming.headers.get('X-Office-Conversation-Admission');
    expect((await owner('/native-rename/authority', { admissionId, conversationId: id })).status).toBe(204);
    beforeCommit?.();
    const header = { id, createdAt: 1000, cwd: '/workspace' };
    const committed = await owner('/sessions', { header, nativeCreateAdmissionId: admissionId });
    if (!committed.ok) return committed;
    if (loseAcknowledgement) {
      loseAcknowledgement = false;
      throw new Error('Lost runtime acknowledgement');
    }
    const stored = await (await owner(`/sessions/${id}/summary`)).json() as {
      title: string; eventCount: number; revision: string;
    };
    return Response.json({ id, title: stored.title, createdAt: header.createdAt,
      eventCount: stored.eventCount, revision: stored.revision });
  });
  vi.spyOn(workspace, 'launch').mockResolvedValue(undefined);
  Object.defineProperty(workspace, 'containerFetch', { value: bridge });
  return {
    row, workspace, bridge, post,
    input: { requestId: crypto.randomUUID(), expectedWorkspaceId: row.id, propertyId, expectedPropertyRevision: revision },
    conversation: () => conversationId, crmReads: () => crmReads,
    setRevision(value: number) { revision = value; },
    setPropertyId(value: string) { propertyId = value; },
    loseResponse() { loseAcknowledgement = true; },
    beforeOwnerCommit(callback: () => void) { beforeCommit = callback; },
  };
}

describe('native property conversation owner', () => {
  it('recovers an exact bound conversation after a lost response but separately rejects stale new evidence', async () => {
    const state = await fixture();
    state.loseResponse();
    const lost = await state.post('property-conversations', state.input);
    expect(lost.status).toBe(503);
    expect(await lost.json()).toMatchObject({ code: 'create_unconfirmed' });
    expect(await state.workspace.propertySessionContext(state.conversation())).toMatchObject({
      propertyId: state.input.propertyId, propertyRevision: 3, bindingMode: 'launch', boundEventSeq: 0,
    });
    const readsAfterCreate = state.crmReads();

    const recovered = await state.post('property-conversations', state.input);
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({ id: state.conversation(), eventCount: 0, revision: '0' });
    expect(state.crmReads()).toBe(readsAfterCreate);
    expect(state.bridge).toHaveBeenCalledTimes(2);

    const current = await state.post('property-context-verifications', {
      expectedWorkspaceId: state.row.id, propertyId: state.input.propertyId, expectedPropertyRevision: 3,
    });
    expect(current.status).toBe(204);
    state.setRevision(4);
    const stale = await state.post('property-context-verifications', {
      expectedWorkspaceId: state.row.id, propertyId: state.input.propertyId, expectedPropertyRevision: 3,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'property_context_changed' });
  });

  it('fails closed when CRM changes before the atomic binding commit', async () => {
    const state = await fixture();
    state.beforeOwnerCommit(() => state.setRevision(4));
    const response = await state.post('property-conversations', state.input);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'property_context_changed' });
    expect(await state.workspace.nativeConversationHistory(state.conversation())).toBeNull();
  });

  it('does not reuse a request identity for another property context', async () => {
    const state = await fixture();
    expect((await state.post('property-conversations', state.input)).status).toBe(200);
    state.setPropertyId('other-house');
    const conflict = await state.post('property-conversations', {
      ...state.input, propertyId: 'other-house', expectedPropertyRevision: 3,
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: 'request_conflict' });
  });
});
