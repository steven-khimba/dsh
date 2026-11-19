import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { renderDraftPdf } from '../apps/gateway/src/crm-draft-pdf.js';
import { base64url, hash, now, sha256Hex } from '../apps/gateway/src/security.js';
import { accountRequest, environment } from './helpers.js';

async function previewEnvironment() {
  const setup = await environment();
  const bytes = new TextEncoder().encode('%PDF-1.4\npreview test');
  const exactDigest = await sha256Hex(bytes);
  let currentDigest = exactDigest;
  (setup.stub as any).documentArtifact = vi.fn(async () => new Response(bytes, { headers: {
    'content-type': 'application/pdf', 'content-length': String(bytes.length),
    'x-office-private-file-filename': encodeURIComponent('report.pdf'),
    'x-office-private-file-digest': currentDigest, 'x-office-private-file-version': '7',
  } }));
  (setup.stub as any).documentPreviewRequest = vi.fn(async (request: Request) => {
    const url = new URL(request.url);
    if (request.method === 'POST') return Response.json({ status: 'preparing' }, { status: 202 });
    if (url.pathname.endsWith('/pages/1')) return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } });
    return Response.json({ status: 'ready', pageCount: 1, pages: [{ page: 1, width: 1200, height: 1600, text: 'Property report' }] });
  });
  return { ...setup, bytes, exactDigest, changeDigest: () => { currentDigest = '0'.repeat(64); } };
}

