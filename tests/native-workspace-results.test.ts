import { expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { checkNativeConversationResult } from '../apps/gateway/src/native-workspace-results.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

async function presentedResult() {
  const { env, workspace, row } = await createWorkspaceFixture();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  env.WORKSPACES.getByName = id => {
    expect(id).toBe(row.id);
    return workspace as unknown as ReturnType<typeof env.WORKSPACES.getByName>;
  };
  const sessionId = 'native-result';
  const filename = 'reports/résumé (final).pdf';
  const bytes = new TextEncoder().encode('Exact result bytes');
  const contentType = 'application/pdf';
  const getObject = vi.fn(async () => ({ body: new Response(bytes).body }));
  env.FILES.get = getObject as unknown as typeof env.FILES.get;
  const requestOwner = (path: string, body: unknown) => workspace.runtimeRequest(new Request(
    `http://office.internal${path}`, { method: 'POST', body: JSON.stringify(body) },
  ), 'current');
  expect((await requestOwner('/sessions', { header: { id: sessionId, createdAt: 1000 } })).status).toBe(200);
  expect((await requestOwner('/run/start', { sessionId })).status).toBe(200);
  const artifact = await workspace.putArtifact(filename, bytes, contentType, 'generated', 'current');
  expect((await requestOwner('/result-refs/present', {
    sessionId, event: {
      seq: 0, time: 2000, type: 'deliverables/presented',
      data: { turn: 1, callId: 'native-result-test', files: [{ path: `/workspace/${filename}`, exact: true }] },
    }, artifacts: [{
      artifactId: artifact.id, filename, contentType, bytes: artifact.bytes,
      digest: artifact.digest, artifactVersion: artifact.version,
    }],
  })).status).toBe(200);
  const [result] = await workspace.propertyResults(sessionId);
  expect(result?.presentationVerified).toBe(true);
  expect((await requestOwner('/run/end', { sessionId })).status).toBe(200);
  const { accessToken } = await issueNativeSession(env, 'alice');
  const query = new URLSearchParams({ version: String(artifact.version), digest: artifact.digest, bytes: String(bytes.byteLength) });
  const read = (params = query, conversationId = sessionId, organisationId = 'org-a') => app.fetch(new Request(
    `${env.APP_ORIGIN}/api/mobile/v1/workspace/conversations/${conversationId}/results/${result!.referenceId}/content?${params}`,
    { headers: { Authorization: `Bearer ${accessToken}`, 'X-Office-Organisation': organisationId } },
  ), env);
  return { artifact, filename, contentType, bytes, getObject, read, query, workspace, sessionId, result: result!, env, row };
}

it('streams the exact owner result and preserves the nested identity with a download leaf name', async () => {
  const { artifact, filename, contentType, bytes, getObject, query, read, result } = await presentedResult();
  const changed = await read(new URLSearchParams({ ...Object.fromEntries(query), digest: 'f'.repeat(64) }));
  expect(changed.status).toBe(409);
  expect(await changed.json()).toMatchObject({ code: 'result_changed' });
  expect((await read(new URLSearchParams(`${query}&version=1`))).status).toBe(400);
  expect((await read(new URLSearchParams({ ...Object.fromEntries(query), bytes: '52428801' }))).status).toBe(413);
  expect((await read(query, 'wrong-conversation')).status).toBe(404);
  const wrongOrganisation = await read(query, 'native-result', 'wrong-organisation');
  expect(wrongOrganisation.status).toBe(409);
  expect(await wrongOrganisation.json()).toMatchObject({ code: 'organisation_changed' });
  expect(getObject).not.toHaveBeenCalled();

  const downloaded = await read();
  expect(downloaded.status).toBe(200);
  expect(Object.fromEntries(downloaded.headers)).toMatchObject({
    'cache-control': 'no-store', 'content-type': contentType, 'content-length': String(bytes.byteLength),
    'content-disposition': "attachment; filename*=UTF-8''r%C3%A9sum%C3%A9%20%28final%29.pdf",
    'x-office-organisation': 'org-a', 'x-office-file-revision': String(artifact.version), 'x-office-file-digest': artifact.digest,
    'x-office-result-reference': result.referenceId, 'x-office-result-version': String(artifact.version),
    'x-office-result-digest': artifact.digest, 'x-office-result-filename': encodeURIComponent(filename),
  });
  expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(bytes);
  expect(getObject).toHaveBeenCalledTimes(1);
});

it('authorises metadata-only reads against the ready artifact without opening its object', async () => {
  const { artifact, getObject, workspace, sessionId, result, env, row } = await presentedResult();
  const input = {
    conversationId: sessionId, referenceId: result.referenceId, version: artifact.version,
    digest: artifact.digest, bytes: artifact.bytes,
  };
  const receipt = await checkNativeConversationResult(env, row, input);
  expect(receipt.status).toBe(200);
  expect(receipt.body).toBeNull();
  expect(receipt.headers.get('content-length')).toBe(String(artifact.bytes));
  expect(receipt.headers.get('x-office-result-digest')).toBe(artifact.digest);
  expect(await workspace.deleteArtifact(artifact.id, artifact.version)).toBe(true);
  expect((await checkNativeConversationResult(env, row, input)).status).toBe(404);
  expect(getObject).not.toHaveBeenCalled();
});

it('fails closed when the conversation disappears during the owner read or the stream exceeds its receipt', async () => {
  const { bytes, getObject, read, workspace, sessionId } = await presentedResult();
  getObject.mockResolvedValueOnce({ body: new Response(new Uint8Array(bytes.byteLength + 1)).body });
  const oversized = await read();
  expect(oversized.status).toBe(200);
  await expect(oversized.arrayBuffer()).rejects.toThrow('exceeded its recorded size');

  const originalRead = workspace.propertyResult.bind(workspace);
  vi.spyOn(workspace, 'propertyResult').mockImplementationOnce(async (...args) => {
    const response = await originalRead(...args);
    expect(await workspace.deleteHistory(sessionId)).toBe('deleted');
    return response;
  });
  const retired = await read();
  expect(retired.status).toBe(404);
  expect(await retired.json()).toMatchObject({ code: 'conversation_result_unavailable' });
});
