import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { app as gateway } from '../apps/gateway/src/index.js';
import { nativeFiles } from '../apps/gateway/src/native-files.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { sha256Hex } from '../apps/gateway/src/security.js';
import type { AppBindings } from '../apps/gateway/src/types.js';
import { environment } from './helpers.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

function testApp() {
  const app = new Hono<AppBindings>();
  app.use('*', async (c, next) => {
    c.set('principal', {
      userId: 'alice', email: 'alice@example.com', name: 'Alice',
      organisationId: 'org-a', sessionHash: 'native-session',
    });
    await next();
  });
  app.route('/api/mobile/v1/files', nativeFiles);
  return app;
}

describe('native private workspace files', () => {
  it('lists bounded current files with a principal-bound stable cursor', async () => {
    const { env, db, stub } = await environment();
    const firstFile = {
      id: '11111111-1111-4111-8111-111111111111', filename: 'report.pdf',
      contentType: 'application/pdf', bytes: 123, digest: 'a'.repeat(64),
      kind: 'generated', version: 9, createdAt: 1800,
    } as const;
    const secondFile = {
      id: '22222222-2222-4222-8222-222222222222', filename: 'source.docx',
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: 456, digest: 'b'.repeat(64), kind: 'source', version: 4, createdAt: 1700,
    } as const;
    (stub as any).nativeFilePage = vi.fn(async (snapshot?: number, _before?: number) => snapshot === undefined
      ? { revision: '9', items: [firstFile], nextBeforeVersion: 5 }
      : { revision: '9', items: [secondFile], nextBeforeVersion: null });

    const first = await testApp().fetch(new Request('https://office.example.com/api/mobile/v1/files?limit=1'), env);
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('private, no-store');
    const firstBody = await first.json() as { items: unknown[]; nextCursor: string; revision: string };
    expect(firstBody).toMatchObject({ revision: '9', items: [firstFile] });
    expect(firstBody.nextCursor).toEqual(expect.any(String));

    const second = await testApp().fetch(new Request(
      `https://office.example.com/api/mobile/v1/files?limit=1&cursor=${encodeURIComponent(firstBody.nextCursor)}`,
    ), env);
    const secondBody = await second.json();
    expect(secondBody).toEqual({ revision: '9', items: [secondFile], nextCursor: null });
    expect((stub as any).nativeFilePage.mock.calls).toEqual([
      [undefined, undefined, 1],
      [9, 5, 1],
    ]);
    const workspaceId = String(db.raw.prepare(
      "SELECT id FROM workspaces WHERE user_id='alice' AND organisation_id='org-a'",
    ).get()?.id);
    expect(env.WORKSPACES.getByName).toHaveBeenCalledWith(workspaceId);
    expect(JSON.stringify([firstBody, secondBody])).not.toContain('storage_key');

    const tokenParts = firstBody.nextCursor.split('.');
    tokenParts[2] = `${tokenParts[2]!.startsWith('a') ? 'b' : 'a'}${tokenParts[2]!.slice(1)}`;
    const tampered = tokenParts.join('.');
    const rejected = await testApp().fetch(new Request(
      `https://office.example.com/api/mobile/v1/files?cursor=${encodeURIComponent(tampered)}`,
    ), env);
    expect(rejected.status).toBe(400);
  });

  it('streams one exact owner revision without forwarding private owner metadata', async () => {
    const { env, stub } = await environment();
    const bytes = new TextEncoder().encode('private content');
    const exactDigest = await sha256Hex(bytes);
    const id = '11111111-1111-4111-8111-111111111111';
    (stub as any).documentArtifact = vi.fn(async () => new Response(bytes, { headers: {
      'content-type': 'text/plain', 'content-length': String(bytes.length),
      'x-office-private-file-id': id,
      'x-office-private-file-filename': encodeURIComponent('notes.txt'),
      'x-office-private-file-digest': exactDigest,
      'x-office-private-file-version': '7',
      'x-internal-storage-key': 'must-not-leak',
    } }));
    const response = await testApp().fetch(new Request(
      `https://office.example.com/api/mobile/v1/files/${id}/content?version=7&digest=${exactDigest}&bytes=${bytes.length}`,
    ), env);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('private content');
    expect(response.headers.get('content-disposition')).toContain('notes.txt');
    expect(response.headers.get('x-office-file-revision')).toBe('7');
    expect(response.headers.get('x-office-file-digest')).toBe(exactDigest);
    expect(response.headers.get('x-internal-storage-key')).toBeNull();
    expect(response.headers.get('content-security-policy')).toContain('sandbox');
    expect((stub as any).documentArtifact).toHaveBeenCalledExactlyOnceWith(id, 7, exactDigest, bytes.length);
  });

  it('rejects invalid or oversized exact file requests before owner content access', async () => {
    const { env, stub } = await environment();
    (stub as any).documentArtifact = vi.fn();
    const id = '11111111-1111-4111-8111-111111111111';
    const malformed = await testApp().fetch(new Request(
      `https://office.example.com/api/mobile/v1/files/${id}/content?version=1&digest=bad&bytes=1`,
    ), env);
    expect(malformed.status).toBe(400);
    const oversized = await testApp().fetch(new Request(
      `https://office.example.com/api/mobile/v1/files/${id}/content?version=1&digest=${'a'.repeat(64)}&bytes=52428801`,
    ), env);
    expect(oversized.status).toBe(413);
    expect((stub as any).documentArtifact).not.toHaveBeenCalled();
  });

  it('resolves linked file metadata by exact identity and omits internal artifacts', async () => {
    const { env, workspace, row } = await createWorkspaceFixture();
    env.WORKSPACES.getByName = id => {
      if (id !== row.id) throw new Error('Unexpected workspace');
      return workspace as unknown as ReturnType<typeof env.WORKSPACES.getByName>;
    };
    const bytes = new TextEncoder().encode('%PDF linked');
    const previous = await workspace.putArtifact('report.pdf', bytes, 'application/pdf');
    const current = await workspace.putArtifact('report.pdf', new TextEncoder().encode('%PDF current'), 'application/pdf');
    const hidden = await workspace.putArtifact(
      '__attachments__/hidden.txt', new TextEncoder().encode('hidden'), 'text/plain', 'attachment',
    );
    const get = (id: string, query = '') => testApp().fetch(
      new Request(`https://office.example.com/api/mobile/v1/files/${id}${query}`), env,
    );

    const linked = await get(previous.id);
    expect(linked.status).toBe(200);
    expect(linked.headers.get('cache-control')).toBe('private, no-store');
    expect(await linked.json()).toEqual({ file: {
      id: previous.id, version: previous.version, filename: 'report.pdf', bytes: bytes.length,
      contentType: 'application/pdf', digest: await sha256Hex(bytes), kind: 'generated', createdAt: expect.any(Number),
    } });
    expect((await get(hidden.id)).status).toBe(404);
    expect((await get(previous.id, '?version=9')).status).toBe(400);
    await expect(workspace.deleteArtifact(current.id, current.version)).resolves.toBe(true);
    expect((await get(previous.id)).status).toBe(404);
  });

  it('paginates a stable current-file snapshot at the real workspace owner', async () => {
    const { workspace } = await createWorkspaceFixture();
    await workspace.putArtifact('same.txt', new TextEncoder().encode('old'), 'text/plain', 'source');
    const current = await workspace.putArtifact('same.txt', new TextEncoder().encode('new'), 'text/plain', 'source');
    const report = await workspace.putArtifact('report.pdf', new TextEncoder().encode('%PDF'), 'application/pdf', 'generated');
    await workspace.putArtifact(
      '__attachments__/hidden.txt', new TextEncoder().encode('hidden'), 'text/plain', 'attachment',
    );
    await workspace.putArtifact(
      '__visualizations__/hidden.png', new TextEncoder().encode('hidden'), 'image/png', 'visualization',
    );

    const first = await workspace.nativeFilePage(undefined, undefined, 1);
    expect(first).toMatchObject({
      items: [{ id: report.id, filename: 'report.pdf', version: report.version }],
      nextBeforeVersion: report.version,
    });
    const snapshot = Number(first.revision);
    await workspace.putArtifact('later.txt', new TextEncoder().encode('later'), 'text/plain', 'generated');
    const second = await workspace.nativeFilePage(snapshot, first.nextBeforeVersion ?? undefined, 10);
    expect(second).toMatchObject({
      revision: first.revision,
      items: [{ id: current.id, filename: 'same.txt', version: current.version }],
      nextBeforeVersion: null,
    });
    expect(JSON.stringify([first, second])).not.toContain('__attachments__');
    expect(JSON.stringify([first, second])).not.toContain('__visualizations__');
    expect(JSON.stringify([first, second])).not.toContain('old');
  });

  it('reuses exact source authorisation for native preview status, pages and original bytes', async () => {
    const { env, stub } = await environment();
    env.NATIVE_IOS_ORGANISATIONS = 'org-a';
    const pair = await issueNativeSession(env, 'alice');
    const headers = {
      Authorization: `Bearer ${pair.accessToken}`, 'X-Office-Organisation': 'org-a', 'Content-Type': 'application/json',
    };
    const bytes = new TextEncoder().encode('%PDF-1.4\nnative preview');
    const exactDigest = await sha256Hex(bytes);
    const id = '11111111-1111-4111-8111-111111111111';
    (stub as any).documentArtifact = vi.fn(async () => new Response(bytes, { headers: {
      'content-type': 'application/pdf', 'content-length': String(bytes.length),
      'x-office-private-file-id': id,
      'x-office-private-file-filename': encodeURIComponent('report.pdf'),
      'x-office-private-file-digest': exactDigest,
      'x-office-private-file-version': '7',
    } }));
    (stub as any).documentPreviewRequest = vi.fn(async (request: Request) => {
      const url = new URL(request.url);
      if (request.method === 'POST') return Response.json({ status: 'preparing' }, { status: 202 });
      if (url.pathname.endsWith('/pages/1')) {
        return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } });
      }
      return Response.json({
        status: 'ready', pageCount: 1,
        pages: [{ page: 1, width: 1200, height: 1600, text: 'Native report' }],
      });
    });
    const created = await gateway.fetch(new Request('https://office.example.com/api/mobile/v1/files/previews', {
      method: 'POST', headers,
      body: JSON.stringify({ source: { owner: 'workspace-file', artifactId: id, artifactVersion: 7 } }),
    }), env);
    expect(created.status).toBe(202);
    const preparing = await created.json() as { previewId: string; downloadUrl: string };
    expect(preparing.downloadUrl).toContain('/api/mobile/v1/files/previews/');

    const status = await gateway.fetch(new Request(
      `https://office.example.com/api/mobile/v1/files/previews/${encodeURIComponent(preparing.previewId)}`,
      { headers },
    ), env);
    const ready = await status.json() as { pages: Array<{ url: string; text: string }> };
    expect(ready.pages[0]).toMatchObject({ text: 'Native report' });
    expect(ready.pages[0]!.url).toContain('/api/mobile/v1/files/previews/');

    const page = await gateway.fetch(new Request(`https://office.example.com${ready.pages[0]!.url}`, { headers }), env);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toBe('image/png');
    expect(page.headers.get('content-security-policy')).toContain('sandbox');

    const original = await gateway.fetch(new Request(`https://office.example.com${preparing.downloadUrl}`, { headers }), env);
    expect(original.status).toBe(200);
    expect(new Uint8Array(await original.arrayBuffer())).toEqual(bytes);
    expect((stub as any).documentArtifact).toHaveBeenCalledTimes(4);
  });
});
