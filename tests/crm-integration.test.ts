import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PDFDict, PDFDocument, PDFName, PageSizes } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { googleConsentMarker } from '../apps/gateway/src/providers.js';
import { CrmEstateBridge, CrmOfficeBridge, getCrmAccess, getCrmScope, handleCrmRuntimeRequest, processCrmBrochureJobs, runCrmBrochureJob } from '../apps/gateway/src/crm-integration.js';
import type { Principal, WorkspaceRecord } from '../apps/gateway/src/types.js';
import { now } from '../apps/gateway/src/security.js';
import { accountRequest, environment } from './helpers.js';
import { app } from '../apps/gateway/src/index.js';

const workspace: WorkspaceRecord = { id: 'a'.repeat(32), organisation_id: 'agency-a', user_id: 'user-a', deleted_at: null };
const approvedBrandSpecification = {
  footer: { alignment: 'centre', contactLines: ['01 555 0100', 'PSRA Licence No. 009999'], showLicenceNumber: true },
};

function encoded(bytes: Uint8Array | string): string {
  const value = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  return btoa(String.fromCharCode(...value));
}

function syntheticDocx(): Uint8Array {
  const encoder = new TextEncoder(), files = [
    ['[Content_Types].xml', '<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ['word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>'],
  ] as const;
  const locals:Uint8Array[]=[],directories:Uint8Array[]=[];let offset=0;
  for(const [filename,content] of files){const name=encoder.encode(filename),data=encoder.encode(content),local=new Uint8Array(30+name.length+data.length),localView=new DataView(local.buffer);localView.setUint32(0,0x04034b50,true);localView.setUint16(4,20,true);localView.setUint32(18,data.length,true);localView.setUint32(22,data.length,true);localView.setUint16(26,name.length,true);local.set(name,30);local.set(data,30+name.length);locals.push(local);const directory=new Uint8Array(46+name.length),directoryView=new DataView(directory.buffer);directoryView.setUint32(0,0x02014b50,true);directoryView.setUint16(4,20,true);directoryView.setUint16(6,20,true);directoryView.setUint32(20,data.length,true);directoryView.setUint32(24,data.length,true);directoryView.setUint16(28,name.length,true);directoryView.setUint32(42,offset,true);directory.set(name,46);directories.push(directory);offset+=local.length;}
  const directorySize=directories.reduce((sum,item)=>sum+item.length,0),end=new Uint8Array(22),endView=new DataView(end.buffer);endView.setUint32(0,0x06054b50,true);endView.setUint16(8,files.length,true);endView.setUint16(10,files.length,true);endView.setUint32(12,directorySize,true);endView.setUint32(16,offset,true);const output=new Uint8Array(offset+directorySize+end.length);let cursor=0;for(const item of [...locals,...directories,end]){output.set(item,cursor);cursor+=item.length;}return output;
}

const validPng = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAE/wH+RZg3AAAAAElFTkSuQmCC'), character => character.charCodeAt(0));
async function validRendererFiles() {
  const document = await PDFDocument.create();
  document.addPage(PageSizes.A4);
  const pdf = encoded(await document.save({ useObjectStreams: false })), png = encoded(validPng);
  return [
    { filename: 'property-brochure.pdf', kind: 'brochure', contentType: 'application/pdf', dataBase64: pdf },
    { filename: 'property-brochure.docx', kind: 'brochure', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', dataBase64: encoded(syntheticDocx()) },
    { filename: 'window-card.pdf', kind: 'window-card', contentType: 'application/pdf', dataBase64: pdf },
    { filename: 'social-square.png', kind: 'social', contentType: 'image/png', dataBase64: png },
    { filename: 'social-portrait.png', kind: 'social', contentType: 'image/png', dataBase64: png },
    { filename: 'brochure-preview-page-1.png', kind: 'preview', contentType: 'image/png', dataBase64: png },
    { filename: 'listing-copy.json', kind: 'listing-copy', contentType: 'application/json', dataBase64: encoded('{"headline":"Home"}') },
    { filename: 'social-captions.txt', kind: 'social-copy', contentType: 'text/plain', dataBase64: encoded('A home for sale.') },
    { filename: 'approval-email.txt', kind: 'approval-email', contentType: 'text/plain', dataBase64: encoded('Please review the brochure.') },
  ];
}

function brochureRenderInput(brochureId: string, revision: number) {
  return { schemaVersion: 1, idempotencyKey: `crm-${brochureId}`, requestedBy: 'alice', marketing: {
    source: { kind: 'crm', agencyId: 'org-a', brochureId, instructionId: 'instruction-a',
      instructionRevision: revision, propertyId: 'property-a', propertyRevision: revision },
    property: { id: 'property-a', revision, address: '1 Main Street', category: 'residential', factsStatus: 'confirmed',
      marketingType: 'sale', price: 450000, priceQualifier: 'Guide price', bedrooms: null, bathrooms: null,
      facts: { subtype: null, description: null, features: [], services: [], condition: null, construction: null,
        buildingArea: null, landArea: null, details: {}, ber: null, rentPeriod: null, saleMethod: null } },
  }, assets: [] };
}

function installEstateOutputMocks(
  env: Awaited<ReturnType<typeof environment>>['env'],
  objects: Map<string, Uint8Array>,
  runCrm: unknown,
  cancel: unknown,
  onPut?: (key: string, value: Uint8Array) => void,
) {
  (env as any).ESTATE_JOBS = { getByName: vi.fn(() => ({
    enqueueCrm: (agencyId: string, jobId: string) => runCrmBrochureJob(env, agencyId, jobId),
  })) };
  (env as any).ESTATE_CONTAINERS = { getByName: vi.fn(() => ({ runCrm, cancel })) };
  (env as any).FILES = {
    put: vi.fn(async (key: string, value: Uint8Array) => {
      objects.set(key, new Uint8Array(value));
      onPut?.(key, value);
    }),
    get: vi.fn(async (key: string) => {
      const value = objects.get(key);
      return value ? {
        size: value.byteLength, body: new ReadableStream({ start(controller) { controller.enqueue(value); controller.close(); } }),
        arrayBuffer: async () => value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength),
      } : null;
    }),
    delete: vi.fn(async (key: string) => { objects.delete(key); }),
  };
}

function releaseDirectory(db: Awaited<ReturnType<typeof environment>>['db']) {
  db.raw.exec(`CREATE TABLE crm_agencies (
    agency_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, release_scope TEXT NOT NULL DEFAULT 'full',
    release_approved_at TEXT, release_approved_by TEXT
  );
  CREATE TABLE crm_full_release_approvals (
    agency_id TEXT PRIMARY KEY, approved_at TEXT NOT NULL, approved_by TEXT NOT NULL
  );
  CREATE TABLE crm_people_release_approvals (
    agency_id TEXT PRIMARY KEY, approved_at TEXT NOT NULL, approved_by TEXT NOT NULL, qualification_ref TEXT NOT NULL
  );`);
}

function recordFullApproval(db: Awaited<ReturnType<typeof environment>>['db'], approvedAt: string, approvedBy: string) {
  db.raw.exec(`ALTER TABLE crm_agencies ADD COLUMN full_release_policy_version TEXT;
    ALTER TABLE crm_agencies ADD COLUMN full_release_qualification_ref TEXT;
    ALTER TABLE crm_agencies ADD COLUMN full_release_provider_evidence_ref TEXT;
    ALTER TABLE crm_agencies ADD COLUMN full_release_model_evidence_ref TEXT;
    ALTER TABLE crm_agencies ADD COLUMN full_release_v2_approved_at TEXT;
    ALTER TABLE crm_agencies ADD COLUMN full_release_v2_approved_by TEXT;`);
  db.raw.prepare(`UPDATE crm_agencies SET full_release_policy_version='provider_model_v2',
      full_release_qualification_ref='staging-workflow-qualification',
      full_release_provider_evidence_ref='provider-evidence', full_release_model_evidence_ref='model-evidence',
      full_release_v2_approved_at=?, full_release_v2_approved_by=? WHERE agency_id='org-a'`)
    .run(approvedAt, approvedBy);
}

const unsupportedAccess = () => Response.json({ error: { code: 'not_found', message: 'CRM operation not found.' } }, { status: 404 });
const isAccess = (request: Request) => new URL(request.url).pathname.endsWith('/agency.access.get');
const legacyFetch = (handler: (request: Request) => Response | Promise<Response>) => vi.fn(
  async (request: Request) => isAccess(request) ? unsupportedAccess() : handler(request),
);

const principal = { organisationId: 'org-a', userId: 'alice' } as Principal;
// Access lookups go to CRM once per actor; business-operation assertions
// count every other CRM call.
const businessCalls = (fetch: { mock: { calls: unknown[][] } }) => fetch.mock.calls.filter(
  ([request]) => !new URL((request as Request).url).pathname.endsWith('/agency.access.get'),
);
const brochureJpeg = Uint8Array.from(atob('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAGAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDoKKKK+XPFP//Z'), character => character.charCodeAt(0));

describe('standalone CRM DSH consumer boundary', () => {
  it('returns 400 for malformed encoded CRM brochure job identifiers', async () => {
    const { env } = await environment();
    const bridge = new CrmEstateBridge({ waitUntil: vi.fn() } as never, env);
    const response = await bridge.fetch(new Request(
      'https://dsh.internal/crm/brochures/jobs/%E0%A4%A/acknowledge',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' },
        body: '{}',
      },
    ));
    expect(response.status).toBe(400);
  });

  it('keeps fresh account bootstrap available when CRM compatibility tables are absent', async () => {
    const { env } = await environment();
    env.CRM = { fetch: vi.fn(async () => unsupportedAccess()) } as unknown as Fetcher;

    expect(await getCrmAccess(env, principal)).toEqual({ crmScope: null, crmPeopleEnabled: false });
    const response = await app.fetch(accountRequest('/api/me'), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ crmScope: null, crmPeopleEnabled: false });
  });

  it('retains catalogue access but denies full release when the full approval table is absent', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    env.CRM = { fetch: vi.fn(async () => unsupportedAccess()) } as unknown as Fetcher;
    db.raw.exec('DROP TABLE crm_full_release_approvals');
    db.raw.prepare("INSERT INTO crm_agencies VALUES ('org-a', 1, 'catalogue_demo', ?, 'fixture')")
      .run('2026-11-10T10:00:00.000Z');

    expect(await getCrmAccess(env, principal)).toEqual({
      crmScope: 'catalogue_demo', crmPeopleEnabled: false,
    });
    expect((await app.fetch(accountRequest('/api/crm/website-intake-availability'), env)).status).toBe(503);
    db.raw.prepare("UPDATE crm_agencies SET release_scope='full' WHERE agency_id='org-a'").run();
    expect(await getCrmAccess(env, principal)).toEqual({ crmScope: null, crmPeopleEnabled: false });
  });

  it('keeps account bootstrap available when the optional People approval table is absent', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    env.CRM = { fetch: vi.fn(async () => unsupportedAccess()) } as unknown as Fetcher;
    db.raw.exec('DROP TABLE crm_people_release_approvals');
    db.raw.prepare("INSERT INTO crm_agencies VALUES ('org-a', 1, 'catalogue_demo', ?, 'fixture')")
      .run('2026-11-10T10:00:00.000Z');

    expect(await getCrmAccess(env, principal)).toEqual({
      crmScope: 'catalogue_demo', crmPeopleEnabled: false,
    });
    const catalogueAccount = await app.fetch(accountRequest('/api/me'), env);
    expect(catalogueAccount.status).toBe(200);
    expect(await catalogueAccount.json()).toMatchObject({
      crmScope: 'catalogue_demo', crmPeopleEnabled: false,
    });
    expect((await app.fetch(accountRequest('/api/crm/staff'), env)).status).toBe(403);

    db.raw.prepare("UPDATE crm_agencies SET release_scope='full' WHERE agency_id='org-a'").run();
    recordFullApproval(db, '2026-11-10T10:00:00.000Z', 'fixture');
    expect(await getCrmAccess(env, principal)).toEqual({ crmScope: 'full', crmPeopleEnabled: true });
    const fullAccount = await app.fetch(accountRequest('/api/me'), env);
    expect(fullAccount.status).toBe(200);
    expect(await fullAccount.json()).toMatchObject({ crmScope: 'full', crmPeopleEnabled: true });
    expect((await app.fetch(accountRequest('/api/crm/staff'), env)).status).toBe(200);
  });

  it('does not reinterpret database failures as absent compatibility tables', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    env.CRM = { fetch: vi.fn(async () => unsupportedAccess()) } as unknown as Fetcher;
    db.raw.prepare("INSERT INTO crm_agencies VALUES ('org-a', 1, 'catalogue_demo', ?, 'fixture')")
      .run('2026-11-10T10:00:00.000Z');
    const healthy = env.DB.withSession('first-primary');
    (env.DB as unknown as { withSession(): unknown }).withSession = () => ({
      prepare(query: string) {
        if (!query.includes('sqlite_master')) return healthy.prepare(query);
        return { bind: () => ({ first: async () => { throw new Error('D1 approval lookup unavailable'); } }) };
      },
    });

    await expect(getCrmAccess(env, principal)).rejects.toThrow('D1 approval lookup unavailable');
  });

  it('does not reinterpret an incompatible agency table as an absent compatibility table', async () => {
    const { env, db } = await environment();
    env.CRM = { fetch: vi.fn(async () => unsupportedAccess()) } as unknown as Fetcher;
    db.raw.exec('CREATE TABLE crm_agencies (agency_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL)');

    await expect(getCrmAccess(env, principal)).rejects.toThrow(/release_scope/u);
  });

  it('adds People and its staff directory without expanding the catalogue release', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    env.CRM = { fetch: vi.fn(async () => unsupportedAccess()) } as unknown as Fetcher;
    db.raw.prepare("INSERT INTO crm_agencies VALUES ('org-a', 1, 'catalogue_demo', ?, 'fixture')").run('2026-11-10T10:00:00.000Z');
    const list = () => app.fetch(accountRequest('/api/crm/staff'), env);
    expect(await getCrmAccess(env, principal)).toEqual({ crmScope: 'catalogue_demo', crmPeopleEnabled: false });
    expect((await list()).status).toBe(403);
    db.raw.prepare("INSERT INTO crm_people_release_approvals VALUES ('org-a', ?, 'fixture', 'people-qualification')").run('2026-11-10T11:00:00.000Z');
    expect(await getCrmAccess(env, principal)).toEqual({ crmScope: 'catalogue_demo', crmPeopleEnabled: true });
    const staff = await list();
    expect(staff.status).toBe(200);
    expect(await staff.json()).toEqual({ staff: [{ id: 'alice', name: 'alice', email: 'alice@example.com', phone: null, roles: ['owner'] }] });
    expect((await app.fetch(accountRequest('/api/crm/provider-connections'), env)).status).toBe(403);
    db.raw.prepare("DELETE FROM crm_people_release_approvals WHERE agency_id='org-a'").run();
    expect((await list()).status).toBe(403);
    expect((await getCrmAccess(env, principal)).crmScope).toBe('catalogue_demo');
  });

  it('keeps website intake behind dedicated tenant-scoped human workflows and same-origin checks', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    db.raw.exec(`ALTER TABLE crm_agencies ADD COLUMN website_intake_approved_at TEXT;
      ALTER TABLE crm_agencies ADD COLUMN website_intake_approved_by TEXT;
      ALTER TABLE crm_agencies ADD COLUMN website_intake_qualification_ref TEXT;
      ALTER TABLE crm_agencies ADD COLUMN website_intake_operation_key TEXT;
      ALTER TABLE crm_agencies ADD COLUMN website_intake_revision INTEGER NOT NULL DEFAULT 0 CHECK(website_intake_revision>=0);`);
    db.raw.prepare(`INSERT INTO crm_agencies(agency_id,enabled,release_scope,release_approved_at,release_approved_by,
      website_intake_approved_at,website_intake_approved_by,website_intake_qualification_ref)
      VALUES('org-a',1,'catalogue_demo',?,?,?,?,'owner approval')`)
      .run('2026-11-10T10:00:00.000Z', 'fixture', '2026-11-16T10:00:00.000Z', 'alice');
    const upstream = legacyFetch(async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith('capability.get') || path.endsWith('capability.set')) {
        return Response.json({ result: { revision: 1, enabled: true, approvedAt: '2026-11-16T10:00:00.000Z', approvedBy: 'alice',
          qualificationRef: 'owner approval', inheritedFromFullRelease: false, privacyReady: true } });
      }
      if (path.endsWith('website.intake.list')) return Response.json({ result: { items: [], next: null } });
      return Response.json({ result: { id: 'enquiry-1', revision: 2 } });
    });
    env.CRM = { fetch: upstream } as unknown as Fetcher;

    expect(await (await app.fetch(accountRequest('/api/crm/website-intake-availability'), env)).json())
      .toEqual({ enabled: false });
    const capabilityInput = {
      confirmed: true, input: { enabled: true, expectedEnabled: false, expectedRevision: 0, qualificationRef: 'owner approval' },
      idempotencyKey: 'website-intake-capability:test',
    };
    expect((await app.fetch(accountRequest('/api/crm/website-intake-capability', 'PUT', capabilityInput), env)).status).toBe(403);
    db.raw.prepare("INSERT INTO crm_people_release_approvals VALUES('org-a',?,'alice','website-privacy-workflow')")
      .run('2026-11-16T09:00:00.000Z');
    db.raw.prepare("UPDATE crm_agencies SET website_intake_revision=1 WHERE agency_id='org-a'").run();
    expect(await (await app.fetch(accountRequest('/api/crm/website-intake-availability'), env)).json())
      .toEqual({ enabled: true });
    const capability = await app.fetch(accountRequest('/api/crm/website-intake-capability', 'PUT', capabilityInput), env);
    expect(capability.status).toBe(200);
    const capabilityRequest = upstream.mock.calls.at(-1)?.[0] as Request;
    expect(capabilityRequest.headers.get('x-crm-human-confirmation')).toBe('1');
    expect(capabilityRequest.headers.get('x-crm-agency-id')).toBe('org-a');

    const list = await app.fetch(accountRequest('/api/crm/website-intake-submissions/list', 'POST', {
      input: { status: 'new', limit: 25 },
    }), env);
    expect(list.status).toBe(200);
    const transition = await app.fetch(accountRequest('/api/crm/website-intake-submissions/enquiry-1/status', 'POST', {
      input: { id: 'enquiry-1', expectedRevision: 1, status: 'assigned' }, idempotencyKey: 'website-intake:transition-test',
    }), env);
    expect(transition.status).toBe(200);
    expect((upstream.mock.calls.at(-1)?.[0] as Request).headers.get('x-crm-human-confirmation')).toBe('1');
    const privacy = await app.fetch(accountRequest('/api/crm/website-intake-submissions/enquiry-1/privacy-proposals', 'POST', {
      input: { id: 'enquiry-1', operation: 'export', reason: 'Customer access request' }, idempotencyKey: 'website-intake:privacy-propose',
    }), env);
    expect(privacy.status).toBe(200);
    expect((upstream.mock.calls.at(-1)?.[0] as Request).headers.get('x-crm-human-confirmation')).toBe('1');
    expect((await app.fetch(accountRequest('/api/crm/website-intake-privacy/proposal-1/confirm', 'POST', {
      input: { proposalId: 'proposal-1' }, idempotencyKey: 'website-intake:privacy-confirm',
    }), env)).status).toBe(200);
    expect((await app.fetch(accountRequest('/api/crm/operations/website.intake.list', 'POST', { input: {} }), env)).status).toBe(403);

    for (const [path, body] of [
      ['/api/crm/website-intake-capability', { confirmed: true, input: { enabled: false, expectedEnabled: true, expectedRevision: 1, qualificationRef: 'revoke' }, idempotencyKey: 'website-intake:revoke' }],
      ['/api/crm/website-intake-submissions/list', { input: {} }],
      ['/api/crm/website-intake-submissions/enquiry-1/status', { input: { id: 'enquiry-1', expectedRevision: 1, status: 'assigned' }, idempotencyKey: 'website-intake:status' }],
    ] as const) {
      const forged = accountRequest(path, path.endsWith('capability') ? 'PUT' : 'POST', body);
      forged.headers.set('origin', 'https://attacker.example');
      expect((await app.fetch(forged, env)).status).toBe(403);
    }
    db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();
    expect((await app.fetch(accountRequest('/api/crm/website-intake-capability'), env)).status).toBe(403);
    expect((await app.fetch(accountRequest('/api/crm/website-intake-submissions/list', 'POST', { input: { limit: 25 } }), env)).status).toBe(200);
    expect((await app.fetch(accountRequest('/api/crm/website-intake-submissions/enquiry-1/status', 'POST', {
      input: { id: 'enquiry-1', expectedRevision: 1, status: 'assigned' }, idempotencyKey: 'website-intake:member-status',
    }), env)).status).toBe(200);
    expect((await app.fetch(accountRequest('/api/crm/website-intake-submissions/enquiry-1/privacy-proposals', 'POST', {
      input: { id: 'enquiry-1', operation: 'export', reason: 'Customer request' }, idempotencyKey: 'website-intake:member-privacy',
    }), env)).status).toBe(403);
    db.raw.prepare("DELETE FROM crm_people_release_approvals WHERE agency_id='org-a'").run();
    expect(await (await app.fetch(accountRequest('/api/crm/website-intake-availability'), env)).json())
      .toEqual({ enabled: true });
  });

  it('projects only authorised submission assignees from the current agency for ordinary staff', async () => {
    const { env, db } = await environment();
    db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();
    db.raw.prepare("UPDATE users SET name='Alice Agent' WHERE id='alice'").run();
    db.raw.prepare("INSERT INTO users VALUES('former','former@example.com','Former Agent',0)").run();
    db.raw.prepare("INSERT INTO memberships VALUES('org-a','former','member','inactive')").run();
    const items = [
      { id: 'first', assignedAgentId: 'alice' },
      { id: 'second', assignedAgentId: 'former' },
      { id: 'foreign', assignedAgentId: 'bob' },
      { id: 'unknown', assignedAgentId: 'missing' },
      { id: 'unassigned', assignedAgentId: null },
    ];
    const upstream = vi.fn(async (request: Request) => {
      const path = new URL(request.url).pathname;
      return Response.json({ result: path.endsWith('website.intake.list') ? { items, next: null } : items[0] });
    });
    env.CRM = { fetch: upstream } as unknown as Fetcher;
    const list = await app.fetch(accountRequest('/api/crm/website-intake-submissions/list', 'POST', { input: {} }), env);
    expect(list.status).toBe(200);
    const body = await list.json() as { result: { items: { assignedAgentName: string | null }[] } };
    expect(body.result.items.map(value => value.assignedAgentName)).toEqual(['Alice Agent', 'Former Agent', null, null, null]);
    expect(JSON.stringify(body)).not.toContain('example.com');
    expect(JSON.stringify(body)).not.toContain('bob@example');
    const transition = await app.fetch(accountRequest('/api/crm/website-intake-submissions/first/status', 'POST', {
      input: { id: 'first', expectedRevision: 1, status: 'assigned' }, idempotencyKey: 'website-intake:assigned-test',
    }), env);
    expect(await transition.json()).toMatchObject({ result: { id: 'first', assignedAgentName: 'Alice Agent' } });
    expect((upstream.mock.calls.at(-1)?.[0] as Request).headers.get('x-crm-agency-id')).toBe('org-a');
    env.CRM = { fetch: vi.fn(async () => Response.json({ error: 'Unavailable' }, { status: 403 })) } as unknown as Fetcher;
    const denied = await app.fetch(accountRequest('/api/crm/website-intake-submissions/list', 'POST', { input: {} }), env);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'Unavailable' });
  });

  it('only returns active staff in the caller’s full CRM agency', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    env.CRM = { fetch: vi.fn(async () => unsupportedAccess()) } as unknown as Fetcher;
    const approvedAt = '2026-11-10T10:00:00.000Z';
    db.raw.prepare("INSERT INTO crm_agencies VALUES ('org-a', 1, 'catalogue_demo', ?, 'fixture')").run(approvedAt);
    const list = () => app.fetch(accountRequest('/api/crm/staff'), env);
    expect((await list()).status).toBe(403);
    db.raw.prepare("UPDATE crm_agencies SET release_scope='full' WHERE agency_id='org-a'").run();
    expect((await list()).status).toBe(403);
    recordFullApproval(db, approvedAt, 'fixture');
    const response = await list();
    expect(response.status).toBe(200);
    expect(response.headers.get('x-office-organisation')).toBe('org-a');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toEqual({ staff: [{ id: 'alice', name: 'alice', email: 'alice@example.com', phone: null, roles: ['owner'] }] });
  });

  it('identifies provider grants owned by the current administrator', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    env.CRM = { fetch: vi.fn(async () => unsupportedAccess()) } as unknown as Fetcher;
    const approvedAt = '2026-11-10T10:00:00.000Z';
    db.raw.prepare("INSERT INTO crm_agencies VALUES ('org-a', 1, 'full', ?, 'fixture')").run(approvedAt);
    recordFullApproval(db, approvedAt, 'fixture');
    db.raw.prepare(`INSERT INTO connections
      (id,organisation_id,user_id,provider,subject,email,scopes,status,generation,created_at,updated_at)
      VALUES('grant-current','org-a','alice','google','subject-current','alice@example.test',?,'connected',2,1,1)`).run(JSON.stringify([googleConsentMarker]));

    const response = await app.fetch(accountRequest('/api/crm/provider-connections'), env);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connections: [{
      id: 'grant-current', provider: 'google', email: 'alice@example.test', scopes: [], status: 'connected', generation: 2,
      designatedOwnerId: 'alice', ownerName: 'alice', ownerRole: 'owner', isCurrentUser: true,
    }] });
  });

  it('fails closed for production full scope without its matching qualification, while retaining catalogue and staging access', async () => {
    const { env, db } = await environment(); releaseDirectory(db); (env as any).CRM = { fetch: vi.fn(async () => unsupportedAccess()) };
    const approvedAt = '2026-11-10T10:00:00.000Z', approvedBy = 'release-owner';
    db.raw.prepare(`INSERT INTO crm_agencies VALUES(?,?,?,?,?)`).run('org-a', 1, 'full', approvedAt, approvedBy);

    expect(await getCrmScope({ ...env, ENVIRONMENT: 'production' }, principal)).toBeNull();
    recordFullApproval(db, approvedAt, approvedBy);
    expect(await getCrmScope({ ...env, ENVIRONMENT: 'production' }, principal)).toBe('full');
    db.raw.prepare(`UPDATE crm_agencies SET release_approved_at=? WHERE agency_id='org-a'`).run('2026-11-10T11:00:00.000Z');
    expect(await getCrmScope({ ...env, ENVIRONMENT: 'production' }, principal)).toBeNull();
    db.raw.prepare(`UPDATE crm_agencies SET release_scope='catalogue_demo' WHERE agency_id='org-a'`).run();
    expect(await getCrmScope({ ...env, ENVIRONMENT: 'production' }, principal)).toBe('catalogue_demo');
    db.raw.prepare(`UPDATE crm_agencies SET release_scope='full' WHERE agency_id='org-a'`).run();
    expect(await getCrmScope({ ...env, ENVIRONMENT: 'staging' }, principal)).toBe('full');
  });

  it('accepts provider/model v2 evidence without an accountant approval and binds it to the current release decision', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    (env as any).CRM = { fetch: vi.fn(async () => unsupportedAccess()) };
    const approvedAt = '2026-11-10T10:00:00.000Z', approvedBy = 'release-owner';
    db.raw.prepare(`INSERT INTO crm_agencies VALUES(?,?,?,?,?)`).run('org-a', 1, 'full', approvedAt, approvedBy);
    db.raw.exec('DROP TABLE crm_full_release_approvals');
    recordFullApproval(db, approvedAt, approvedBy);

    expect(await getCrmScope({ ...env, ENVIRONMENT: 'production' }, principal)).toBe('full');
    db.raw.prepare("UPDATE crm_agencies SET full_release_v2_approved_at='not-a-timestamp', release_approved_at='not-a-timestamp'").run();
    expect(await getCrmScope({ ...env, ENVIRONMENT: 'production' }, principal)).toBeNull();
    db.raw.prepare('UPDATE crm_agencies SET full_release_v2_approved_at=?, release_approved_at=?').run(approvedAt, approvedAt);
    db.raw.prepare("UPDATE crm_agencies SET full_release_model_evidence_ref=''").run();
    expect(await getCrmScope({ ...env, ENVIRONMENT: 'production' }, principal)).toBeNull();
    db.raw.prepare("UPDATE crm_agencies SET full_release_model_evidence_ref='model-evidence', release_approved_by='another-owner'").run();
    expect(await getCrmScope({ ...env, ENVIRONMENT: 'production' }, principal)).toBeNull();
  });

  it('retains exact legacy approval compatibility during the provider/model v2 rollout', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    (env as any).CRM = { fetch: vi.fn(async () => unsupportedAccess()) };
    const approvedAt = '2026-11-10T10:00:00.000Z', approvedBy = 'release-owner';
    db.raw.prepare(`INSERT INTO crm_agencies VALUES(?,?,?,?,?)`).run('org-a', 1, 'full', approvedAt, approvedBy);
    db.raw.prepare(`INSERT INTO crm_full_release_approvals VALUES(?,?,?)`).run('org-a', approvedAt, approvedBy);

    expect(await getCrmScope({ ...env, ENVIRONMENT: 'production' }, principal)).toBe('full');
    db.raw.prepare("UPDATE crm_agencies SET release_approved_by='another-owner'").run();
    expect(await getCrmScope({ ...env, ENVIRONMENT: 'production' }, principal)).toBeNull();
  });

  it('does not resurrect cleared v2 or legacy evidence when an old release identity is re-enabled', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    (env as any).CRM = { fetch: vi.fn(async () => unsupportedAccess()) };
    const approvedAt = '2026-11-10T10:00:00.000Z', approvedBy = 'release-owner';
    db.raw.prepare(`INSERT INTO crm_agencies VALUES(?,?,?,?,?)`).run('org-a', 1, 'full', approvedAt, approvedBy);
    recordFullApproval(db, approvedAt, approvedBy);
    db.raw.prepare(`INSERT INTO crm_full_release_approvals VALUES(?,?,?)`).run('org-a', approvedAt, approvedBy);
    expect(await getCrmScope({ ...env, ENVIRONMENT: 'production' }, principal)).toBe('full');

    db.raw.exec(`BEGIN;
      DELETE FROM crm_full_release_approvals WHERE agency_id='org-a';
      UPDATE crm_agencies SET enabled=0, release_scope='catalogue_demo', release_approved_at=NULL, release_approved_by=NULL,
        full_release_policy_version=NULL, full_release_qualification_ref=NULL,
        full_release_provider_evidence_ref=NULL, full_release_model_evidence_ref=NULL,
        full_release_v2_approved_at=NULL, full_release_v2_approved_by=NULL
      WHERE agency_id='org-a';
      COMMIT;`);
    db.raw.prepare(`UPDATE crm_agencies SET enabled=1, release_scope='full', release_approved_at=?, release_approved_by=?
      WHERE agency_id='org-a'`).run(approvedAt, approvedBy);

    expect(await getCrmScope({ ...env, ENVIRONMENT: 'production' }, principal)).toBeNull();
  });

  it('derives CRM authority from the authenticated workspace and strips caller credentials', async () => {
    const fetch = vi.fn(async (request: Request) => Response.json({
      agency: request.headers.get('x-crm-agency-id'), user: request.headers.get('x-crm-user-id'),
      authorization: request.headers.get('authorization'), cookie: request.headers.get('cookie'), path: new URL(request.url).pathname,
    }));
    const request = new Request('http://office.internal/crm/v1/operations/record.list', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer hostile', cookie: 'hostile=1', 'x-crm-agency-id': 'other', 'x-office-session-id': 'session-a' }, body: JSON.stringify({ input: {} }),
    });
    const response = await handleCrmRuntimeRequest(request, { CRM: { fetch } } as never, workspace, { sessionId: 'session-a', binding: null });
    expect(await response.json()).toEqual({ agency: 'agency-a', user: 'user-a', authorization: null, cookie: null, path: '/crm/v1/operations/record.list' });
  });

  it('fails closed without the exact active private conversation and applies a caller-stripped property scope', async () => {
    const fetch = vi.fn(async (request: Request) => Response.json({ scope: request.headers.get('x-crm-property-work-scope') }));
    const env = { CRM: { fetch } } as never;
    const body = JSON.stringify({ input: { kind: 'task', id: 'task-a' } });
    const missing = await handleCrmRuntimeRequest(new Request('http://office.internal/crm/v1/operations/record.get', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    }), env, workspace, { sessionId: 'session-a', binding: null });
    expect(missing.status).toBe(403);
    const mismatched = await handleCrmRuntimeRequest(new Request('http://office.internal/crm/v1/operations/record.get', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-office-session-id': 'session-b' }, body,
    }), env, workspace, { sessionId: 'session-a', binding: null });
    expect(mismatched.status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();

    const scoped = await handleCrmRuntimeRequest(new Request('http://office.internal/crm/v1/operations/record.get', {
      method: 'POST', headers: {
        'content-type': 'application/json', 'x-office-session-id': 'session-a',
        'x-crm-property-work-scope': JSON.stringify({ propertyId: 'hostile', targets: [] }),
      }, body,
    }), env, workspace, { sessionId: 'session-a', binding: {
      propertyId: 'property-a', instructionId: 'instruction-a',
    } });
    expect(scoped.status).toBe(200);
    expect(await scoped.json()).toEqual({ scope: JSON.stringify({
      propertyId: 'property-a', instructionId: 'instruction-a', targets: [{ kind: 'task', id: 'task-a' }],
    }) });

    const moved = await handleCrmRuntimeRequest(new Request('http://office.internal/crm/v1/operations/record.update', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-office-session-id': 'session-a' },
      body: JSON.stringify({ input: {
        kind: 'task', id: 'task-a', expectedRevision: 1,
        data: { linkedRecordKind: 'instruction', linkedRecordId: 'instruction-b' },
      } }),
    }), env, workspace, { sessionId: 'session-a', binding: {
      propertyId: 'property-a', instructionId: 'instruction-a',
    } });
    expect(moved.status).toBe(200);
    expect(await moved.json()).toEqual({ scope: JSON.stringify({
      propertyId: 'property-a', instructionId: 'instruction-a', targets: [
        { kind: 'task', id: 'task-a' }, { kind: 'instruction', id: 'instruction-b' },
      ],
    }) });
  });

  it('denies agency-wide CRM tools from a property-bound conversation', async () => {
    const fetch = vi.fn();
    const response = await handleCrmRuntimeRequest(new Request('http://office.internal/crm/v1/operations/person.search', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-office-session-id': 'session-a' },
      body: JSON.stringify({ input: { query: 'Another property client' } }),
    }), { CRM: { fetch } } as never, workspace, { sessionId: 'session-a', binding: {
      propertyId: 'property-a', instructionId: 'instruction-a',
    } });
    expect(response.status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects query strings and non-CRM runtime routes without invoking CRM', async () => {
    const fetch = vi.fn(); const env = { CRM: { fetch } } as never;
    expect((await handleCrmRuntimeRequest(new Request('http://office.internal/crm/v1/openapi.json?actor=other'), env, workspace)).status).toBe(404);
    expect((await handleCrmRuntimeRequest(new Request('http://office.internal/api/crm/operations/record.list', { method: 'POST' }), env, workspace)).status).toBe(404);
    expect((await handleCrmRuntimeRequest(new Request('http://office.internal/crm/v1/operations/proposal.inspect', { method: 'POST' }), env, workspace)).status).toBe(404);
    expect((await handleCrmRuntimeRequest(new Request('http://office.internal/crm/v1/operations/brochure.create', { method: 'POST', headers: { 'x-crm-human-confirmation': '1' } }), env, workspace)).status).toBe(404);
    for (const operation of ['demo.catalogue.import', 'monitoring.status', 'retention_hold.list', 'recovery.integration.status', 'recovery.integration.retry', 'recovery.integration.acknowledge_conflict', 'recovery.pitr.restore.propose', 'recovery.pitr.restore.confirm', 'recovery.pitr.undo.propose', 'recovery.pitr.undo.confirm', 'recovery.pitr.takeover.propose', 'recovery.pitr.takeover.confirm', 'recovery.pitr.status']) {
      expect((await handleCrmRuntimeRequest(new Request(`http://office.internal/crm/v1/operations/${operation}`, { method: 'POST' }), env, workspace)).status).toBe(404);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('degrades to a bounded 503 when the private CRM binding is unavailable', async () => {
    const env = {} as never;
    const response = await handleCrmRuntimeRequest(new Request('http://office.internal/crm/v1/openapi.json'), env, workspace);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'The CRM is not available in this Office environment.' });
  });

  it('binds catalogue manifests to an authorised administrator and explicit human action', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    db.raw.prepare("INSERT INTO crm_agencies(agency_id,enabled,release_scope) VALUES('org-a',1,'catalogue_demo')").run();
    const fetch = legacyFetch(async (request: Request) => Response.json({ result: {
      properties: 1, ber: 0, snapshotSha256: 'a'.repeat(64), reused: false,
    }, forwarded: { path: new URL(request.url).pathname, human: request.headers.get('x-crm-human-confirmation'),
      agency: request.headers.get('x-crm-agency-id'), body: await request.json() } }));
    (env as any).CRM = { fetch };
    const input = { version: 1, profile: 'recent_transactions_card_v1', source: 'https://coonan.com/recent-transactions/',
      snapshotSha256: 'a'.repeat(64), capturedAt: '2026-11-15T14:11:57Z', entries: [{ sourceId: '700001',
        sourceUrl: 'https://coonan.com/property/recent-card-1/', property: {}, ber: null }] };
    const response = await app.fetch(accountRequest('/api/crm/catalogue-manifests/sync', 'POST', { input }), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ forwarded: {
      path: '/crm/v1/operations/demo.catalogue.sync', human: '1', agency: 'org-a',
      body: { input, idempotencyKey: `dsh.catalogue.sync.${'a'.repeat(64)}` },
    } });
    db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();
    expect((await app.fetch(accountRequest('/api/crm/catalogue-manifests/sync', 'POST', { input }), env)).status).toBe(403);
    expect(businessCalls(fetch)).toHaveLength(1);
  });

  it('allows guarded catalogue replacement only for catalogue-demo scope', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    const approvedAt = '2026-11-10T10:00:00.000Z', approvedBy = 'release-owner';
    db.raw.prepare("INSERT INTO crm_agencies VALUES('org-a',1,'full',?,?)").run(approvedAt, approvedBy);
    recordFullApproval(db, approvedAt, approvedBy);
    const fetch = legacyFetch(async () => Response.json({})); (env as any).CRM = { fetch };
    const input = { version: 1, source: 'https://coonan.com/property-listings/', snapshotSha256: 'a'.repeat(64),
      capturedAt: '2026-11-15T14:11:57Z', entries: [{ sourceId: '700001',
        sourceUrl: 'https://coonan.com/property/active-card-1/', property: {}, ber: null }],
      expectedPreviousSnapshotSha256: 'b'.repeat(64), expectedPreviousProperties: 1, maximumRemovedProperties: 0 };
    const response = await app.fetch(accountRequest('/api/crm/catalogue-manifests/replace', 'POST', { input }), env);
    expect(response.status).toBe(403);
    expect(businessCalls(fetch)).toHaveLength(0);
  });

  it('inspects replacement agency use only for catalogue-demo owners and administrators without human confirmation', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    db.raw.prepare("INSERT INTO crm_agencies(agency_id,enabled,release_scope) VALUES('org-a',1,'catalogue_demo')").run();
    const result = { snapshotSha256: 'a'.repeat(64), activeProperties: 1, retainedProperties: 1,
      removedProperties: 0, adoptedRecentProperties: 0,
      conflicts: [{ propertyId: 'd9428888-122b-4b0d-9d17-631c3c8e086b', sourceId: '700001',
        disposition: 'retained', reasons: ['brochure'] }] };
    const fetch = legacyFetch(async (request: Request) => Response.json({ result,
      forwarded: { path: new URL(request.url).pathname, human: request.headers.get('x-crm-human-confirmation'),
        agency: request.headers.get('x-crm-agency-id'), body: await request.json() } }));
    (env as any).CRM = { fetch };
    const input = { version: 1, source: 'https://coonan.com/property-listings/', snapshotSha256: 'a'.repeat(64),
      capturedAt: '2026-11-15T14:11:57Z', entries: [{ sourceId: '700001',
        sourceUrl: 'https://coonan.com/property/active-card-1/', property: {}, ber: null }],
      expectedPreviousSnapshotSha256: 'b'.repeat(64), expectedPreviousProperties: 1, maximumRemovedProperties: 0 };
    const response = await app.fetch(accountRequest('/api/crm/catalogue-manifests/replace/usage', 'POST', { input }), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result, forwarded: {
      path: '/crm/v1/operations/demo.catalogue.replace.usage', human: null, agency: 'org-a', body: { input },
    } });
    db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();
    expect((await app.fetch(accountRequest('/api/crm/catalogue-manifests/replace/usage', 'POST', { input }), env)).status).toBe(403);
    expect(businessCalls(fetch)).toHaveLength(1);
  });

  it('binds public website configuration to an owner or administrator and explicit confirmation', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    db.raw.prepare("INSERT INTO crm_agencies(agency_id,enabled,release_scope) VALUES('org-a',1,'catalogue_demo')").run();
    const configuration = { name: 'Coonan Property', legalName: 'Coonan Property Limited', accent: '#006633',
      offices: [{ id: 'maynooth', name: 'Maynooth', address: 'Main Street, Maynooth', telephone: '01 628 6128' }],
      team: [{ id: 'public-team-will-coonan', name: 'Will Coonan', officeId: 'maynooth', telephone: '01 610 6053' }] };
    const fetch = legacyFetch(async (request: Request) => Response.json({ result: {
      siteId: 'coonan-public', configuration, configurationSha256: 'a'.repeat(64),
    }, forwarded: { path: new URL(request.url).pathname, human: request.headers.get('x-crm-human-confirmation'),
      agency: request.headers.get('x-crm-agency-id'), body: await request.json() } }));
    (env as any).CRM = { fetch };
    const loaded = await app.fetch(accountRequest('/api/crm/website-public-configuration'), env);
    expect(loaded.status).toBe(200);
    expect(await loaded.json()).toMatchObject({ forwarded: {
      path: '/crm/v1/operations/website.site.configuration.get', human: null, agency: 'org-a', body: { input: {} },
    } });
    const input = { siteId: 'coonan-public', configuration, expectedConfigurationSha256: 'a'.repeat(64) };
    const saved = await app.fetch(accountRequest('/api/crm/website-public-configuration', 'PUT', { confirmed: true, input }), env);
    expect(saved.status).toBe(200);
    const payload = await saved.json() as { forwarded: { path: string; human: string; body: { input: unknown; idempotencyKey: string } } };
    expect(payload.forwarded).toMatchObject({
      path: '/crm/v1/operations/website.site.configuration.set', human: '1', body: { input },
    });
    expect(payload.forwarded.body.idempotencyKey).toMatch(/^website-site-configuration:[a-f0-9]{64}$/u);
    expect((await app.fetch(accountRequest('/api/crm/website-public-configuration', 'PUT', { confirmed: false, input }), env)).status).toBe(400);
    const invalidTelephone = { ...input, configuration: { ...configuration,
      offices: [{ ...configuration.offices[0]!, telephone: 'Call reception' }] } };
    expect((await app.fetch(accountRequest('/api/crm/website-public-configuration', 'PUT', {
      confirmed: true, input: invalidTelephone,
    }), env)).status).toBe(400);
    const invalidTeamOffice = { ...input, configuration: { ...configuration,
      team: [{ ...configuration.team[0]!, officeId: 'private-membership-id' }] } };
    expect((await app.fetch(accountRequest('/api/crm/website-public-configuration', 'PUT', {
      confirmed: true, input: invalidTeamOffice,
    }), env)).status).toBe(400);
    const privateMembershipReference = { ...input, configuration: { ...configuration,
      team: [{ id: 'public-team-private-profile', name: 'Public profile', userId: 'private-membership-id' }] } };
    expect((await app.fetch(accountRequest('/api/crm/website-public-configuration', 'PUT', {
      confirmed: true, input: privateMembershipReference,
    }), env)).status).toBe(400);
    db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();
    expect((await app.fetch(accountRequest('/api/crm/website-public-configuration'), env)).status).toBe(403);
    expect(businessCalls(fetch)).toHaveLength(2);
  });

  it('validates extended public settings and resolves only the configured website origin', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    db.raw.prepare("INSERT INTO crm_agencies(agency_id,enabled,release_scope) VALUES('org-a',1,'catalogue_demo')").run();
    env.WEBSITE_PUBLIC_ORIGINS = JSON.stringify({ 'site-a': 'https://example.ie', 'site-b': 'https://other.example' });
    const configuration = { name: 'Agency', offices: [{ id: 'main', name: 'Main', address: 'Main Street',
      openingHours: { week: [{ day: 0, open: '09:00', close: '17:30' }], note: 'By appointment on Sundays' } }],
      socialLinks: [{ label: 'LinkedIn', url: 'https://example.ie/linkedin' }] };
    const fetch = legacyFetch(async () => Response.json({ result: {
      siteId: 'site-a', configuration, configurationSha256: 'a'.repeat(64),
    } }));
    env.CRM = { fetch } as unknown as Fetcher;
    const loaded = await app.fetch(accountRequest('/api/crm/website-public-configuration'), env);
    expect(await loaded.json()).toMatchObject({ result: { siteId: 'site-a', publicOrigin: 'https://example.ie' } });
    const input = { siteId: 'site-a', configuration, expectedConfigurationSha256: 'a'.repeat(64) };
    expect((await app.fetch(accountRequest('/api/crm/website-public-configuration', 'PUT', { confirmed: true, input }), env)).status).toBe(200);
    for (const invalidConfiguration of [
      { ...configuration, socialLinks: [{ label: 'Bad', url: 'https://user:password@example.ie' }] },
      { ...configuration, socialLinks: [{ label: 'Bad', url: 'http://example.ie' }] },
      { ...configuration, offices: [{ ...configuration.offices[0], openingHours: {
        week: [{ day: 0, open: '17:00', close: '09:00' }] } }] },
      { ...configuration, offices: [{ ...configuration.offices[0], openingHours: {
        week: [{ day: 0, open: '09:00', close: '17:00' }, { day: 0, open: '10:00', close: '18:00' }] } }] },
    ]) {
      expect((await app.fetch(accountRequest('/api/crm/website-public-configuration', 'PUT', {
        confirmed: true, input: { ...input, configuration: invalidConfiguration },
      }), env)).status).toBe(400);
    }
    for (const origin of ['https://user:pass@example.ie', 'https://example.ie/path', 'http://example.ie', 'ftp://example.ie']) {
      env.WEBSITE_PUBLIC_ORIGINS = JSON.stringify({ 'site-a': origin });
      const response = await app.fetch(accountRequest('/api/crm/website-public-configuration'), env);
      expect((await response.json() as { result: { publicOrigin?: string } }).result.publicOrigin).toBeUndefined();
    }
    env.WEBSITE_PUBLIC_ORIGINS = JSON.stringify({ 'site-b': 'https://other.example' });
    const otherSite = await app.fetch(accountRequest('/api/crm/website-public-configuration'), env);
    expect((await otherSite.json() as { result: { publicOrigin?: string } }).result.publicOrigin).toBeUndefined();
  });

  it('restricts website routing to an agency administrator and forwards confirmed revision-bound mutations', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    db.raw.prepare("INSERT INTO crm_agencies(agency_id,enabled,release_scope) VALUES('org-a',1,'catalogue_demo')").run();
    const fetch = legacyFetch(async (request: Request) => Response.json({ path: new URL(request.url).pathname,
      agency: request.headers.get('x-crm-agency-id'), human: request.headers.get('x-crm-human-confirmation'),
      body: await request.json() }));
    env.CRM = { fetch } as unknown as Fetcher;
    const response = await app.fetch(accountRequest('/api/crm/website-routing'), env);
    expect(await response.json()).toMatchObject({ path: '/crm/v1/operations/website.site.routing.get', agency: 'org-a', human: null, body: { input: {} } });
    const input = { siteId: 'site-a', expectedRevision: 0,
      assignees: { enquiry: 'alice', valuation_request: null, viewing_request: null } };
    const envelope = { confirmed: true, input, idempotencyKey: 'website-routing:test-123' };
    const saved = await app.fetch(accountRequest('/api/crm/website-routing', 'PUT', envelope), env);
    expect(await saved.json()).toMatchObject({ path: '/crm/v1/operations/website.site.routing.set', agency: 'org-a',
      human: '1', body: { input, idempotencyKey: envelope.idempotencyKey } });
    expect((await app.fetch(accountRequest('/api/crm/website-routing', 'PUT', { ...envelope, confirmed: false }), env)).status).toBe(400);
    const forged = accountRequest('/api/crm/website-routing', 'PUT', envelope);
    forged.headers.set('origin', 'https://attacker.example');
    expect((await app.fetch(forged, env)).status).toBe(403);
    db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();
    expect((await app.fetch(accountRequest('/api/crm/website-routing'), env)).status).toBe(403);
    expect((await app.fetch(accountRequest('/api/crm/website-routing', 'PUT', envelope), env)).status).toBe(403);
    expect(businessCalls(fetch)).toHaveLength(2);
  });

  it('publishes an exact viewing only through an owner or administrator human action', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    const approvedAt = '2026-11-10T10:00:00.000Z', approvedBy = 'release-owner';
    db.raw.prepare("INSERT INTO crm_agencies VALUES('org-a',1,'full',?,?)").run(approvedAt, approvedBy);
    recordFullApproval(db, approvedAt, approvedBy);
    const fetch = legacyFetch(async (request: Request) => Response.json({ path: new URL(request.url).pathname,
      human: request.headers.get('x-crm-human-confirmation'), body: await request.json() }));
    (env as any).CRM = { fetch };
    const envelope = { input: { id: 'viewing-1', expectedRevision: 4, published: true, confirmedOpenToPublic: true },
      idempotencyKey: 'viewing-publication-1' };
    const response = await app.fetch(accountRequest('/api/crm/viewings/viewing-1/publication', 'POST', envelope), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ path: '/crm/v1/operations/viewing.publication.set', human: '1', body: envelope });
    expect((await app.fetch(accountRequest('/api/crm/viewings/viewing-1/publication', 'POST', {
      input: { id: 'viewing-1', expectedRevision: 4, published: true }, idempotencyKey: 'viewing-publication-2',
    }), env)).status).toBe(400);
    expect(businessCalls(fetch)).toHaveLength(1);
  });

  it('maps authenticated account routes to the private CRM contract and marks direct human actions', async () => {
    const { env } = await environment();
    const fetch = vi.fn(async (request: Request) => Response.json({ path: new URL(request.url).pathname, human: request.headers.get('x-crm-human-confirmation'), agency: request.headers.get('x-crm-agency-id'), user: request.headers.get('x-crm-user-id') }, {
      headers: { 'server-timing': 'crm_service_route;dur=12.3, private;desc="secret", crm_operation;dur=4.5' },
    }));
    (env as any).CRM = { fetch };
    const schema = await app.fetch(accountRequest('/api/crm/openapi.json'), env);
    expect(schema.headers.get('x-office-organisation')).toBe('org-a');
    expect(await schema.json()).toEqual({ path: '/crm/v1/openapi.json', human: null, agency: 'org-a', user: 'alice' });
    const proposal = await app.fetch(accountRequest('/api/crm/operations/proposal.list', 'POST', { input: {} }), env);
    expect(proposal.headers.get('server-timing')).toMatch(
      /^crm_auth;dur=\d+\.\d, crm_auth_attempts;desc="1", crm_binding;dur=\d+\.\d, total;dur=\d+\.\d, crm_service_route;dur=12\.3, crm_operation;dur=4\.5$/u,
    );
    expect(await proposal.json()).toEqual({ path: '/crm/v1/operations/proposal.list', human: '1', agency: 'org-a', user: 'alice' });
    const callsBeforePropertyGuard = fetch.mock.calls.length;
    for (const operation of [
      'property.marketing.list', 'property.marketing.review', 'property.marketing.suggest', 'property.marketing.import',
      'property.catalogue.review', 'property.catalogue.ber.review', 'property.catalogue.instruction.marketing.approve',
      'ber.review', 'instruction.marketing.approve',
    ]) {
      const blocked = await app.fetch(accountRequest(`/api/crm/operations/${operation}`, 'POST', { input: {} }), env);
      expect(blocked.status).toBe(403);
      expect(await blocked.json()).toEqual({ error: 'Use the property workflow for this operation.' });
    }
    for (const operation of ['website.site.configuration.get', 'website.site.configuration.set']) {
      const blocked = await app.fetch(accountRequest(`/api/crm/operations/${operation}`, 'POST', { input: {} }), env);
      expect(blocked.status).toBe(403);
      expect(await blocked.json()).toEqual({ error: 'Use the website details workflow for this operation.' });
    }
    expect(fetch).toHaveBeenCalledTimes(callsBeforePropertyGuard);
    for (const operation of ['property.archive', 'person.archive', 'demo.catalogue.import', 'property.catalogue.edit', 'property.catalogue.assist', 'monitoring.status', 'retention_hold.list', 'ledger.reconciliation.create', 'recovery.integration.status', 'recovery.integration.retry', 'recovery.integration.acknowledge_conflict', 'recovery.pitr.restore.propose', 'recovery.pitr.restore.confirm', 'recovery.pitr.undo.propose', 'recovery.pitr.undo.confirm', 'recovery.pitr.takeover.propose', 'recovery.pitr.takeover.confirm', 'recovery.pitr.status']) {
      const response = await app.fetch(accountRequest(`/api/crm/operations/${operation}`, 'POST', { input: {} }), env);
      expect((await response.json() as { human: string }).human).toBe('1');
    }
  });

  it('forwards formal valuation and prospect mutations only through the direct staff surface', async () => {
    const { env } = await environment();
    const fetch = vi.fn(async (request: Request) => Response.json({
      operation: new URL(request.url).pathname,
      human: request.headers.get('x-crm-human-confirmation'),
    }));
    (env as any).CRM = { fetch };
    for (const operation of ['prospect.save', 'prospect.convert', 'valuation.version.submit', 'valuation.version.review', 'valuation.version.issue']) {
      const path = `/crm/v1/operations/${operation}`;
      const response = await app.fetch(accountRequest(`/api/crm/operations/${operation}`, 'POST', { input: {} }), env);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ operation: path, human: '1' });
      const attemptedToolCall = new Request(`http://office.internal${path}`, { method: 'POST', headers: { 'x-crm-human-confirmation': '1' } });
      expect((await handleCrmRuntimeRequest(attemptedToolCall, env, workspace)).status).toBe(404);
    }
  });

  it('binds catalogue manifests to an authorised administrator, agency and explicit human action', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    db.raw.prepare("INSERT INTO crm_agencies(agency_id,enabled,release_scope) VALUES('org-a',1,'catalogue_demo')").run();
    const fetch = vi.fn(async (request: Request) => isAccess(request) ? unsupportedAccess() : Response.json({ result: {
      properties: 1, ber: 0, snapshotSha256: 'a'.repeat(64), reused: false,
    }, forwarded: {
      path: new URL(request.url).pathname,
      human: request.headers.get('x-crm-human-confirmation'),
      agency: request.headers.get('x-crm-agency-id'),
      user: request.headers.get('x-crm-user-id'),
      body: await request.json(),
    } }));
    (env as any).CRM = { fetch };
    const input = { version: 1, profile: 'recent_transactions_card_v1',
      source: 'https://coonan.com/recent-transactions/', snapshotSha256: 'a'.repeat(64),
      capturedAt: '2026-11-15T14:11:57Z', entries: [{ sourceId: '700001',
        sourceUrl: 'https://coonan.com/property/recent-card-1/', property: {}, ber: null }] };
    const response = await app.fetch(accountRequest('/api/crm/catalogue-manifests/sync', 'POST', { input }), env);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-office-organisation')).toBe('org-a');
    expect(await response.json()).toEqual({
      result: { properties: 1, ber: 0, snapshotSha256: 'a'.repeat(64), reused: false },
      forwarded: { path: '/crm/v1/operations/demo.catalogue.sync', human: '1', agency: 'org-a', user: 'alice',
        body: { input, idempotencyKey: `dsh.catalogue.sync.${'a'.repeat(64)}` } },
    });

    db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();
    const denied = await app.fetch(accountRequest('/api/crm/catalogue-manifests/sync', 'POST', { input }), env);
    expect(denied.status).toBe(403);
    expect(businessCalls(fetch)).toHaveLength(1);
  });

  it('allows guarded replacement only for the catalogue demo scope', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    db.raw.prepare("INSERT INTO crm_agencies(agency_id,enabled,release_scope) VALUES('org-a',1,'full')").run();
    const fetch = vi.fn(async (request: Request) => {
      if (isAccess(request)) return unsupportedAccess();
      throw new Error('A catalogue replacement must not reach CRM for full scope');
    });
    (env as any).CRM = { fetch };
    const input = { version: 1, source: 'https://coonan.com/property-listings/',
      snapshotSha256: 'a'.repeat(64), capturedAt: '2026-11-15T14:11:57Z',
      entries: [{ sourceId: '700001', sourceUrl: 'https://coonan.com/property/active-card-1/', property: {}, ber: null }],
      expectedPreviousSnapshotSha256: 'b'.repeat(64), expectedPreviousProperties: 1, maximumRemovedProperties: 0 };
    const response = await app.fetch(accountRequest('/api/crm/catalogue-manifests/replace', 'POST', { input }), env);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Catalogue replacement is available only in the catalogue demo workspace.' });
    expect(businessCalls(fetch)).toHaveLength(0);
  });

  it('publishes an exact viewing only through an owner or administrator human action', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    const approvedAt = '2026-11-10T10:00:00.000Z', approvedBy = 'release-owner';
    db.raw.prepare("INSERT INTO crm_agencies VALUES('org-a',1,'full',?,?)").run(approvedAt, approvedBy);
    recordFullApproval(db, approvedAt, approvedBy);
    const fetch = vi.fn(async (request: Request) => isAccess(request) ? unsupportedAccess() : Response.json({
      path: new URL(request.url).pathname,
      human: request.headers.get('x-crm-human-confirmation'),
      agency: request.headers.get('x-crm-agency-id'),
      body: await request.json(),
    }));
    (env as any).CRM = { fetch };
    const envelope = { input: { id: 'viewing-1', expectedRevision: 4, published: true, confirmedOpenToPublic: true },
      idempotencyKey: 'viewing-publication-1' };
    const response = await app.fetch(accountRequest('/api/crm/viewings/viewing-1/publication', 'POST', envelope), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ path: '/crm/v1/operations/viewing.publication.set', human: '1',
      agency: 'org-a', body: envelope });
    const missingConfirmation = await app.fetch(accountRequest('/api/crm/viewings/viewing-1/publication', 'POST', {
      input: { id: 'viewing-1', expectedRevision: 4, published: true }, idempotencyKey: 'viewing-publication-2',
    }), env);
    expect(missingConfirmation.status).toBe(400);
    const unpublish = { input: { id: 'viewing-1', expectedRevision: 5, published: false },
      idempotencyKey: 'viewing-publication-3' };
    const unpublished = await app.fetch(accountRequest('/api/crm/viewings/viewing-1/publication', 'POST', unpublish), env);
    expect(unpublished.status).toBe(200);
    expect(await unpublished.json()).toMatchObject({ body: unpublish, human: '1', agency: 'org-a' });
    const invalidUnpublish = await app.fetch(accountRequest('/api/crm/viewings/viewing-1/publication', 'POST', {
      input: { ...unpublish.input, confirmedOpenToPublic: true }, idempotencyKey: 'viewing-publication-4',
    }), env);
    expect(invalidUnpublish.status).toBe(400);
    const mismatch = await app.fetch(accountRequest('/api/crm/viewings/viewing-2/publication', 'POST', envelope), env);
    expect(mismatch.status).toBe(400);
    expect(businessCalls(fetch)).toHaveLength(2);
    db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();
    const denied = await app.fetch(accountRequest('/api/crm/viewings/viewing-1/publication', 'POST', envelope), env);
    expect(denied.status).toBe(403);
    expect(businessCalls(fetch)).toHaveLength(2);
  });

  it('binds explicit property review actions to exact URL records and current revisions', async () => {
    const { env } = await environment();
    const fetch = vi.fn(async (request: Request) => Response.json({
      path: new URL(request.url).pathname,
      human: request.headers.get('x-crm-human-confirmation'),
      agency: request.headers.get('x-crm-agency-id'),
      user: request.headers.get('x-crm-user-id'),
      body: await request.json(),
    }));
    (env as any).CRM = { fetch };
    const send = (path: string, input: unknown, key: string) => app.fetch(accountRequest(path, 'POST', {
      input, idempotencyKey: key,
    }), env);

    const property = await send('/api/crm/properties/property-42/marketing-review', {
      id: 'property-42', expectedRevision: 3, instructionId: 'instruction-7', expectedInstructionRevision: 5,
    }, 'review-property-42');
    expect(await property.json()).toEqual({
      path: '/crm/v1/operations/property.catalogue.review', human: '1', agency: 'org-a', user: 'alice',
      body: { input: {
        id: 'property-42', expectedRevision: 3, instructionId: 'instruction-7', expectedInstructionRevision: 5,
      }, idempotencyKey: 'review-property-42' },
    });

    const ber = await send('/api/crm/properties/property-42/bers/ber-9/review', {
      propertyId: 'property-42', expectedPropertyRevision: 4, id: 'ber-9', expectedRevision: 2,
    }, 'review-ber-9');
    expect(await ber.json()).toMatchObject({
      path: '/crm/v1/operations/property.catalogue.ber.review', human: '1',
    });

    const instruction = await send('/api/crm/properties/property-42/instructions/instruction-7/marketing-approval', {
      propertyId: 'property-42', expectedPropertyRevision: 4, id: 'instruction-7', expectedRevision: 5,
    }, 'approve-instruction-7');
    expect(await instruction.json()).toMatchObject({
      path: '/crm/v1/operations/property.catalogue.instruction.marketing.approve', human: '1',
    });

    const beforeMismatch = fetch.mock.calls.length;
    expect((await send('/api/crm/properties/property-42/marketing-review', {
      id: 'property-other', expectedRevision: 3, instructionId: 'instruction-7', expectedInstructionRevision: 5,
    }, 'review-property-mismatch')).status).toBe(400);
    expect((await send('/api/crm/properties/property-42/bers/ber-9/review', {
      propertyId: 'property-42', expectedPropertyRevision: 4, id: 'ber-other', expectedRevision: 2,
    }, 'review-ber-mismatch')).status).toBe(400);
    expect((await send('/api/crm/properties/property-42/instructions/instruction-7/marketing-approval', {
      propertyId: 'property-other', expectedPropertyRevision: 4, id: 'instruction-7', expectedRevision: 5,
    }, 'approve-instruction-mismatch')).status).toBe(400);
    expect(fetch).toHaveBeenCalledTimes(beforeMismatch);
  });

  it('serves an inline A4 draft in a catalogue-only workspace without a style approval', async () => {
    const { env, db } = await environment();
    releaseDirectory(db);
    db.raw.prepare("INSERT INTO crm_agencies(agency_id,enabled,release_scope) VALUES('org-a',1,'catalogue_demo')").run();
    const fetch = vi.fn(async (request: Request) => {
      if (isAccess(request)) return unsupportedAccess();
      expect(new URL(request.url).pathname).toBe('/crm/v1/operations/property.catalogue.get');
      expect(request.headers.get('x-crm-agency-id')).toBe('org-a');
      expect(request.headers.get('x-crm-user-id')).toBe('alice');
      expect(await request.json()).toEqual({ input: { id: 'property-42', includeEditor: true } });
      return Response.json({ result: { property: {
        id: 'property-42', title: 'Lios Mór', address: 'Kildare', priceDisplay: '€495,000',
        sourceMedia: [{ kind: 'photo', url: 'https://coonan.com/wp-content/uploads/2026/01/house.jpg', includeInBrochure: false }],
      } } });
    });
    (env as any).CRM = { fetch };
    (env as any).FILES = { get: vi.fn(async () => null) };
    const path = '/api/crm/properties/property-42/draft-pdf';
    expect((await app.fetch(new Request('https://office.example.com' + path), env)).status).toBe(401);
    expect((await app.fetch(accountRequest(path + '?workspace=org-b'), env)).status).toBe(409);
    expect(fetch).not.toHaveBeenCalled();

    const style = { name: 'Coonan Property', colour: '#04642f', logo: null };
    const saved = await app.fetch(accountRequest('/api/crm/brochure-style', 'PUT', { revision: 0, style }), env);
    expect(saved.status).toBe(200);
    const response = await app.fetch(accountRequest(path + '?workspace=org-a&style=simple'), env);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/pdf');
    expect(response.headers.get('content-disposition')).toMatch(/^inline; filename=".*-draft\.pdf"$/u);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const pdf = await PDFDocument.load(await response.arrayBuffer());
    expect(pdf.getTitle()).toBe('Lios Mór');
    expect(pdf.getAuthor()).toBe('Coonan Property');
    expect(pdf.getPages().map(page => [page.getWidth(), page.getHeight()])).toEqual([PageSizes.A4]);
    expect(businessCalls(fetch)).toHaveLength(1);
  });

  it('requires the draft projection to match the requested instruction', async () => {
    const { env, db } = await environment();
    releaseDirectory(db);
    db.raw.prepare("INSERT INTO crm_agencies(agency_id,enabled,release_scope) VALUES('org-a',1,'catalogue_demo')").run();
    const fetch = vi.fn(async (request: Request) => {
      expect(await request.json()).toEqual({ input: { id: 'property-42', includeEditor: true, instructionId: 'instruction-1' } });
      return Response.json({ result: { property: {
        id: 'property-42', title: 'Example', address: 'Kildare', priceDisplay: '€495,000',
        editor: { instruction: { id: 'instruction-2' } },
      } } });
    });
    (env as any).CRM = { fetch };
    const response = await app.fetch(accountRequest('/api/crm/properties/property-42/draft-pdf?workspace=org-a&instructionId=instruction-1'), env);
    expect(response.status).toBe(502);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('renders structured editorial copy with only selected scoped photos and supplemental artwork', async () => {
    const { env, db } = await environment();
    releaseDirectory(db);
    db.raw.prepare("INSERT INTO crm_agencies(agency_id,enabled,release_scope) VALUES('org-a',1,'catalogue_demo')").run();
    const cover = 'https://mediaserver.4pm.ie/924295/l/cover.jpg';
    const room = 'https://mediaserver.4pm.ie/924295/l/room.jpg';
    const unselected = 'https://mediaserver.4pm.ie/924295/l/unselected.jpg';
    const ineligible = 'https://mediaserver.4pm.ie/924295/l/ineligible.jpg';
    const richCopy = [
      '• A handsome four-bedroom home in a mature setting',
      '• Generous, light-filled accommodation over three floors',
      'Guide Price', '€925,000', 'Type of Transaction', 'Private Treaty',
      'Accommodation:',
      'Entrance Hallway 3.36m x 2.42m', 'Tiled floor with fitted storage and garden access.',
      'Living Room 5.35m x 5.46m', 'Oak floor, bay window and feature fireplace.',
      'Garden', 'Private south-facing gardens with a timber deck.',
      'Additional Information:', 'Built c. 2006', 'Fibre broadband',
      'BER', 'B2', 'Viewing', 'By appointment only.', 'Eircode: W23 C3X9',
      'Contact Information', 'Mick Wright', '01 628 6128',
    ].join('\n');
    const crmFetch = vi.fn(async (request: Request) => isAccess(request) ? unsupportedAccess() : Response.json({ result: { property: {
      id: 'property-42', title: '82 Leinster Wood, Carton Demesne', address: 'Maynooth, Co. Kildare',
      category: 'residential', marketingType: 'sale', bedrooms: 4, bathrooms: 4,
      buildingAreaSquareMetres: 187, landAreaSquareMetres: 1214,
      editor: { description: richCopy, saleMethod: 'private_treaty', address: { postalCode: 'W23 C3X9' } },
      sourceMedia: [
        { kind: 'photo', url: cover, includeInBrochure: true, roomLabel: 'Exterior' },
        { kind: 'photo', url: room, includeInBrochure: true, roomLabel: 'Living room' },
        { kind: 'photo', url: unselected, includeInBrochure: false },
        { kind: 'photo', url: ineligible, includeInBrochure: true, brochureEligible: false },
      ],
    } } }));
    (env as any).CRM = { fetch: crmFetch };
    const prefix = 'crm-brochure-artwork/org-a/property-42/';
    const artwork = { photos: [{ url: room, section: 'Accommodation' }], floorPlan: true, map: true };
    const filesGet = vi.fn(async (key: string) => {
      if (key === prefix + 'artwork.json') return { size: JSON.stringify(artwork).length, json: async () => artwork };
      if (key === prefix + 'floor-plan.jpg' || key === prefix + 'map.jpg') return {
        size: brochureJpeg.length,
        arrayBuffer: async () => brochureJpeg.buffer.slice(brochureJpeg.byteOffset, brochureJpeg.byteOffset + brochureJpeg.byteLength),
      };
      return null;
    });
    (env as any).FILES = { get: filesGet };
    env.ASSETS = { fetch: async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (!/^\/crm-brochure-fonts\/SourceSans3-(?:Regular|Semibold)\.ttf$/u.test(path)) return new Response(null, { status: 404 });
      return new Response(readFileSync('apps/frontend/public' + path));
    } } as Fetcher;
    const photoFetch = vi.fn<typeof fetch>(async () => new Response(brochureJpeg, {
      headers: { 'content-type': 'image/jpeg', 'content-length': String(brochureJpeg.length) },
    }));
    vi.stubGlobal('fetch', photoFetch);
    let response: Response;
    try {
      response = await app.fetch(accountRequest('/api/crm/properties/property-42/draft-pdf?workspace=org-a'), env);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(response.status).toBe(200);
    const pdf = await PDFDocument.load(await response.arrayBuffer());
    expect(pdf.getPages()).toHaveLength(5);
    expect(pdf.getPages().map(page => [page.getWidth(), page.getHeight()])).toEqual(Array(5).fill(PageSizes.A4));
    const embeddedFonts = pdf.context.enumerateIndirectObjects().flatMap(([, object]) =>
      object instanceof PDFDict ? [object.get(PDFName.of('BaseFont'))?.toString()] : []);
    expect(embeddedFonts.some(name => name?.includes('SourceSans3-Regular'))).toBe(true);
    expect(embeddedFonts.some(name => name?.includes('SourceSans3-Semibold'))).toBe(true);
    expect(businessCalls(crmFetch)).toHaveLength(1);
    expect(photoFetch.mock.calls.map(([url]) => url)).toEqual([cover, room]);
    expect(photoFetch.mock.calls.every(([, init]) => init?.redirect === 'manual')).toBe(true);
    expect(filesGet.mock.calls.map(([key]) => key).sort()).toEqual([
      prefix + 'artwork.json', prefix + 'floor-plan.jpg', prefix + 'map.jpg',
      'crm-brochure-fonts/org-a/regular.otf', 'crm-brochure-fonts/org-a/semibold.otf',
    ].sort());
  });

  it('lets only a workspace owner save the current brochure style and rejects stale writes', async () => {
    const { env, db } = await environment();
    releaseDirectory(db);
    db.raw.prepare("INSERT INTO crm_agencies(agency_id,enabled,release_scope) VALUES('org-a',1,'catalogue_demo'),('org-b',1,'catalogue_demo')").run();
    (env as any).CRM = { fetch: vi.fn(async () => unsupportedAccess()) };
    const path = '/api/crm/brochure-style';
    const style = { name: 'Coonan Property', colour: '#1d6434', priceColour: '#00adef', textColour: '#656263', logo: null };
    const load = (user = 'alice') => app.fetch(accountRequest(path, 'GET', undefined, user), env);
    const save = (revision: number, replacement = style) => app.fetch(accountRequest(path, 'PUT', { revision, style: replacement }), env);
    expect(await (await load()).json()).toEqual({ revision: 0, style: { name: 'Organisation A', colour: '#295442', logo: null } });
    expect((await save(2)).status).toBe(409);
    expect(await (await save(0)).json()).toEqual({ revision: 1, style });
    expect((await save(0)).status).toBe(409);
    expect(await (await save(1, { ...style, colour: '#224466' })).json()).toEqual({ revision: 2, style: { ...style, colour: '#224466' } });
    expect(await (await load('bob')).json()).toEqual({ revision: 0, style: { name: 'Organisation B', colour: '#295442', logo: null } });
    db.raw.prepare("UPDATE memberships SET role='admin' WHERE user_id='alice' AND organisation_id='org-a'").run();
    expect((await load()).status).toBe(403);
    expect((await save(2)).status).toBe(403);
  });

  it('requires separately consented calendar-write scope before releasing a vault token', async () => {
    const { env, db, grants } = await environment();
    db.raw.prepare(`INSERT INTO connections(id,organisation_id,user_id,provider,subject,email,scopes,status,generation,created_at,updated_at)
      VALUES('connection-a','org-a','alice','google','subject','alice@example.com',?,'connected',1,?,?)`)
      .run(JSON.stringify([googleConsentMarker, 'https://www.googleapis.com/auth/calendar.events.readonly']), now(), now());
    const bridge = new CrmOfficeBridge(undefined as never, env);
    const call = () => bridge.fetch(new Request('https://dsh.internal/crm/provider-access', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agencyId: 'org-a', userId: 'alice', connectionId: 'connection-a', provider: 'google', generation: 1, capability: 'calendar.write' }) }));
    expect((await call()).status).toBe(403); expect(grants.access).not.toHaveBeenCalled();
    db.raw.prepare('UPDATE connections SET scopes=? WHERE id=?').run(JSON.stringify([googleConsentMarker, 'https://www.googleapis.com/auth/calendar.events']), 'connection-a');
    const validate = (provider: 'google'|'microsoft') => bridge.fetch(new Request('https://dsh.internal/crm/provider-validation', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      agencyId: 'org-a', userId: 'alice', connectionId: 'connection-a', provider, generation: 1, capabilities: ['calendar.read', 'calendar.write'],
    }) }));
    const staged = await validate('google'); expect(staged.status).toBe(200);
    expect(await staged.json()).toEqual({ provider: 'google', generation: 1, capabilities: ['calendar.read', 'calendar.write'] });
    expect(grants.access).not.toHaveBeenCalled();
    expect((await validate('microsoft')).status).toBe(403);
    const allowed = await call(); expect(allowed.status).toBe(200); expect(await allowed.json()).toMatchObject({ accessToken: 'test-provider-token', provider: 'google', generation: 1 });
  });

  it.each([
    ['an owner is revoked', "UPDATE memberships SET status='inactive' WHERE organisation_id='org-a' AND user_id='alice'", 403],
    ['the connection generation changes', "UPDATE connections SET generation=2 WHERE id='connection-a'", 409],
  ] as const)('does not release a provider token after %s during vault access', async (_description, mutation, expectedStatus) => {
    const { env, db, grants } = await environment();
    db.raw.prepare(`INSERT INTO connections(id,organisation_id,user_id,provider,subject,email,scopes,status,generation,created_at,updated_at)
      VALUES('connection-a','org-a','alice','google','subject','alice@example.com',?,'connected',1,?,?)`)
      .run(JSON.stringify([googleConsentMarker, 'https://www.googleapis.com/auth/calendar.events']), now(), now());
    let enterAccess!: () => void, releaseAccess!: () => void;
    const accessStarted = new Promise<void>(resolve => { enterAccess = resolve; });
    const accessGate = new Promise<void>(resolve => { releaseAccess = resolve; });
    grants.access.mockImplementationOnce(async () => {
      enterAccess();
      await accessGate;
      return 'must-not-be-released';
    });
    const bridge = new CrmOfficeBridge(undefined as never, env);
    const pending = bridge.fetch(new Request('https://dsh.internal/crm/provider-access', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agencyId: 'org-a', userId: 'alice', connectionId: 'connection-a', provider: 'google', generation: 1, capability: 'calendar.write' }),
    }));
    await accessStarted;
    db.raw.prepare(mutation).run();
    releaseAccess();
    const response = await pending;
    expect(response.status).toBe(expectedStatus);
    expect(await response.text()).not.toContain('must-not-be-released');
  });

  it('bounds private provider credential requests before parsing them', async () => {
    const { env, grants } = await environment();
    const bridge = new CrmOfficeBridge(undefined as never, env);
    for (const [path, request] of [
      ['provider-access', { capability: 'calendar.read' }],
      ['provider-validation', { capabilities: ['calendar.read'] }],
    ] as const) {
      const input = JSON.stringify({
        agencyId: 'org-a', userId: 'alice', connectionId: 'connection-a', provider: 'google', generation: 1, ...request,
      });
      const response = await bridge.fetch(new Request(`https://dsh.internal/crm/${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: input + ' '.repeat(16 * 1024),
      }));
      expect(response.status).toBe(400);
    }
    expect(grants.access).not.toHaveBeenCalled();
  });

  it('accepts score-only private ranking and rejects repeated model results', async () => {
    const { env } = await environment();
    const score = { propertyId: 'property-a', score: 0.75 };
    const model = (ranks: unknown) => Response.json({ content: [{ type: 'text', text: JSON.stringify({ ranks }) }] });
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(model([score])).mockResolvedValueOnce(model([score, score]));
    vi.stubGlobal('fetch', fetch);
    try {
      const bridge = new CrmOfficeBridge(undefined as never, env);
      const send = (query = '') => bridge.fetch(new Request('https://dsh.internal/crm-ai/v1/match-rank' + query, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' },
        body: JSON.stringify({ requirement: { preferences: ['garden'] }, candidates: [{ propertyId: 'property-a', features: ['garden'] }] }),
      }));
      const ranked = await send();
      expect(ranked.status).toBe(200);
      expect(await ranked.json()).toEqual({ modelVersion: env.DEEPSEEK_MODEL, ranks: [{ ...score, tradeOffs: [] }] });
      expect((await send()).status).toBe(422);
      expect((await send('?agency=other')).status).toBe(404);
      const modelInput = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
      expect(modelInput).not.toHaveProperty('tools');
      expect(JSON.parse(modelInput.messages[0].content).output.ranks[0]).not.toHaveProperty('tradeOffs');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects oversized and invalid UTF-8 model responses on private CRM AI routes', async () => {
    const { env } = await environment();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('x'.repeat(1024 * 1024 + 1)))
      .mockResolvedValueOnce(new Response(Uint8Array.of(0xff)));
    vi.stubGlobal('fetch', fetch);
    try {
      const bridge = new CrmOfficeBridge(undefined as never, env);
      const send = (path: string, body: unknown) => bridge.fetch(new Request(`https://dsh.internal${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' }, body: JSON.stringify(body),
      }));
      expect((await send('/crm-ai/v1/match-rank', {
        requirement: { preferences: ['garden'] }, candidates: [{ propertyId: 'property-a', features: ['garden'] }],
      })).status).toBe(422);
      expect((await send('/crm-ai/v1/property-listing-assist', {
        mode: 'consistency', facts: { title: 'Home', address: 'Naas', category: 'residential', subtype: null,
          bedrooms: null, bathrooms: null, buildingAreaSquareMetres: null, landAreaSquareMetres: null,
          priceDisplay: null, marketingType: null, status: null, saleMethod: null },
        sections: [{ id: 'overview', heading: 'Overview', text: 'A home.' }],
      })).status).toBe(422);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); }
  });

  it('reviews bounded property prose through the private tool-free model route', async () => {
    const { env } = await environment();
    const model = (value: unknown) => Response.json({ content: [{ type: 'text', text: JSON.stringify(value) }] });
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(model({ suggestion: 'A bright, well-proportioned home.', issues: [] }))
      .mockResolvedValueOnce(model({ suggestion: 'Unexpected prose', issues: [] }));
    vi.stubGlobal('fetch', fetch);
    try {
      const bridge = new CrmOfficeBridge(undefined as never, env);
      const body = {
        mode: 'polish',
        facts: {
          title: '7 Main Street', address: '7 Main Street, Naas', category: 'residential', subtype: 'House',
          bedrooms: 3, bathrooms: 2, buildingAreaSquareMetres: 120, landAreaSquareMetres: null,
          priceDisplay: '€450,000', marketingType: 'sale', status: 'marketing', saleMethod: 'private_treaty',
        },
        sections: [{ id: 'overview', heading: 'Overview', text: 'A nice home.' }], targetId: 'overview',
      };
      const send = (value: unknown, query = '') => bridge.fetch(new Request('https://dsh.internal/crm-ai/v1/property-listing-assist' + query, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' }, body: JSON.stringify(value),
      }));
      const polished = await send(body);
      expect(polished.status).toBe(200);
      expect(await polished.json()).toEqual({ suggestion: 'A bright, well-proportioned home.', issues: [] });
      const modelRequest = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
      expect(modelRequest).not.toHaveProperty('tools');
      expect(modelRequest.system).toMatch(/British English.*Do not invent/is);
      expect(JSON.parse(modelRequest.messages[0].content).input).toEqual(body);

      expect((await send({ ...body, mode: 'consistency', targetId: undefined, sections: [{ ...body.sections[0], text: 'x'.repeat(12_001) }] })).status).toBe(422);
      expect((await send({ ...body, mode: 'consistency', targetId: undefined })).status).toBe(422);
      expect((await send(body, '?agency=other')).status).toBe(404);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { description: 'renders the immutable CRM snapshot without creating a second legacy property master', revokeDuringWrite: false },
    { description: 'discards rendered files if the requester is revoked during output staging', revokeDuringWrite: true },
  ])('$description', async ({ revokeDuringWrite }) => {
    const { env, db } = await environment(), objects = new Map<string, Uint8Array>();
    const runCrm = vi.fn(async () => ({ result: { content: {}, issues: [] }, files: await validRendererFiles() }));
    const cancel = vi.fn(async () => {});
    installEstateOutputMocks(env, objects, runCrm, cancel, () => {
      if (revokeDuringWrite && objects.size === 1) {
        db.raw.prepare("UPDATE memberships SET status='revoked' WHERE organisation_id='org-a' AND user_id='alice'").run();
      }
    });
    db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,?,?,?)').run('org-a', 1, now(), 'alice');
    db.raw.prepare(`INSERT INTO estate_brand_versions(id,organisation_id,version,revision,status,specification_json,created_by,created_at)
      VALUES('brand-a','org-a',1,2,'active',?,'alice',?)`).run(JSON.stringify(approvedBrandSpecification), now());
    const brand = { id: 'brand-a', version: 1, revision: 2, status: 'active', specification: approvedBrandSpecification,
      digest: createHash('sha256').update(JSON.stringify(approvedBrandSpecification)).digest('hex') };
    const cataloguePhotoUrls = ['https://mediaserver.4pm.ie/925934/l/second.jpg', 'https://mediaserver.4pm.ie/925934/l/first.jpg'];
    const baseInput = brochureRenderInput('brochure-a', 4);
    const input = { ...baseInput, marketing: { ...baseInput.marketing,
      ...(!revokeDuringWrite ? { cataloguePhotoUrls } : {}),
    } };
    const pending: Promise<unknown>[] = [];
    const bridge = new CrmEstateBridge({ waitUntil: (task: Promise<unknown>) => pending.push(task) } as never, env);
    const request = (body: unknown) => new Request('https://dsh.internal/crm/brochures/render', { method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' }, body: JSON.stringify(body) });
    const fetchPhoto = vi.fn(async (_url: string, _init?: RequestInit) => new Response(Uint8Array.of(255, 216, 255, 217), { headers: { 'content-type': 'image/jpeg' } }));
    vi.stubGlobal('fetch', fetchPhoto);
    let response: Response;
    try {
      const invalid = { ...input, marketing: { ...input.marketing, cataloguePhotoUrls: ['https://private.example/photo.jpg'] } };
      expect((await bridge.fetch(request(invalid))).status).toBe(400);
      const internalFacts = { ...input, marketing: { ...input.marketing, property: { ...input.marketing.property,
        facts: { ...input.marketing.property.facts, internalReference: 'not part of a render request' },
      } } };
      expect((await bridge.fetch(request(internalFacts))).status).toBe(400);
      expect(fetchPhoto).not.toHaveBeenCalled();
      response = await bridge.fetch(request(input));
    } finally { vi.unstubAllGlobals(); }
    expect(fetchPhoto.mock.calls.map(([url]) => url)).toEqual(revokeDuringWrite ? [] : cataloguePhotoUrls);
    expect(fetchPhoto.mock.calls.every(([, init]) => init?.redirect === 'manual')).toBe(true);
    expect(response.status).toBe(202); expect(await response.json()).toMatchObject({ status: 'accepted', brand });
    expect(pending).toHaveLength(1); await pending[0];
    expect(runCrm).toHaveBeenCalledOnce(); expect(cancel).toHaveBeenCalledOnce();
    expect(runCrm).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      payload: expect.objectContaining({
        brand: { ...brand, specification: { footer: { ...approvedBrandSpecification.footer, showLicenceNumber: false } } },
      }),
    }), expect.any(Number));
    if (!revokeDuringWrite) {
      const { assets, payload } = (runCrm.mock.calls as unknown as [string, {
        assets: { id: string; filename: string }[]; payload: { brochurePhotoOrder: string[] };
      }][])[0]![1];
      expect(payload.brochurePhotoOrder.map(id => assets.find(asset => asset.id === id)?.filename)).toEqual(['second.jpg', 'first.jpg']);
    }
    expect(db.raw.prepare('SELECT brand_json FROM dsh_brochure_reservations').get()).toEqual({ brand_json: JSON.stringify(brand) });
    expect(db.raw.prepare("SELECT count(*) AS total FROM sqlite_master WHERE type='table' AND name='estate_properties'").get()).toEqual({ total: 0 });
    expect(db.raw.prepare('SELECT count(*) AS total FROM estate_campaigns').get()).toEqual({ total: 0 });
    expect(db.raw.prepare('SELECT count(*) AS total FROM estate_jobs').get()).toEqual({ total: 0 });
    const replay = await bridge.fetch(new Request('https://dsh.internal/crm/brochures/render', { method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' }, body: JSON.stringify(input) }));
    if (revokeDuringWrite) {
      expect(replay.status).toBe(403);
      expect(db.raw.prepare('SELECT status,attempts FROM dsh_brochure_reservations').get()).toEqual({ status: 'failed', attempts: 1 });
      expect(db.raw.prepare('SELECT count(*) AS total FROM dsh_brochure_files').get()).toEqual({ total: 0 });
      expect(objects.size).toBe(0);
      return;
    }
    expect(db.raw.prepare('SELECT status FROM dsh_brochure_reservations').get()).toEqual({ status: 'succeeded' });
    expect(replay.status).toBe(200); const result = await replay.json() as { status: string; artifacts: Array<{ kind: string }> };
    expect(result.status).toBe('ready'); expect(new Set(result.artifacts.map(artifact => artifact.kind))).toEqual(new Set([
      'brochure', 'window_card', 'social', 'preview', 'listing_data', 'social_copy', 'approval_email',
    ]));
    expect(result).toHaveProperty('brand', brand);
    expect(runCrm).toHaveBeenCalledOnce();
    const storedOutput = [...objects.entries()].find(([key]) => key.includes('/output/'))!;
    objects.set(storedOutput[0], new Uint8Array(storedOutput[1].byteLength));
    expect(await (await bridge.fetch(request(input))).json()).toMatchObject({
      status: 'failed', error: 'A rendered estate file failed integrity validation.',
    });
  });

  it('permanently rejects active content disguised as a preview without publishing any file', async () => {
    const { env, db } = await environment(), objects = new Map<string, Uint8Array>();
    const files = (await validRendererFiles()).map(file => file.kind === 'preview'
      ? { ...file, contentType: 'text/html', dataBase64: encoded('<script>top.location="https://attacker.invalid"</script>') }
      : file);
    const runCrm = vi.fn(async () => ({ result: { content: {}, issues: [] }, files }));
    const cancel = vi.fn(async () => {});
    installEstateOutputMocks(env, objects, runCrm, cancel);
    db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,?,?,?)')
      .run('org-a', 1, now(), 'alice');
    db.raw.prepare(`INSERT INTO estate_brand_versions(id,organisation_id,version,revision,status,specification_json,created_by,created_at)
      VALUES('brand-hostile','org-a',1,1,'active',?,'alice',?)`).run(JSON.stringify(approvedBrandSpecification), now());
    const input = brochureRenderInput('brochure-hostile', 1);
    const pending: Promise<unknown>[] = [];
    const bridge = new CrmEstateBridge({ waitUntil: (task: Promise<unknown>) => pending.push(task) } as never, env);
    const request = () => new Request('https://dsh.internal/crm/brochures/render', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' },
      body: JSON.stringify(input),
    });

    expect((await bridge.fetch(request())).status).toBe(202);
    await pending[0];
    expect(db.raw.prepare('SELECT status,attempts FROM dsh_brochure_reservations').get()).toEqual({ status: 'failed', attempts: 1 });
    expect(db.raw.prepare('SELECT count(*) AS total FROM dsh_brochure_files').get()).toEqual({ total: 0 });
    expect(objects.size).toBe(0);
    const replay = await bridge.fetch(request());
    expect(await replay.json()).toMatchObject({ status: 'failed', error: 'The renderer returned an invalid artifact' });
    expect(runCrm).toHaveBeenCalledOnce();
  });

  it('durably acknowledges an exact consumed manifest and safely retries a partial R2 deletion', async () => {
    const { env, db } = await environment(), objects = new Map<string, Uint8Array>();
    const runCrm = vi.fn(async () => ({ result: { content: {}, issues: [] }, files: await validRendererFiles() }));
    installEstateOutputMocks(env, objects, runCrm, vi.fn(async () => {}));
    db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,?,?,?)').run('org-a', 1, now(), 'alice');
    db.raw.prepare(`INSERT INTO estate_brand_versions(id,organisation_id,version,revision,status,specification_json,created_by,created_at)
      VALUES('brand-ack','org-a',1,1,'active',?,'alice',?)`).run(JSON.stringify(approvedBrandSpecification), now());
    const input = brochureRenderInput('brochure-ack', 1), pending: Promise<unknown>[] = [];
    const bridge = new CrmEstateBridge({ waitUntil: (task: Promise<unknown>) => pending.push(task) } as never, env);
    const render = () => bridge.fetch(new Request('https://dsh.internal/crm/brochures/render', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' }, body: JSON.stringify(input),
    }));
    expect((await render()).status).toBe(202);
    await pending[0];
    const result = await (await render()).json() as { jobId: string; artifacts: Array<{
      id: string; kind: string; filename: string; contentType: string; digest: string; dataBase64: string;
    }> };
    const acknowledgement = { schemaVersion: 1, brochureId: 'brochure-ack', artifacts: result.artifacts.map(artifact => ({
      id: artifact.id, kind: artifact.kind, filename: artifact.filename, contentType: artifact.contentType,
      bytes: atob(artifact.dataBase64).length, digest: artifact.digest,
    })) };
    const acknowledge = (body = acknowledgement) => bridge.fetch(new Request(
      `https://dsh.internal/crm/brochures/jobs/${result.jobId}/acknowledge`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' }, body: JSON.stringify(body),
      }));
    const originalDelete = env.FILES.delete.bind(env.FILES), firstKey = [...objects.keys()][0]!;
    let failedOnce = false;
    (env.FILES as any).delete = vi.fn(async (key: string) => {
      if (key === firstKey && !failedOnce) { failedOnce = true; throw new Error('R2 unavailable'); }
      return originalDelete(key);
    });

    const failedAcknowledgement = await acknowledge();
    expect({ status: failedAcknowledgement.status, body: await failedAcknowledgement.json() }).toEqual({
      status: 503, body: { error: 'The estate brochure renderer is unavailable.' },
    });
    expect(db.raw.prepare('SELECT COUNT(*) AS total FROM dsh_brochure_files').get()).toEqual({ total: acknowledgement.artifacts.length });
    expect(db.raw.prepare('SELECT COUNT(*) AS total FROM dsh_brochure_reservations').get()).toEqual({ total: 1 });
    expect((await acknowledge()).status).toBe(200);
    expect(await (await acknowledge()).json()).toEqual({ status: 'acknowledged', jobId: result.jobId });
    expect(db.raw.prepare('SELECT COUNT(*) AS total FROM dsh_brochure_files').get()).toEqual({ total: 0 });
    expect(db.raw.prepare('SELECT COUNT(*) AS total FROM dsh_brochure_source_assets').get()).toEqual({ total: 0 });
    expect(objects.size).toBe(0);
    const altered = structuredClone(acknowledgement);
    altered.artifacts[0]!.digest = '0'.repeat(64);
    expect((await acknowledge(altered)).status).toBe(409);
  });

  const missingRegistration = 'Add an explicitly labelled six-digit PSRA registration number to a dedicated footer contact line and approve the brand.';
  const conflictingRegistration = 'The approved brand footer must contain only one PSRA registration number line.';
  it.each([
    { case: 'the renderer rejects the approved layout', contactLines: approvedBrandSpecification.footer.contactLines,
      code: 'layout_overflow', message: 'The approved footer does not fit the brochure layout.', rendererRuns: true },
    { case: 'the approved footer has no PSRA line', contactLines: ['01 555 0100'],
      code: 'psra_registration_number_required', message: missingRegistration, rendererRuns: false },
    { case: 'the six digits are unlabelled', contactLines: ['009999'],
      code: 'psra_registration_number_required', message: missingRegistration, rendererRuns: false },
    { case: 'the PSRA line has seven digits', contactLines: ['PSRA licence: 1009999'],
      code: 'psra_registration_number_required', message: missingRegistration, rendererRuns: false },
    { case: 'the PSRA label and number have no separator', contactLines: ['PSRA licence009999'],
      code: 'psra_registration_number_required', message: missingRegistration, rendererRuns: false },
    { case: 'two PSRA numbers are listed', contactLines: ['PSRA registration number: 009999', 'PSRA licence: 001111'],
      code: 'psra_registration_number_conflict', message: conflictingRegistration, rendererRuns: false },
    { case: 'a PSRA number is duplicated', contactLines: ['PSRA registration number: 009999', 'PSRA licence: 009999'],
      code: 'psra_registration_number_conflict', message: conflictingRegistration, rendererRuns: false },
  ])('returns a structured blocking issue when $case without retrying or publishing files', async ({ contactLines, code, message, rendererRuns }) => {
    const { env, db } = await environment(), objects = new Map<string, Uint8Array>();
    const issues = [{ code, message, blocking: true }];
    const runCrm = vi.fn(async () => ({ result: { content: { headline: 'Retained copy' }, issues }, files: [] }));
    const cancel = vi.fn(async () => {});
    installEstateOutputMocks(env, objects, runCrm, cancel);
    db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,?,?,?)').run('org-a', 1, now(), 'alice');
    db.raw.prepare(`INSERT INTO estate_brand_versions(id,organisation_id,version,revision,status,specification_json,created_by,created_at)
      VALUES('brand-blocked','org-a',1,1,'active',?,'alice',?)`).run(JSON.stringify({ footer: { ...approvedBrandSpecification.footer, contactLines } }), now());
    const input = brochureRenderInput('brochure-blocked', 1);
    const pending: Promise<unknown>[] = [];
    const bridge = new CrmEstateBridge({ waitUntil: (task: Promise<unknown>) => pending.push(task) } as never, env);
    const request = () => new Request('https://dsh.internal/crm/brochures/render', { method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' }, body: JSON.stringify(input) });
    expect((await bridge.fetch(request())).status).toBe(202);
    await pending[0];

    const replay = await bridge.fetch(request());
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ status: 'blocked', brand: { id: 'brand-blocked' }, issues });
    expect(db.raw.prepare('SELECT status,issues_json,error,attempts FROM dsh_brochure_reservations').get()).toEqual({
      status: 'blocked', issues_json: JSON.stringify(issues), error: issues[0]!.message, attempts: 1,
    });
    expect(db.raw.prepare('SELECT count(*) AS total FROM dsh_brochure_files').get()).toEqual({ total: 0 });
    expect(objects.size).toBe(0);
    expect(pending).toHaveLength(1);
    expect(runCrm).toHaveBeenCalledTimes(rendererRuns ? 1 : 0);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('hands a render to the durable job owner without running the container in request scope', async () => {
    const { env, db } = await environment(), objects = new Map<string, Uint8Array>();
    const enqueueCrm = vi.fn(async () => {}), runCrm = vi.fn();
    installEstateOutputMocks(env, objects, runCrm, vi.fn(async () => {}));
    (env as any).ESTATE_JOBS = { getByName: vi.fn(() => ({ enqueueCrm })) };
    db.raw.prepare(`INSERT INTO estate_brand_versions(id,organisation_id,version,revision,status,specification_json,created_by,created_at)
      VALUES('brand-durable','org-a',1,1,'active',?,'alice',?)`).run(JSON.stringify(approvedBrandSpecification), now());
    const pending: Promise<unknown>[] = [];
    const bridge = new CrmEstateBridge({ waitUntil: (task: Promise<unknown>) => pending.push(task) } as never, env);
    const response = await bridge.fetch(new Request('https://dsh.internal/crm/brochures/render', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' },
      body: JSON.stringify(brochureRenderInput('durable', 1)),
    }));

    expect(response.status).toBe(202);
    await Promise.all(pending);
    const jobId = String(db.raw.prepare('SELECT job_id FROM dsh_brochure_reservations').get()!.job_id);
    expect(enqueueCrm).toHaveBeenCalledWith('org-a', jobId);
    expect(runCrm).not.toHaveBeenCalled();
    expect(db.raw.prepare('SELECT status,attempts FROM dsh_brochure_reservations').get()).toEqual({ status: 'queued', attempts: 0 });
  });

  it('does not report a source-staging crash window as an accepted render', async () => {
    const { env, db } = await environment(), objects = new Map<string, Uint8Array>();
    installEstateOutputMocks(env, objects, vi.fn(), vi.fn(async () => {}));
    (env as any).ESTATE_JOBS = { getByName: vi.fn(() => ({ enqueueCrm: vi.fn(async () => {}) })) };
    db.raw.prepare(`INSERT INTO estate_brand_versions(id,organisation_id,version,revision,status,specification_json,created_by,created_at)
      VALUES('brand-staging','org-a',1,1,'active',?,'alice',?)`).run(JSON.stringify(approvedBrandSpecification), now());
    let releaseUpload!: () => void;
    const uploadReleased = new Promise<void>(resolve => { releaseUpload = resolve; });
    let notifyPut!: () => void;
    const putStarted = new Promise<void>(resolve => { notifyPut = resolve; });
    (env.FILES as any).put = vi.fn(async (key: string, value: Uint8Array) => {
      notifyPut();
      await uploadReleased;
      objects.set(key, new Uint8Array(value));
    });
    const input = { ...brochureRenderInput('staging-window', 1), assets: [
      { id: 'asset-a', filename: 'note.txt', kind: 'other', contentType: 'text/plain', bytes: 1,
        digest: createHash('sha256').update('x').digest('hex'), dataBase64: encoded('x') },
    ] };
    const bridge = new CrmEstateBridge({ waitUntil: vi.fn() } as never, env);
    const request = () => new Request('https://dsh.internal/crm/brochures/render', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' }, body: JSON.stringify(input),
    });

    const first = bridge.fetch(request());
    await putStarted;
    expect(db.raw.prepare('SELECT status,attempts FROM dsh_brochure_reservations').get()).toEqual({ status: 'running', attempts: 0 });
    expect(db.raw.prepare('SELECT COUNT(*) AS total FROM dsh_brochure_source_assets').get()).toEqual({ total: 1 });
    const replayDuringUpload = await bridge.fetch(request());
    expect(replayDuringUpload.status).toBe(503);
    expect(await replayDuringUpload.json()).toEqual({ error: 'The brochure source upload is incomplete.' });

    releaseUpload();
    expect((await first).status).toBe(202);
    expect(db.raw.prepare('SELECT status,attempts FROM dsh_brochure_reservations').get()).toEqual({ status: 'queued', attempts: 0 });
  });

  it('inventories every output key before its first R2 write so an interrupted attempt remains recoverable', async () => {
    const { env, db } = await environment(), objects = new Map<string, Uint8Array>();
    const runCrm = vi.fn(async () => ({ result: { content: {}, issues: [] }, files: await validRendererFiles() }));
    installEstateOutputMocks(env, objects, runCrm, vi.fn(async () => {}));
    db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,?,?,?)').run('org-a', 1, now(), 'alice');
    db.raw.prepare(`INSERT INTO estate_brand_versions(id,organisation_id,version,revision,status,specification_json,created_by,created_at)
      VALUES('brand-output-window','org-a',1,1,'active',?,'alice',?)`).run(JSON.stringify(approvedBrandSpecification), now());
    let notifyPut!: () => void, releasePut!: () => void;
    const putStarted = new Promise<void>(resolve => { notifyPut = resolve; });
    const putReleased = new Promise<void>(resolve => { releasePut = resolve; });
    (env.FILES as any).put = vi.fn(async () => {
      notifyPut();
      await putReleased;
      throw new Error('simulated R2 interruption');
    });
    const pending: Promise<unknown>[] = [];
    const bridge = new CrmEstateBridge({ waitUntil: (task: Promise<unknown>) => pending.push(task) } as never, env);
    expect((await bridge.fetch(new Request('https://dsh.internal/crm/brochures/render', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' },
      body: JSON.stringify(brochureRenderInput('output-window', 1)),
    }))).status).toBe(202);

    await putStarted;
    expect(db.raw.prepare('SELECT COUNT(*) AS total FROM dsh_brochure_files').get()).toEqual({ total: 9 });
    expect(db.raw.prepare('SELECT status,attempts FROM dsh_brochure_reservations').get()).toEqual({ status: 'running', attempts: 1 });
    releasePut();
    await pending[0];
    expect(db.raw.prepare('SELECT status FROM dsh_brochure_reservations').get()).toEqual({ status: 'retry' });
    expect(db.raw.prepare('SELECT COUNT(*) AS total FROM dsh_brochure_files').get()).toEqual({ total: 0 });
  });

  it('fails closed when durable CRM renders have reserved the agency storage allowance', async () => {
    const { env, db } = await environment(), objects = new Map<string, Uint8Array>();
    installEstateOutputMocks(env, objects, vi.fn(), vi.fn(async () => {}));
    env.MAX_STORAGE_BYTES = String(20 * 1024 * 1024);
    db.raw.prepare(`INSERT INTO estate_brand_versions(id,organisation_id,version,revision,status,specification_json,created_by,created_at)
      VALUES('brand-quota','org-a',1,1,'active',?,'alice',?)`).run(JSON.stringify(approvedBrandSpecification), now());
    db.raw.prepare(`INSERT INTO dsh_brochure_reservations(
      agency_id,idempotency_key,request_digest,job_id,status,snapshot_json,brand_json,actor_user_id,created_at,updated_at
    ) VALUES('org-a','existing','digest','existing-job','queued','{}','{}','alice',?,?)`).run(now(), now());
    const bridge = new CrmEstateBridge({ waitUntil: vi.fn() } as never, env);
    const response = await bridge.fetch(new Request('https://dsh.internal/crm/brochures/render', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' },
      body: JSON.stringify(brochureRenderInput('over-quota', 1)),
    }));

    expect(response.status).toBe(507);
    expect(await response.json()).toEqual({ error: 'The agency brochure storage limit has been reached.' });
    expect(db.raw.prepare('SELECT COUNT(*) AS total FROM dsh_brochure_reservations').get()).toEqual({ total: 1 });
  });

  it('atomically admits only one concurrent render for the remaining agency allowance', async () => {
    const { env, db } = await environment(), objects = new Map<string, Uint8Array>();
    installEstateOutputMocks(env, objects, vi.fn(), vi.fn(async () => {}));
    env.MAX_STORAGE_BYTES = String(20 * 1024 * 1024);
    (env as any).ESTATE_JOBS = { getByName: vi.fn(() => ({ enqueueCrm: vi.fn(async () => {}) })) };
    db.raw.prepare(`INSERT INTO estate_brand_versions(id,organisation_id,version,revision,status,specification_json,created_by,created_at)
      VALUES('brand-concurrent-quota','org-a',1,1,'active',?,'alice',?)`).run(JSON.stringify(approvedBrandSpecification), now());
    const bridge = new CrmEstateBridge({ waitUntil: vi.fn() } as never, env);
    const submit = (id: string) => bridge.fetch(new Request('https://dsh.internal/crm/brochures/render', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' },
      body: JSON.stringify(brochureRenderInput(id, 1)),
    }));

    const responses = await Promise.all([submit('quota-race-a'), submit('quota-race-b')]);
    expect(responses.map(response => response.status).sort()).toEqual([202, 507]);
    expect(db.raw.prepare('SELECT COUNT(*) AS total FROM dsh_brochure_reservations').get()).toEqual({ total: 1 });
  });

  it('expires only old failed brochure storage and preserves successful and unsafe cross-agency records', async () => {
    const { env, db } = await environment();
    const old = now() - 31 * 24 * 60 * 60;
    const insertReservation = db.raw.prepare(`INSERT INTO dsh_brochure_reservations(
      agency_id,idempotency_key,request_digest,job_id,status,snapshot_json,brand_json,actor_user_id,created_at,updated_at
    ) VALUES(?,?,?,?,?,'{}','{}',?,?,?)`);
    insertReservation.run('org-a', 'failed-safe', 'digest-a', 'failed-safe', 'failed', 'alice', old, old);
    insertReservation.run('org-a', 'failed-unsafe', 'digest-b', 'failed-unsafe', 'failed', 'alice', old, old);
    insertReservation.run('org-a', 'failed-wrong-job', 'digest-d', 'failed-wrong-job', 'failed', 'alice', old, old);
    insertReservation.run('org-a', 'succeeded', 'digest-c', 'succeeded', 'succeeded', 'alice', old, old);
    const insertSource = db.raw.prepare(`INSERT INTO dsh_brochure_source_assets(
      id,agency_id,job_id,filename,kind,content_type,storage_key,bytes,digest,created_at
    ) VALUES(?,?,?,?,?,'application/pdf',?,1,'digest',?)`);
    insertSource.run('safe-source', 'org-a', 'failed-safe', 'safe.pdf', 'other', 'crm-estate/org-a/source/failed-safe/safe.pdf', old);
    insertSource.run('unsafe-source', 'org-a', 'failed-unsafe', 'unsafe.pdf', 'other', 'crm-estate/org-b/source/failed-unsafe/unsafe.pdf', old);
    insertSource.run('wrong-job-source', 'org-a', 'failed-wrong-job', 'wrong.pdf', 'other', 'crm-estate/org-a/source/another-job/wrong.pdf', old);
    insertSource.run('kept-source', 'org-a', 'succeeded', 'kept.pdf', 'other', 'crm-estate/org-a/source/succeeded/kept.pdf', old);
    const deleted: string[] = [];
    (env as any).FILES = { delete: vi.fn(async (key: string) => { deleted.push(key); }) };
    (env as any).ESTATE_JOBS = { getByName: vi.fn() };

    await expect(processCrmBrochureJobs(env)).rejects.toThrow(AggregateError);

    expect(deleted).toEqual(['crm-estate/org-a/source/failed-safe/safe.pdf']);
    expect(db.raw.prepare('SELECT job_id FROM dsh_brochure_reservations ORDER BY job_id').all()).toEqual([
      { job_id: 'failed-unsafe' }, { job_id: 'failed-wrong-job' }, { job_id: 'succeeded' },
    ]);
    expect(db.raw.prepare('SELECT id FROM dsh_brochure_source_assets ORDER BY id').all()).toEqual([
      { id: 'kept-source' }, { id: 'unsafe-source' }, { id: 'wrong-job-source' },
    ]);
  });

  it('rotates failed retention batches so persistent unsafe rows cannot starve later safe cleanup', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(735 * 60 * 60 * 1000);
    try {
      const { env, db } = await environment(), deleted: string[] = [], old = 1;
      const reservation = db.raw.prepare(`INSERT INTO dsh_brochure_reservations(
        agency_id,idempotency_key,request_digest,job_id,status,snapshot_json,brand_json,actor_user_id,created_at,updated_at
      ) VALUES('org-a',?,?,?,'failed','{}','{}','alice',?,?)`);
      const source = db.raw.prepare(`INSERT INTO dsh_brochure_source_assets(
        id,agency_id,job_id,filename,kind,content_type,storage_key,bytes,digest,created_at
      ) VALUES(?,'org-a',?,?,'other','application/pdf',?,1,'digest',?)`);
      for (let index = 0; index < 20; index++) {
        const suffix = String(index).padStart(2, '0'), jobId = `a-poison-${suffix}`;
        reservation.run(`key-${suffix}`, `digest-${suffix}`, jobId, old, old);
        source.run(`source-${suffix}`, jobId, `${suffix}.pdf`, `crm-estate/org-a/source/wrong-${suffix}/${suffix}.pdf`, old);
      }
      reservation.run('key-safe', 'digest-safe', 'z-safe', old, old);
      source.run('source-safe', 'z-safe', 'safe.pdf', 'crm-estate/org-a/source/z-safe/safe.pdf', old);
      (env as any).FILES = { delete: vi.fn(async (key: string) => { deleted.push(key); }) };
      (env as any).ESTATE_JOBS = { getByName: vi.fn() };

      await expect(processCrmBrochureJobs(env)).rejects.toThrow(AggregateError);
      expect(deleted).toEqual([]);
      expect(db.raw.prepare("SELECT job_id FROM dsh_brochure_reservations WHERE job_id='z-safe'").get()).toEqual({ job_id: 'z-safe' });

      vi.setSystemTime(736 * 60 * 60 * 1000);
      await expect(processCrmBrochureJobs(env)).rejects.toThrow(AggregateError);
      expect(deleted).toEqual(['crm-estate/org-a/source/z-safe/safe.pdf']);
      expect(db.raw.prepare("SELECT job_id FROM dsh_brochure_reservations WHERE job_id='z-safe'").get()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconciles queued and interrupted CRM brochures through their agency-scoped durable owners', async () => {
    const { env, db } = await environment(), enqueueCrm = vi.fn(async () => {});
    const timestamp = now(), stale = timestamp - 1_000;
    const insert = db.raw.prepare(`INSERT INTO dsh_brochure_reservations(
      agency_id,idempotency_key,request_digest,job_id,status,attempts,snapshot_json,brand_json,actor_user_id,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,'{}','{}',?,?,?)`);
    insert.run('org-a', 'queued', 'digest-a', 'queued-job', 'queued', 0, 'alice', timestamp, timestamp);
    insert.run('org-b', 'interrupted', 'digest-b', 'interrupted-job', 'running', 1, 'bob', stale, stale);
    insert.run('org-a', 'active', 'digest-c', 'active-job', 'running', 1, 'alice', timestamp, timestamp);
    const getByName = vi.fn((_jobId: string) => ({ enqueueCrm }));
    (env as any).FILES = { delete: vi.fn() };
    (env as any).ESTATE_JOBS = { getByName };

    await processCrmBrochureJobs(env);

    expect(getByName.mock.calls.map(call => call[0]).sort()).toEqual([
      'interrupted-job', 'queued-job',
    ]);
    expect(enqueueCrm.mock.calls.map(call => call as unknown[]).sort((a, b) => String(a[1]).localeCompare(String(b[1])))).toEqual([
      ['org-b', 'interrupted-job'], ['org-a', 'queued-job'],
    ]);
  });

  it('reports reconciliation failures after attempting every eligible CRM brochure', async () => {
    const { env, db } = await environment(), attempted: string[] = [], timestamp = now();
    const insert = db.raw.prepare(`INSERT INTO dsh_brochure_reservations(
      agency_id,idempotency_key,request_digest,job_id,status,snapshot_json,brand_json,actor_user_id,created_at,updated_at
    ) VALUES('org-a',?,?,?,'queued','{}','{}','alice',?,?)`);
    insert.run('first', 'digest-a', 'first-job', timestamp, timestamp);
    insert.run('second', 'digest-b', 'second-job', timestamp, timestamp);
    (env as any).FILES = { delete: vi.fn() };
    (env as any).ESTATE_JOBS = { getByName: vi.fn((jobId: string) => ({
      enqueueCrm: async () => { attempted.push(jobId); if (jobId === 'first-job') throw new Error('alarm unavailable'); },
    })) };

    await expect(processCrmBrochureJobs(env)).rejects.toThrow(AggregateError);
    expect(attempted.sort()).toEqual(['first-job', 'second-job']);
  });

  it('rotates reconciliation batches so persistent enqueue failures cannot strand later jobs', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(765 * 60 * 60 * 1000);
    try {
      const { env, db } = await environment(), attempted: string[] = [], timestamp = now();
      const insert = db.raw.prepare(`INSERT INTO dsh_brochure_reservations(
        agency_id,idempotency_key,request_digest,job_id,status,snapshot_json,brand_json,actor_user_id,created_at,updated_at
      ) VALUES('org-a',?,?,?,'queued','{}','{}','alice',?,?)`);
      for (let index = 0; index < 50; index++) {
        const suffix = String(index).padStart(2, '0');
        insert.run(`key-${suffix}`, `digest-${suffix}`, `a-poison-${suffix}`, timestamp, timestamp);
      }
      insert.run('key-safe', 'digest-safe', 'z-safe', timestamp, timestamp);
      (env as any).FILES = { delete: vi.fn() };
      (env as any).ESTATE_JOBS = { getByName: vi.fn((jobId: string) => ({
        enqueueCrm: async () => { attempted.push(jobId); if (jobId !== 'z-safe') throw new Error('alarm unavailable'); },
      })) };

      await expect(processCrmBrochureJobs(env)).rejects.toThrow(AggregateError);
      expect(attempted).toHaveLength(50);
      expect(attempted).not.toContain('z-safe');

      attempted.length = 0;
      vi.setSystemTime(766 * 60 * 60 * 1000);
      await expect(processCrmBrochureJobs(env)).rejects.toThrow(AggregateError);
      expect(attempted).toContain('z-safe');
      expect(attempted).toHaveLength(50);
    } finally {
      vi.useRealTimers();
    }
  });
});
