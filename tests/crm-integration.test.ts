import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PDFDict, PDFDocument, PDFName, PageSizes } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { CrmEstateBridge, CrmOfficeBridge, getCrmAccess, getCrmScope, handleCrmRuntimeRequest } from '../apps/gateway/src/crm-integration.js';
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
    agency_id TEXT PRIMARY KEY, approved_at TEXT NOT NULL, approved_by TEXT NOT NULL, qualification_ref TEXT NOT NULL,
    provider_evidence_ref TEXT NOT NULL, model_evidence_ref TEXT NOT NULL, accountant_name TEXT NOT NULL,
    accountant_reviewed_at TEXT NOT NULL, accountant_review_ref TEXT NOT NULL
  );
  CREATE TABLE crm_people_release_approvals (
    agency_id TEXT PRIMARY KEY, approved_at TEXT NOT NULL, approved_by TEXT NOT NULL, qualification_ref TEXT NOT NULL
  );`);
}

function recordFullApproval(db: Awaited<ReturnType<typeof environment>>['db'], approvedAt: string, approvedBy: string) {
  db.raw.prepare(`INSERT INTO crm_full_release_approvals VALUES(?,?,?,?,?,?,?,?,?)`).run(
    'org-a', approvedAt, approvedBy, 'staging-workflow-qualification', 'provider-evidence', 'model-evidence',
    'Synthetic Accountant', '2026-11-09T09:00:00.000Z', 'accountant-review',
  );
}

const principal = { organisationId: 'org-a', userId: 'alice' } as Principal;
const brochureJpeg = Uint8Array.from(atob('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAGAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDoKKKK+XPFP//Z'), character => character.charCodeAt(0));

describe('standalone CRM DSH consumer boundary', () => {
  it('keeps account bootstrap available when the optional People approval table is absent', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    env.CRM = { fetch: vi.fn() } as unknown as Fetcher;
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

  it('does not reinterpret unrelated approval database failures as an absent table', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    env.CRM = { fetch: vi.fn() } as unknown as Fetcher;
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

  it('adds People and its staff directory without expanding the catalogue release', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    env.CRM = { fetch: vi.fn() } as unknown as Fetcher;
    db.raw.prepare("INSERT INTO crm_agencies VALUES ('org-a', 1, 'catalogue_demo', ?, 'fixture')").run('2026-11-10T10:00:00.000Z');
    const list = () => app.fetch(accountRequest('/api/crm/staff'), env);
    expect(await getCrmAccess(env, principal)).toEqual({ crmScope: 'catalogue_demo', crmPeopleEnabled: false });
    expect((await list()).status).toBe(403);
    db.raw.prepare("INSERT INTO crm_people_release_approvals VALUES ('org-a', ?, 'fixture', 'people-qualification')").run('2026-11-10T11:00:00.000Z');
    expect(await getCrmAccess(env, principal)).toEqual({ crmScope: 'catalogue_demo', crmPeopleEnabled: true });
    const staff = await list();
    expect(staff.status).toBe(200);
    expect(await staff.json()).toEqual({ staff: [{ id: 'alice', name: 'alice' }] });
    expect((await app.fetch(accountRequest('/api/crm/provider-connections'), env)).status).toBe(403);
    db.raw.prepare("DELETE FROM crm_people_release_approvals WHERE agency_id='org-a'").run();
    expect((await list()).status).toBe(403);
    expect((await getCrmAccess(env, principal)).crmScope).toBe('catalogue_demo');
  });

  it('only returns active staff in the caller’s full CRM agency', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    env.CRM = { fetch: vi.fn() } as unknown as Fetcher;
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
    expect(await response.json()).toEqual({ staff: [{ id: 'alice', name: 'alice' }] });
  });

  it('identifies provider grants owned by the current administrator', async () => {
    const { env, db } = await environment(); releaseDirectory(db);
    env.CRM = { fetch: vi.fn() } as unknown as Fetcher;
    const approvedAt = '2026-11-10T10:00:00.000Z';
    db.raw.prepare("INSERT INTO crm_agencies VALUES ('org-a', 1, 'full', ?, 'fixture')").run(approvedAt);
    recordFullApproval(db, approvedAt, 'fixture');
    db.raw.prepare(`INSERT INTO connections
      (id,organisation_id,user_id,provider,subject,email,scopes,status,generation,created_at,updated_at)
      VALUES('grant-current','org-a','alice','google','subject-current','alice@example.test','[]','connected',2,1,1)`).run();

    const response = await app.fetch(accountRequest('/api/crm/provider-connections'), env);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connections: [{
      id: 'grant-current', provider: 'google', email: 'alice@example.test', scopes: [], status: 'connected', generation: 2,
      designatedOwnerId: 'alice', ownerName: 'alice', ownerRole: 'owner', isCurrentUser: true,
    }] });
  });

  it('fails closed for production full scope without its matching qualification, while retaining catalogue and staging access', async () => {
    const { env, db } = await environment(); releaseDirectory(db); (env as any).CRM = { fetch: vi.fn() };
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

  it('maps authenticated account routes to the private CRM contract and marks direct human actions', async () => {
    const { env } = await environment();
    const fetch = vi.fn(async (request: Request) => Response.json({ path: new URL(request.url).pathname, human: request.headers.get('x-crm-human-confirmation'), agency: request.headers.get('x-crm-agency-id'), user: request.headers.get('x-crm-user-id') }));
    (env as any).CRM = { fetch };
    const schema = await app.fetch(accountRequest('/api/crm/openapi.json'), env);
    expect(schema.headers.get('x-office-organisation')).toBe('org-a');
    expect(await schema.json()).toEqual({ path: '/crm/v1/openapi.json', human: null, agency: 'org-a', user: 'alice' });
    const proposal = await app.fetch(accountRequest('/api/crm/operations/proposal.list', 'POST', { input: {} }), env);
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
    expect(fetch).toHaveBeenCalledTimes(callsBeforePropertyGuard);
    for (const operation of ['property.archive', 'person.archive', 'demo.catalogue.import', 'property.catalogue.edit', 'property.catalogue.assist', 'monitoring.status', 'retention_hold.list', 'ledger.reconciliation.create', 'recovery.integration.status', 'recovery.integration.retry', 'recovery.integration.acknowledge_conflict', 'recovery.pitr.restore.propose', 'recovery.pitr.restore.confirm', 'recovery.pitr.undo.propose', 'recovery.pitr.undo.confirm', 'recovery.pitr.takeover.propose', 'recovery.pitr.takeover.confirm', 'recovery.pitr.status']) {
      const response = await app.fetch(accountRequest(`/api/crm/operations/${operation}`, 'POST', { input: {} }), env);
      expect((await response.json() as { human: string }).human).toBe('1');
    }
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
    expect(fetch).toHaveBeenCalledTimes(1);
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
    const crmFetch = vi.fn(async () => Response.json({ result: { property: {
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
    expect(crmFetch).toHaveBeenCalledOnce();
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
    (env as any).CRM = { fetch: vi.fn() };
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
      .run(JSON.stringify(['https://www.googleapis.com/auth/calendar.events.readonly']), now(), now());
    const bridge = new CrmOfficeBridge(undefined as never, env);
    const call = () => bridge.fetch(new Request('https://dsh.internal/crm/provider-access', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agencyId: 'org-a', userId: 'alice', connectionId: 'connection-a', provider: 'google', generation: 1, capability: 'calendar.write' }) }));
    expect((await call()).status).toBe(403); expect(grants.access).not.toHaveBeenCalled();
    db.raw.prepare('UPDATE connections SET scopes=? WHERE id=?').run(JSON.stringify(['https://www.googleapis.com/auth/calendar.events']), 'connection-a');
    const validate = (provider: 'google'|'microsoft') => bridge.fetch(new Request('https://dsh.internal/crm/provider-validation', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      agencyId: 'org-a', userId: 'alice', connectionId: 'connection-a', provider, generation: 1, capabilities: ['calendar.read', 'calendar.write'],
    }) }));
    const staged = await validate('google'); expect(staged.status).toBe(200);
    expect(await staged.json()).toEqual({ provider: 'google', generation: 1, capabilities: ['calendar.read', 'calendar.write'] });
    expect(grants.access).not.toHaveBeenCalled();
    expect((await validate('microsoft')).status).toBe(403);
    const allowed = await call(); expect(allowed.status).toBe(200); expect(await allowed.json()).toMatchObject({ accessToken: 'test-provider-token', provider: 'google', generation: 1 });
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
    }));
    if (!revokeDuringWrite) {
      const { assets, payload } = (runCrm.mock.calls as unknown as [string, {
        assets: { id: string; filename: string }[]; payload: { brochurePhotoOrder: string[] };
      }][])[0]![1];
      expect(payload.brochurePhotoOrder.map(id => assets.find(asset => asset.id === id)?.filename)).toEqual(['second.jpg', 'first.jpg']);
    }
    expect(db.raw.prepare('SELECT brand_json FROM crm_brochure_reservations').get()).toEqual({ brand_json: JSON.stringify(brand) });
    expect(db.raw.prepare("SELECT count(*) AS total FROM sqlite_master WHERE type='table' AND name='estate_properties'").get()).toEqual({ total: 0 });
    expect(db.raw.prepare('SELECT count(*) AS total FROM estate_campaigns').get()).toEqual({ total: 0 });
    expect(db.raw.prepare('SELECT count(*) AS total FROM estate_jobs').get()).toEqual({ total: 0 });
    const replay = await bridge.fetch(new Request('https://dsh.internal/crm/brochures/render', { method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': 'org-a' }, body: JSON.stringify(input) }));
    if (revokeDuringWrite) {
      expect(replay.status).toBe(403);
      expect(db.raw.prepare('SELECT status,attempts FROM crm_brochure_reservations').get()).toEqual({ status: 'failed', attempts: 1 });
      expect(db.raw.prepare('SELECT count(*) AS total FROM crm_brochure_files').get()).toEqual({ total: 0 });
      expect(objects.size).toBe(0);
      return;
    }
    expect(db.raw.prepare('SELECT status FROM crm_brochure_reservations').get()).toEqual({ status: 'succeeded' });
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
    expect(db.raw.prepare('SELECT status,attempts FROM crm_brochure_reservations').get()).toEqual({ status: 'failed', attempts: 1 });
    expect(db.raw.prepare('SELECT count(*) AS total FROM crm_brochure_files').get()).toEqual({ total: 0 });
    expect(objects.size).toBe(0);
    const replay = await bridge.fetch(request());
    expect(await replay.json()).toMatchObject({ status: 'failed', error: 'The renderer returned an invalid artifact' });
    expect(runCrm).toHaveBeenCalledOnce();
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
    expect(db.raw.prepare('SELECT status,issues_json,error,attempts FROM crm_brochure_reservations').get()).toEqual({
      status: 'blocked', issues_json: JSON.stringify(issues), error: issues[0]!.message, attempts: 1,
    });
    expect(db.raw.prepare('SELECT count(*) AS total FROM crm_brochure_files').get()).toEqual({ total: 0 });
    expect(objects.size).toBe(0);
    expect(pending).toHaveLength(1);
    expect(runCrm).toHaveBeenCalledTimes(rendererRuns ? 1 : 0);
    expect(cancel).toHaveBeenCalledOnce();
  });
});
