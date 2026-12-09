import { describe, expect, it, vi } from 'vitest';
import { googleConsentMarker } from '../apps/gateway/src/providers.js';
import { CrmEstateBridge, getCrmAccess, getCrmScope, handleCrmRuntimeRequest } from '../apps/gateway/src/crm-integration.js';
import type { WorkspaceRecord } from '../apps/gateway/src/types.js';
import { accountRequest, environment, principal as testPrincipal } from './helpers.js';
import { app } from '../apps/gateway/src/index.js';

const workspace: WorkspaceRecord = { id: 'a'.repeat(32), organisation_id: 'agency-a', user_id: 'user-a', deleted_at: null };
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

const principal = testPrincipal();
// Access lookups go to CRM once per actor; business-operation assertions
// count every other CRM call.
const businessCalls = (fetch: { mock: { calls: unknown[][] } }) => fetch.mock.calls.filter(
  ([request]) => !new URL((request as Request).url).pathname.endsWith('/agency.access.get'),
);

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
    db.raw.prepare("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES('org-a','former','member','inactive')").run();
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

  it('forwards an exact named-review document download as human and makes the response non-cacheable', async () => {
    const { env } = await environment();
    const fetch = legacyFetch(async (request: Request) => Response.json({ result: {
      document: { id: 'document-a', filename: 'proof.pdf' }, contentBase64: 'U3ludGhldGlj',
    }, forwarded: {
      path: new URL(request.url).pathname,
      human: request.headers.get('x-crm-human-confirmation'),
      body: await request.json(),
    } }));
    env.CRM = { fetch } as unknown as Fetcher;
    const body = { input: { documentId: 'document-a', taskId: 'task-a' } };

    const response = await app.fetch(accountRequest('/api/crm/operations/document.content', 'POST', body), env);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await response.json()).toMatchObject({ forwarded: {
      path: '/crm/v1/operations/document.content', human: '1', body,
    } });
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
    expect(await response.json()).toEqual({ error: { code: 'unavailable', message: 'The CRM is not available in this Office environment.' } });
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
      expect(await blocked.json()).toEqual({ error: { code: 'forbidden', message: 'Use the property workflow for this operation.' } });
    }
    for (const operation of ['website.site.configuration.get', 'website.site.configuration.set']) {
      const blocked = await app.fetch(accountRequest(`/api/crm/operations/${operation}`, 'POST', { input: {} }), env);
      expect(blocked.status).toBe(403);
      expect(await blocked.json()).toEqual({ error: { code: 'forbidden', message: 'Use the website details workflow for this operation.' } });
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
    expect(await response.json()).toEqual({ error: { code: 'forbidden', message: 'Catalogue replacement is available only in the catalogue demo workspace.' } });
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

});