describe('document previews', () => {
  it('renders identical draft inputs to stable preview bytes', async () => {
    const property = {
      id: 'property-1', title: 'Stable preview', address: 'Main Street', sourceMedia: [],
      description: 'A deterministic draft used for preview access checks.',
    };
    const style = { name: 'Agency', colour: '#295442', logo: null } as const;
    const first = await renderDraftPdf(property, style, new AbortController().signal);
    const second = await renderDraftPdf(property, style, new AbortController().signal);
    expect(second).toEqual(first);
  });

  it('does not expose the runtime renderer route through the workspace proxy', async () => {
    const { env, stub } = await previewEnvironment();
    env.WORKSPACE_ROUTING = 'shared';
    const response = await app.fetch(accountRequest('/__office/document-previews', 'POST', { previewId: 'a'.repeat(43) }), env);
    expect(response.status).not.toBe(200);
    expect(response.status).not.toBe(202);
    expect((stub as any).documentPreviewRequest).not.toHaveBeenCalled();
    expect(stub.fetch).not.toHaveBeenCalled();
  });

  it('prepares an exact workspace file and exposes authenticated status, pages and original bytes', async () => {
    const { env, stub, bytes } = await previewEnvironment();
    const created = await app.fetch(accountRequest('/api/document-previews', 'POST', {
      source: { owner: 'workspace-file', artifactId: '11111111-1111-4111-8111-111111111111', artifactVersion: 7 },
    }), env);
    expect(created.status).toBe(202);
    const first = await created.json<any>();
    expect(first).toMatchObject({ status: 'preparing', filename: 'report.pdf', converted: false, spreadsheetLayout: false });
    const runtimePost = (stub as any).documentPreviewRequest.mock.calls[0][0] as Request;
    expect(new URL(runtimePost.url).pathname).toBe('/__office/document-previews');
    expect(await runtimePost.clone().json()).toMatchObject({ filename: 'report.pdf', contentType: 'application/pdf' });

    const status = await app.fetch(accountRequest(`/api/document-previews/${encodeURIComponent(first.previewId)}`), env);
    expect(status.status).toBe(200);
    const ready = await status.json<any>();
    expect(ready).toMatchObject({ status: 'ready', pageCount: 1, pages: [{ page: 1, width: 1200, height: 1600, text: 'Property report' }] });
    expect(ready.pages[0].url).toContain('/pages/1');

    const page = await app.fetch(accountRequest(ready.pages[0].url), env);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toBe('image/png');
    expect(page.headers.get('cache-control')).toContain('no-store');

    const original = await app.fetch(accountRequest(first.downloadUrl), env);
    expect(original.status).toBe(200);
    expect(new Uint8Array(await original.arrayBuffer())).toEqual(bytes);
    expect(original.headers.get('content-disposition')).toContain('report.pdf');
  });

  it('logs only a sanitised stage when the runtime RPC throws a TypeError', async () => {
    const { env, stub } = await previewEnvironment();
    (stub as any).documentPreviewRequest = vi.fn(async () => { throw new TypeError('RPC transport rejected the request'); });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const artifactId = '11111111-1111-4111-8111-111111111111';

    const response = await app.fetch(accountRequest('/api/document-previews', 'POST', {
      source: { owner: 'workspace-file', artifactId, artifactVersion: 7 },
    }), env);

    expect(response.status).toBe(500);
    const diagnostics = logged.mock.calls.map(([entry]) => String(entry))
      .filter(entry => entry.includes('document_preview_type_error'));
    expect(diagnostics).toHaveLength(1);
    expect(JSON.parse(diagnostics[0]!)).toEqual({
      event: 'document_preview_type_error', stage: 'runtime.rpc', category: 'TypeError',
      message: 'RPC transport rejected the request',
    });
    expect(diagnostics[0]).not.toContain(artifactId);
    expect(diagnostics[0]).not.toContain('report.pdf');
    expect(diagnostics[0]).not.toContain('preview test');
  });

  it('serves the authenticated preview API from a dedicated workspace hostname', async () => {
    const { env, db, stub } = await previewEnvironment();
    env.WORKSPACE_ROUTING = 'subdomain';
    const workspaceId = 'a'.repeat(32);
    const workspaceGrant = 'workspace-preview-grant';
    db.raw.prepare('INSERT INTO workspaces(id,organisation_id,user_id,created_at) VALUES(?,?,?,?)')
      .run(workspaceId, 'org-a', 'alice', now());
    db.raw.prepare('INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,NULL)')
      .run(await hash(workspaceGrant), workspaceId, await hash('alice'), now() + 3600);
    const origin = `https://w-${workspaceId}.${env.WORKSPACE_DOMAIN}`;
    const request = new Request(`${origin}/api/document-previews`, {
      method: 'POST',
      headers: {
        cookie: `__Host-office_workspace=${workspaceGrant}`, origin,
        'content-type': 'application/json', 'x-office-organisation': 'org-a',
      },
      body: JSON.stringify({ source: {
        owner: 'workspace-file', artifactId: '11111111-1111-4111-8111-111111111111', artifactVersion: 7,
      } }),
    });
    const response = await app.fetch(request, env);
    expect(response.status).toBe(202);
    expect(response.headers.get('x-office-organisation')).toBe('org-a');
    const created = await response.json<any>();
    expect(created).toMatchObject({ filename: 'report.pdf', status: 'preparing' });
    expect((stub as any).documentPreviewRequest).toHaveBeenCalledTimes(1);
    expect(stub.fetch).not.toHaveBeenCalled();

    const status = await app.fetch(new Request(`${origin}/api/document-previews/${encodeURIComponent(created.previewId)}`, {
      headers: { cookie: `__Host-office_workspace=${workspaceGrant}`, origin },
    }), env);
    expect(status.status).toBe(200);
    expect(status.headers.get('x-office-organisation')).toBe('org-a');
    expect(await status.json()).toMatchObject({ status: 'ready', pageCount: 1 });

    const wrongOrganisation = new Request(`${origin}/api/document-previews`, {
      method: 'POST',
      headers: {
        cookie: `__Host-office_workspace=${workspaceGrant}`, origin,
        'content-type': 'application/json', 'x-office-organisation': 'org-b',
      },
      body: JSON.stringify({ source: {
        owner: 'workspace-file', artifactId: '11111111-1111-4111-8111-111111111111', artifactVersion: 7,
      } }),
    });
    expect((await app.fetch(wrongOrganisation, env)).status).toBe(409);
    expect((stub as any).documentPreviewRequest).toHaveBeenCalledTimes(2);
  });

  it('binds opaque IDs to the current user and rejects a changed source before using cached pages', async () => {
    const { env, changeDigest, stub } = await previewEnvironment();
    const created = await app.fetch(accountRequest('/api/document-previews', 'POST', {
      source: { owner: 'workspace-file', artifactId: '11111111-1111-4111-8111-111111111111', artifactVersion: 7 },
    }), env);
    const { previewId } = await created.json<any>();
    const otherUser = await app.fetch(accountRequest(`/api/document-previews/${encodeURIComponent(previewId)}`, 'GET', undefined, 'bob'), env);
    expect(otherUser.status).toBe(404);

    changeDigest();
    const changed = await app.fetch(accountRequest(`/api/document-previews/${encodeURIComponent(previewId)}`), env);
    expect(changed.status).toBe(409);
    expect((stub as any).documentPreviewRequest).toHaveBeenCalledTimes(1);
  });

  it('requires same-origin creation and rejects unsupported file types before starting the runtime', async () => {
    const { env, stub } = await previewEnvironment();
    const crossSite = accountRequest('/api/document-previews', 'POST', {
      source: { owner: 'workspace-file', artifactId: '11111111-1111-4111-8111-111111111111', artifactVersion: 7 },
    });
    crossSite.headers.set('origin', 'https://attacker.example');
    expect((await app.fetch(crossSite, env)).status).toBe(403);

    (stub as any).documentArtifact = vi.fn(async () => new Response('plain', { headers: {
      'content-type': 'text/plain', 'content-length': '5',
      'x-office-private-file-filename': 'notes.txt',
      'x-office-private-file-digest': await sha256Hex(new TextEncoder().encode('plain')),
      'x-office-private-file-version': '7',
    } }));
    const unsupported = await app.fetch(accountRequest('/api/document-previews', 'POST', {
      source: { owner: 'workspace-file', artifactId: '11111111-1111-4111-8111-111111111111', artifactVersion: 7 },
    }), env);
    expect(unsupported.status).toBe(415);
    expect((stub as any).documentPreviewRequest).not.toHaveBeenCalled();
  });

  it('reads CRM documents through direct-human authority and retains the authoritative revision', async () => {
    const { env, stub } = await previewEnvironment();
    const bytes = new TextEncoder().encode('%PDF-1.4\nCRM document');
    const crmDigest = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    let authorised = true;
    const crmFetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/crm/v1/operations/document.content');
      expect(request.headers.get('x-crm-agency-id')).toBe('org-a');
      expect(request.headers.get('x-crm-user-id')).toBe('alice');
      expect(request.headers.get('x-crm-human-confirmation')).toBe('1');
      expect(await request.clone().json()).toEqual({ input: { documentId: 'document-1' } });
      if (!authorised) return Response.json({ error: 'Document access was revoked' }, { status: 403 });
      return Response.json({ result: { document: {
        id: 'document-1', revision: 8, digest: crmDigest, bytes: bytes.length,
        filename: 'restricted-report.pdf', contentType: 'application/pdf',
      }, contentBase64: Buffer.from(bytes).toString('base64') } });
    });
    env.CRM = { fetch: crmFetch } as unknown as Fetcher;
    const response = await app.fetch(accountRequest('/api/document-previews', 'POST', {
      source: { owner: 'crm', documentId: 'document-1' },
    }), env);
    expect(response.status).toBe(202);
    const created = await response.json<any>();
    expect(created).toMatchObject({ filename: 'restricted-report.pdf', status: 'preparing' });
    expect(crmFetch).toHaveBeenCalledTimes(1);
    expect((stub as any).documentPreviewRequest).toHaveBeenCalledTimes(1);
    authorised = false;
    const revoked = await app.fetch(accountRequest(`/api/document-previews/${encodeURIComponent(created.previewId)}`), env);
    expect(revoked.status).toBe(403);
    expect((stub as any).documentPreviewRequest).toHaveBeenCalledTimes(1);
  });

  it('reads approved CRM brochure artifacts through their canonical owner', async () => {
    const { env, stub } = await previewEnvironment();
    const bytes = new TextEncoder().encode('%PDF-1.4\nCRM brochure');
    const crmDigest = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    env.CRM = { fetch: vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/crm/v1/operations/brochure.artifact');
      expect(request.headers.get('x-crm-agency-id')).toBe('org-a');
      expect(request.headers.get('x-crm-user-id')).toBe('alice');
      expect(await request.clone().json()).toEqual({ input: { brochureId: 'brochure-1', artifactId: 'artifact-1' } });
      return Response.json({ result: {
        id: 'artifact-1', kind: 'brochure', filename: 'approved-brochure.pdf', contentType: 'application/pdf',
        bytes: bytes.length, digest: crmDigest, contentBase64: Buffer.from(bytes).toString('base64'),
      } });
    }) } as unknown as Fetcher;
    const response = await app.fetch(accountRequest('/api/document-previews', 'POST', {
      source: { owner: 'crm-brochure', brochureId: 'brochure-1', artifactId: 'artifact-1' },
    }), env);
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ filename: 'approved-brochure.pdf', status: 'preparing' });
    expect((stub as any).documentPreviewRequest).toHaveBeenCalledTimes(1);
  });

  it('regenerates an unchanged CRM draft to identical bytes during access checks', async () => {
    const { env, db, stub } = await previewEnvironment();
    db.raw.exec(`CREATE TABLE crm_agencies (
      agency_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, release_scope TEXT NOT NULL DEFAULT 'full',
      release_approved_at TEXT, release_approved_by TEXT
    )`);
    db.raw.prepare("INSERT INTO crm_agencies(agency_id,enabled,release_scope) VALUES('org-a',1,'catalogue_demo')").run();
    const crmFetch = vi.fn(async (request: Request) => {
      if (request.url.endsWith('/agency.access.get')) return Response.json({ result: { releaseScope: 'catalogue_demo', peopleEnabled: false } });
      expect(new URL(request.url).pathname).toBe('/crm/v1/operations/property.catalogue.get');
      expect(await request.clone().json()).toEqual({ input: { id: 'property-1', includeEditor: true } });
      return Response.json({ result: { property: {
        id: 'property-1', revision: 4, title: 'Stable brochure', address: 'Main Street',
        description: 'An unchanged CRM draft.', sourceMedia: [],
      } } });
    });
    env.CRM = { fetch: crmFetch } as unknown as Fetcher;
    env.FILES = { get: vi.fn(async () => null) } as unknown as R2Bucket;
    const response = await app.fetch(accountRequest('/api/document-previews', 'POST', {
      source: { owner: 'crm-draft-brochure', propertyId: 'property-1' },
    }), env);
    expect(response.status).toBe(202);
    const created = await response.json<any>();
    expect(created).toMatchObject({ filename: 'Stable-brochure-draft.pdf', status: 'preparing' });

    const status = await app.fetch(accountRequest(`/api/document-previews/${encodeURIComponent(created.previewId)}`), env);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ status: 'ready', pageCount: 1 });
    expect(crmFetch.mock.calls.filter(([request]) => request.url.endsWith('/property.catalogue.get'))).toHaveLength(2);
    expect((stub as any).documentPreviewRequest).toHaveBeenCalledTimes(2);
  });

  it('resolves native cards by immutable event coordinates', async () => {
    const { env, stub } = await previewEnvironment();
    const bytes = new TextEncoder().encode('PK synthetic presentation');
    const exactDigest = await sha256Hex(bytes);
    (stub as any).propertyResultAtEvent = vi.fn(async () => new Response(bytes, { headers: {
      'content-type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'content-length': String(bytes.length), 'x-office-result-filename': encodeURIComponent('deck.pptx'),
      'x-office-result-digest': exactDigest, 'x-office-result-version': '9',
    } }));
    const response = await app.fetch(accountRequest('/api/document-previews', 'POST', {
      source: { owner: 'workspace-event', sessionId: 'session/one', eventSeq: 12, index: 1 },
    }), env);
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ filename: 'deck.pptx', converted: true });
    expect((stub as any).propertyResultAtEvent).toHaveBeenCalledWith('session/one', 12, 1);
  });

  it('authorises brand sources by agency and fails closed for another agency asset', async () => {
    const { env, db, stub } = await previewEnvironment();
    const bytes = new TextEncoder().encode('%PDF-1.4\nbrand');
    const exactDigest = await sha256Hex(bytes);
    db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,?,?,?)').run('org-a', 1, 1, 'alice');
    db.raw.prepare(`INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at)
      VALUES(?,?,?,?,?,?)`).run('11111111-1111-4111-8111-111111111110', 'org-a', 1, 'active', 'alice', 1);
    db.raw.prepare(`INSERT INTO estate_assets(id,organisation_id,property_id,brand_version_id,kind,filename,content_type,storage_key,bytes,digest,created_by,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run('11111111-1111-4111-8111-111111111112', 'org-a', null,
      '11111111-1111-4111-8111-111111111110', 'guideline', 'brand.pdf', 'application/pdf', 'brand-key', bytes.length, exactDigest, 'alice', 1);
    env.FILES = { get: vi.fn(async (key: string) => key === 'brand-key' ? { body: new Response(bytes).body } : null) } as unknown as R2Bucket;
    const response = await app.fetch(accountRequest('/api/document-previews', 'POST', {
      source: { owner: 'estate-asset', scope: 'brand', assetId: '11111111-1111-4111-8111-111111111112' },
    }), env);
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ filename: 'brand.pdf', status: 'preparing' });
    expect((stub as any).documentPreviewRequest).toHaveBeenCalledTimes(1);

    const denied = await app.fetch(accountRequest('/api/document-previews', 'POST', {
      source: { owner: 'estate-asset', scope: 'brand', assetId: '21111111-1111-4111-8111-111111111112' },
    }), env);
    expect(denied.status).toBe(404);
    expect((stub as any).documentPreviewRequest).toHaveBeenCalledTimes(1);
  });

  it('authorises approved campaign outputs against the current CRM property revision', async () => {
    const { env, db, stub } = await previewEnvironment();
    const bytes = new TextEncoder().encode('%PDF-1.4\ncampaign');
    const exactDigest = await sha256Hex(bytes);
    db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,?,?,?)').run('org-a', 1, 1, 'alice');
    db.raw.prepare(`INSERT INTO estate_brand_versions(id,organisation_id,version,status,created_by,created_at)
      VALUES(?,?,?,?,?,?)`).run('11111111-1111-4111-8111-111111111120', 'org-a', 1, 'active', 'alice', 1);
    db.raw.prepare(`INSERT INTO estate_campaigns(id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run('11111111-1111-4111-8111-111111111121', 'org-a', 'property-1',
      '11111111-1111-4111-8111-111111111120', 1, 3, 'approved', 'alice', 1, 'alice', 1);
    db.raw.prepare(`INSERT INTO estate_campaign_files(id,organisation_id,campaign_id,kind,filename,content_type,storage_key,bytes,digest,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run('11111111-1111-4111-8111-111111111122', 'org-a',
      '11111111-1111-4111-8111-111111111121', 'brochure', 'brochure.pdf', 'application/pdf', 'campaign-key', bytes.length, exactDigest, 1);
    env.FILES = { get: vi.fn(async () => ({ body: new Response(bytes).body })) } as unknown as R2Bucket;
    env.CRM = { fetch: vi.fn(async () => Response.json({ result: {
      id: 'property-1', organisation_id: 'org-a', category: 'residential', marketing_type: 'sale', is_auction: 0,
      address: '1 Main Street', price: 500000, price_qualifier: null, bedrooms: 3, bathrooms: 2,
      status: 'campaign_ready', facts_json: '{}', fact_suggestions_json: '[]', fact_suggestions_job_id: null,
      facts_status: 'confirmed', revision: 3, created_at: 1, updated_at: 1,
    } })) } as unknown as Fetcher;
    const response = await app.fetch(accountRequest('/api/document-previews', 'POST', {
      source: { owner: 'estate-campaign', campaignId: '11111111-1111-4111-8111-111111111121', fileId: '11111111-1111-4111-8111-111111111122' },
    }), env);
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ filename: 'brochure.pdf', status: 'preparing' });
    expect((stub as any).documentPreviewRequest).toHaveBeenCalledTimes(1);
  });
});
