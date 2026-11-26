import { expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { hash } from '../apps/gateway/src/security.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

it('revalidates the presented conversation result before rendering or returning a preview page', async () => {
  const { env, workspace, row } = await createWorkspaceFixture();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  env.WORKSPACES.getByName = id => {
    expect(id).toBe(row.id);
    return workspace as unknown as ReturnType<typeof env.WORKSPACES.getByName>;
  };
  const stored = new Map<string, Uint8Array>();
  env.FILES.put = vi.fn(async (key: string, bytes: Uint8Array) => {
    stored.set(key, bytes.slice());
  }) as unknown as typeof env.FILES.put;
  env.FILES.get = vi.fn(async (key: string) => {
    const bytes = stored.get(key);
    return bytes ? { body: new Response(bytes).body } : null;
  }) as unknown as typeof env.FILES.get;
  const sessionId = 'result-preview';
  const filename = 'documents/valuation.docx';
  const contentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const bytes = new TextEncoder().encode('Exact Office result');
  const requestOwner = (path: string, body: unknown) => workspace.runtimeRequest(new Request(
    `http://office.internal${path}`, { method: 'POST', body: JSON.stringify(body) },
  ), 'current');
  expect((await requestOwner('/sessions', { header: { id: sessionId, createdAt: 1000 } })).status).toBe(200);
  expect((await requestOwner('/run/start', { sessionId })).status).toBe(200);
  const artifact = await workspace.putArtifact(filename, bytes, contentType, 'generated', 'current');
  expect((await requestOwner('/result-refs/present', {
    sessionId, event: {
      seq: 0, time: 2000, type: 'deliverables/presented',
      data: { turn: 1, callId: 'present-valuation', files: [{ path: `/workspace/${filename}`, exact: true }] },
    }, artifacts: [{
      artifactId: artifact.id, filename, contentType, bytes: artifact.bytes,
      digest: artifact.digest, artifactVersion: artifact.version,
    }],
  })).status).toBe(200);
  const [result] = await workspace.propertyResults(sessionId);
  expect(result?.presentationVerified).toBe(true);
  expect((await requestOwner('/run/end', { sessionId })).status).toBe(200);
  const render = vi.spyOn(workspace, 'documentPreviewRequest').mockImplementation(async request => {
    if (request.method === 'POST') {
      expect(await request.json()).toMatchObject({ filename, contentType, digest: artifact.digest });
      return Response.json({ status: 'ready', pageCount: 1, pages: [{ page: 1, width: 1, height: 1 }] });
    }
    if (!new URL(request.url).pathname.endsWith('/pages/1')) {
      return Response.json({ status: 'ready', pageCount: 1, pages: [{ page: 1, width: 1, height: 1 }] });
    }
    return new Response(new Uint8Array([137, 80, 78, 71]));
  });
  const pair = await issueNativeSession(env, 'alice');
  const headers = { Authorization: `Bearer ${pair.accessToken}`, 'X-Office-Organisation': 'org-a', 'Content-Type': 'application/json' };
  const legacy = { owner: 'workspace-result', sessionId, referenceId: result!.referenceId };
  const source = { ...legacy, artifactVersion: artifact.version, digest: artifact.digest, bytes: artifact.bytes };
  const create = (input: object) => app.fetch(new Request(`${env.APP_ORIGIN}/api/mobile/v1/files/previews`, {
    method: 'POST', headers, body: JSON.stringify({ source: input }),
  }), env);
  expect((await create(legacy)).status).toBe(400);
  expect((await create({ ...source, digest: 'f'.repeat(64) })).status).toBe(409);
  expect(render).not.toHaveBeenCalled();

  const created = await create(source);
  expect(created.status).toBe(200);
  const manifest = await created.json() as { previewId: string; pages: { url: string }[]; downloadUrl: string };
  const get = (path: string) => app.fetch(new Request(`${env.APP_ORIGIN}${path}`, { headers }), env);
  const status = `/api/mobile/v1/files/previews/${encodeURIComponent(manifest.previewId)}`;
  expect((await get(status)).status).toBe(200);
  expect((await get(manifest.pages[0]!.url)).status).toBe(200);
  expect(env.FILES.get).toHaveBeenCalledTimes(1);
  expect(new Uint8Array(await (await get(manifest.downloadUrl)).arrayBuffer())).toEqual(bytes);
  expect(env.FILES.get).toHaveBeenCalledTimes(2);
  expect(render).toHaveBeenCalledTimes(3);

  const expiringDevice = await issueNativeSession(env, 'alice');
  const expiringAccess = await hash(expiringDevice.accessToken);
  const cancel = vi.fn();
  render.mockImplementationOnce(async () => {
    await env.DB.prepare("UPDATE sessions SET access_expires_at=0 WHERE token_kind='ios' AND access_hash=?")
      .bind(expiringAccess).run();
    return new Response(new ReadableStream({ cancel }));
  });
  const revoked = await app.fetch(new Request(`${env.APP_ORIGIN}${manifest.pages[0]!.url}`, {
    headers: { ...headers, Authorization: `Bearer ${expiringDevice.accessToken}` },
  }), env);
  expect(revoked.status).toBe(401);
  expect(cancel).toHaveBeenCalledOnce();

  expect(await workspace.deleteArtifact(artifact.id, artifact.version)).toBe(true);
  expect((await get(status)).status).toBe(404);
  expect((await get(manifest.pages[0]!.url)).status).toBe(404);
  expect((await get(manifest.downloadUrl)).status).toBe(404);
  expect(render).toHaveBeenCalledTimes(4);
});
