import { describe, expect, it, vi } from 'vitest';
import { handlePropertyResultRequest, propertyResultMetadata } from '../apps/gateway/src/property-result-publication.js';
import { base64url, now, seal, sha256Hex } from '../apps/gateway/src/security.js';
import { app } from '../apps/gateway/src/index.js';
import { accountRequest, environment } from './helpers.js';

function resultResponse(overrides: Record<string, string> = {}) {
  return new Response('report', { headers: {
    'content-type': 'application/pdf',
    'content-length': '6',
    'x-office-result-reference': '11111111-1111-4111-8111-111111111111',
    'x-office-result-filename': encodeURIComponent('valuation report.pdf'),
    'x-office-result-digest': 'a'.repeat(64),
    'x-office-result-version': '4',
    'x-office-result-attributed': '0',
    'x-office-result-presentation': 'unverified',
    ...overrides,
  } });
}

describe('property result publication', () => {
  it('keeps account-origin private-file routes out of the shared workspace proxy', async () => {
    const { env, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    (stub as any).propertyFiles = vi.fn(async () => []);
    const response = await app.fetch(accountRequest('/api/property-files'), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ files: [] });
    expect(stub.fetch).not.toHaveBeenCalled();
  });

  it('resolves an exact native card by immutable event coordinates', async () => {
    const { env, stub } = await environment();
    const bytes = new TextEncoder().encode('original presented bytes');
    const exactDigest = await sha256Hex(bytes);
    (stub as any).propertyResultAtEvent = vi.fn(async () => new Response(bytes, { headers: {
      'content-type': 'text/plain', 'content-length': String(bytes.length),
      'x-office-result-reference': '33333333-3333-4333-8333-333333333333',
      'x-office-result-filename': encodeURIComponent('result.txt'),
      'x-office-result-digest': exactDigest, 'x-office-result-version': '3',
      'x-office-result-attributed': '0', 'x-office-result-presentation': 'unverified',
    } }));
    const workspace = { id: 'a'.repeat(32), organisation_id: 'org-a', user_id: 'alice' };
    const response = await handlePropertyResultRequest(
      new Request('https://workspace.example/property-results/event/session%2Fone/7/0/preview'), env, workspace,
    );
    expect(response?.status).toBe(200);
    expect(await response?.text()).toBe('original presented bytes');
    expect(response?.headers.get('content-disposition')).toContain('inline');
    expect((stub as any).propertyResultAtEvent).toHaveBeenCalledWith('session/one', 7, 0);
    (stub as any).propertyResultAtEvent = vi.fn(async () => new Response(bytes, { headers: {
      'content-type': 'text/plain', 'content-length': String(bytes.length),
      'x-office-result-reference': '33333333-3333-4333-8333-333333333333',
      'x-office-result-filename': encodeURIComponent('result.txt'),
      'x-office-result-digest': '0'.repeat(64), 'x-office-result-version': '3',
      'x-office-result-attributed': '0', 'x-office-result-presentation': 'unverified',
    } }));
    await expect(handlePropertyResultRequest(
      new Request('https://workspace.example/property-results/event/session%2Fone/7/0/preview'), env, workspace,
    )).rejects.toMatchObject({ status: 409 });
  });

  it('decodes the exact server-authored private result coordinates', () => {
    expect(propertyResultMetadata(resultResponse())).toEqual({
      referenceId: '11111111-1111-4111-8111-111111111111',
      filename: 'valuation report.pdf',
      contentType: 'application/pdf',
      bytes: 6,
      digest: 'a'.repeat(64),
      artifactVersion: 4,
      propertyId: null,
      instructionId: null,
      attributed: false,
      presentationVerified: false,
    });
  });

  it('accepts exact bound attribution and rejects inconsistent attribution metadata', () => {
    expect(propertyResultMetadata(resultResponse({
      'x-office-result-attributed': '1',
      'x-office-result-presentation': 'exact',
      'x-office-result-property': 'property-1',
      'x-office-result-instruction': 'instruction-1',
    }))).toMatchObject({ attributed: true, presentationVerified: true, propertyId: 'property-1', instructionId: 'instruction-1' });
    expect(() => propertyResultMetadata(resultResponse({ 'x-office-result-attributed': '1' })))
      .toThrow(/verified private result attribution is invalid/iu);
    expect(() => propertyResultMetadata(resultResponse({ 'x-office-result-property': 'property-1' })))
      .toThrow(/unverified private result carries invalid attribution/iu);
  });

  it('rejects invalid, oversized and incomplete private metadata before reading bytes', () => {
    expect(() => propertyResultMetadata(resultResponse({ 'x-office-result-digest': 'not-a-digest' }))).toThrow(/metadata is invalid/u);
    expect(() => propertyResultMetadata(resultResponse({ 'content-length': String(20 * 1024 * 1024 + 1) }))).toThrow(/larger than the 20 MB/u);
    expect(() => propertyResultMetadata(new Response('x'))).toThrow(/metadata is incomplete/u);
  });

  it('copies explicitly reviewed exact bytes to the selected CRM instruction with a stable retry key', async () => {
    const { env, db, stub } = await environment();
    const approvedAt = '2026-11-10T10:00:00.000Z';
    db.raw.exec(`CREATE TABLE crm_agencies (
      agency_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, release_scope TEXT NOT NULL,
      release_approved_at TEXT, release_approved_by TEXT, full_release_policy_version TEXT,
      full_release_qualification_ref TEXT, full_release_provider_evidence_ref TEXT,
      full_release_model_evidence_ref TEXT, full_release_v2_approved_at TEXT, full_release_v2_approved_by TEXT
    );
    CREATE TABLE crm_people_release_approvals (
      agency_id TEXT PRIMARY KEY, approved_at TEXT NOT NULL, approved_by TEXT NOT NULL, qualification_ref TEXT NOT NULL
    );`);
    db.raw.prepare('INSERT INTO crm_agencies VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
      'org-a', 1, 'full', approvedAt, 'operator', 'provider_model_v2', 'qualification', 'providers', 'model', approvedAt, 'operator',
    );
    const bytes = new TextEncoder().encode('exact private result');
    const exactDigest = await sha256Hex(bytes);
    const crmDigest = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    (stub as any).propertyResult = vi.fn(async () => new Response(bytes, { headers: {
      'content-type': 'text/plain', 'content-length': String(bytes.length),
      'x-office-result-reference': '11111111-1111-4111-8111-111111111111',
      'x-office-result-filename': 'result.txt', 'x-office-result-digest': exactDigest,
      'x-office-result-version': '7', 'x-office-result-attributed': '0',
      'x-office-result-presentation': 'unverified',
    } }));
    const requests: Array<{ key: string; input: Record<string, unknown>; human: string | null }> = [];
    env.CRM = { fetch: vi.fn(async (request: Request) => {
      if (request.url.endsWith('/agency.access.get')) return Response.json({ result: { releaseScope: 'full', peopleEnabled: true } });
      if (request.url.endsWith('/property.work.get')) return Response.json({ result: {
        property: { id: 'property-1', revision: 1 }, selectedInstruction: { id: 'instruction-1', revision: 2 },
      } });
      const body = await request.json() as { idempotencyKey: string; input: Record<string, unknown> };
      requests.push({ key: body.idempotencyKey, input: body.input, human: request.headers.get('x-crm-human-confirmation') });
      return Response.json({ result: { document: {
        id: 'document-1', ownerKind: 'instruction', ownerId: 'instruction-1',
        digest: crmDigest, filename: 'result.txt',
      } } });
    }) } as unknown as Fetcher;
    const workspace = { id: 'a'.repeat(32), organisation_id: 'org-a', user_id: 'alice' };
    const resultTicket = await seal({
      workspaceId: workspace.id, kind: 'result', id: '11111111-1111-4111-8111-111111111111',
      artifactVersion: 7, digest: exactDigest, expiresAt: now() + 3600,
    }, 'property-preview-ticket', env.TOKEN_ENCRYPTION_KEYS);
    const makeRequest = (confirm = true, ticket: string = resultTicket) => new Request('https://workspace.example/property-results/session-1/11111111-1111-4111-8111-111111111111/share', {
      method: 'POST', headers: { origin: 'https://workspace.example', 'content-type': 'application/json' },
      body: JSON.stringify({
        propertyId: 'property-1', ownerKind: 'instruction', ownerId: 'instruction-1',
        classification: 'generated_report',
        ...(confirm ? { previewTicket: ticket, confirmedUnverifiedOrigin: true } : {}),
      }),
    });
    await expect(handlePropertyResultRequest(makeRequest(false), env, workspace)).rejects.toMatchObject({ name: 'ZodError' });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await handlePropertyResultRequest(makeRequest(), env, workspace);
      expect(response?.status).toBe(200);
      expect(await response?.json()).toMatchObject({
        document: { id: 'document-1' },
        source: { digest: exactDigest, provenance: 'unverified' },
      });
    }
    expect(requests).toHaveLength(2);
    expect(requests[0]!.key).toBe(requests[1]!.key);
    expect(requests[0]!.input).toMatchObject({
      ownerKind: 'instruction', ownerId: 'instruction-1', accessLevel: 'normal',
      verificationStatus: 'unverified', filename: 'result.txt', contentBase64: btoa('exact private result'),
    });

    (stub as any).propertyResult = vi.fn(async () => new Response(bytes, { headers: {
      'content-type': 'text/plain', 'content-length': String(bytes.length),
      'x-office-result-reference': '11111111-1111-4111-8111-111111111111',
      'x-office-result-filename': 'result.txt', 'x-office-result-digest': exactDigest,
      'x-office-result-version': '7', 'x-office-result-attributed': '1',
      'x-office-result-presentation': 'exact', 'x-office-result-property': 'property-1',
      'x-office-result-instruction': 'instruction-1',
    } }));
    const verifiedRequest = (ownerId = 'instruction-1') => new Request('https://workspace.example/property-results/session-1/11111111-1111-4111-8111-111111111111/share', {
      method: 'POST', headers: { origin: 'https://workspace.example', 'content-type': 'application/json' },
      body: JSON.stringify({
        propertyId: 'property-1', ownerKind: 'instruction', ownerId,
        classification: 'generated_report', previewTicket: resultTicket,
      }),
    });
    const verified = await handlePropertyResultRequest(verifiedRequest(), env, workspace);
    expect(await verified?.json()).toMatchObject({ source: {
      digest: exactDigest, propertyId: 'property-1', instructionId: 'instruction-1', provenance: 'verified-presentation',
    } });
    expect(requests).toHaveLength(3);
    expect(requests[2]!.input).toMatchObject({
      verificationStatus: 'reviewed',
      source: 'Private Office result shared by staff; these exact bytes were presented in the linked property chat',
    });
    expect(requests[2]!.human).toBe('1');
    await expect(handlePropertyResultRequest(verifiedRequest('instruction-2'), env, workspace)).rejects.toMatchObject({ status: 409 });
    expect(requests).toHaveLength(3);
    const wrongVersionTicket = await seal({
      workspaceId: workspace.id, kind: 'result', id: '11111111-1111-4111-8111-111111111111',
      artifactVersion: 8, digest: exactDigest, expiresAt: now() + 3600,
    }, 'property-preview-ticket', env.TOKEN_ENCRYPTION_KEYS);
    await expect(handlePropertyResultRequest(makeRequest(true, wrongVersionTicket), env, workspace)).rejects.toMatchObject({ status: 409 });
    expect(requests).toHaveLength(3);

    (env.CRM.fetch as ReturnType<typeof vi.fn>).mockImplementation((request: Request) => {
      if (request.url.endsWith('/agency.access.get')) return Response.json({ result: { releaseScope: 'full', peopleEnabled: true } });
      if (request.url.endsWith('/property.work.get')) return Response.json({ result: {
        property: { id: 'property-1', revision: 2 }, selectedInstruction: { id: 'instruction-2', revision: 1 },
      } });
      throw new Error('document.create must not run for stale CRM context');
    });
    await expect(handlePropertyResultRequest(makeRequest(), env, workspace)).rejects.toMatchObject({ status: 409 });
    expect(requests).toHaveLength(3);
  });

  it('requires explicit unverified-origin confirmation and safely previews exact manual bytes', async () => {
    const { env, db, stub } = await environment();
    const approvedAt = '2026-11-10T10:00:00.000Z';
    db.raw.exec(`CREATE TABLE crm_agencies (
      agency_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, release_scope TEXT NOT NULL,
      release_approved_at TEXT, release_approved_by TEXT, full_release_policy_version TEXT,
      full_release_qualification_ref TEXT, full_release_provider_evidence_ref TEXT,
      full_release_model_evidence_ref TEXT, full_release_v2_approved_at TEXT, full_release_v2_approved_by TEXT
    );
    CREATE TABLE crm_people_release_approvals (
      agency_id TEXT PRIMARY KEY, approved_at TEXT NOT NULL, approved_by TEXT NOT NULL, qualification_ref TEXT NOT NULL
    );`);
    db.raw.prepare('INSERT INTO crm_agencies VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
      'org-a', 1, 'full', approvedAt, 'operator', 'provider_model_v2', 'qualification', 'providers', 'model', approvedAt, 'operator',
    );
    const artifactId = '22222222-2222-4222-8222-222222222222';
    const bytes = new TextEncoder().encode('<script>x</script>');
    const exactDigest = await sha256Hex(bytes);
    const crmDigest = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    (stub as any).propertyFiles = vi.fn(async () => [{
      artifactId, filename: 'unsafe.html', contentType: 'text/html', bytes: bytes.length,
      digest: exactDigest, artifactVersion: 9, createdAt: 1000,
    }]);
    (stub as any).propertyFile = vi.fn(async () => new Response(bytes, { headers: {
      'content-type': 'text/html', 'content-length': String(bytes.length),
      'x-office-private-file-id': artifactId,
      'x-office-private-file-filename': encodeURIComponent('unsafe.html'),
      'x-office-private-file-digest': exactDigest,
      'x-office-private-file-version': '9',
    } }));
    const created: Array<Record<string, unknown>> = [];
    env.CRM = { fetch: vi.fn(async (request: Request) => {
      if (request.url.endsWith('/agency.access.get')) return Response.json({ result: { releaseScope: 'full', peopleEnabled: true } });
      if (request.url.endsWith('/property.work.get')) return Response.json({ result: {
        property: { id: 'property-1', revision: 4 }, selectedInstruction: null,
      } });
      const body = await request.json() as { input: Record<string, unknown> };
      created.push(body.input);
      return Response.json({ result: { document: {
        id: 'document-manual', ownerKind: 'property', ownerId: 'property-1', digest: crmDigest, filename: 'unsafe.html',
      } } });
    }) } as unknown as Fetcher;
    const workspace = { id: 'a'.repeat(32), organisation_id: 'org-a', user_id: 'alice' };
    const shareBody = {
      artifactVersion: 9, digest: exactDigest, bytes: bytes.length, propertyId: 'property-1',
      ownerKind: 'property', ownerId: 'property-1', classification: 'generated_report',
    } as const;
    const shareRequest = (body: unknown) => new Request(`https://workspace.example/property-files/${artifactId}/share`, {
      method: 'POST', headers: { origin: 'https://workspace.example', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    await expect(handlePropertyResultRequest(shareRequest(shareBody), env, workspace)).rejects.toMatchObject({ name: 'ZodError' });
    expect((stub as any).propertyFile).not.toHaveBeenCalled();
    const fileTicket = await seal({
      workspaceId: workspace.id, kind: 'file', id: artifactId,
      artifactVersion: 9, digest: exactDigest, expiresAt: now() + 3600,
    }, 'property-preview-ticket', env.TOKEN_ENCRYPTION_KEYS);
    const shared = await handlePropertyResultRequest(shareRequest({
      ...shareBody, previewTicket: fileTicket, confirmedUnverifiedOrigin: true,
    }), env, workspace);
    expect(shared?.status).toBe(200);
    expect(await shared?.json()).toMatchObject({
      document: { id: 'document-manual' },
      source: { artifactId, digest: exactDigest, bytes: bytes.length, artifactVersion: 9, provenance: 'unverified' },
    });
    expect(created[0]).toMatchObject({
      source: 'Private Office file shared by staff; property origin unverified',
      verificationStatus: 'unverified', contentBase64: btoa('<script>x</script>'),
    });

    const query = new URLSearchParams({ artifactVersion: '9', digest: exactDigest, bytes: String(bytes.length) });
    const preview = await handlePropertyResultRequest(new Request(
      `https://workspace.example/property-files/${artifactId}/preview?${query}`,
    ), env, workspace);
    expect(preview?.status).toBe(200);
    expect(preview?.headers.get('content-type')).toBe('application/octet-stream');
    expect(preview?.headers.get('content-disposition')).toContain('attachment');
    expect(preview?.headers.get('content-security-policy')).toContain('sandbox');
    expect(preview?.headers.get('x-office-preview-ticket')).toBeTruthy();
    expect(await preview?.text()).toBe('<script>x</script>');
  });
});
