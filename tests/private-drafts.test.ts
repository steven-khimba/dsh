import { describe, expect, it, vi } from 'vitest';
import app from '../apps/gateway/src/index.js';
import type { CrmPropertyRow } from '../apps/gateway/src/crm-property-store.js';
import { purgeExpiredDrafts } from '../apps/gateway/src/drafts.js';
import { now } from '../apps/gateway/src/security.js';
import { accountRequest, environment } from './helpers.js';

const path = '/api/drafts/chat:first';
const draft = (data: string, revision: string | null = null, writeId = crypto.randomUUID()) => ({
  kind: 'chat', resourceId: 'first', baseRevision: null, revision, writeId, data: { text: data },
});

describe('private draft revisions', () => {
  it('authorises property drafts through CRM and fails closed when the canonical property disappears', async () => {
    const { env, db, stub } = await environment();
    const propertyId = '01944444-0040-7444-8444-004444444445';
    const timestamp = now();
    db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,1,?,?)')
      .run('org-a', timestamp, 'alice');
    const property: CrmPropertyRow = {
      id: propertyId, organisation_id: 'org-a', category: 'residential', marketing_type: 'sale', is_auction: 0,
      address: 'CRM property', price: null, price_qualifier: null, bedrooms: null, bathrooms: null,
      status: 'draft', facts_json: '{}', fact_suggestions_json: '[]', fact_suggestions_job_id: null,
      facts_status: 'unconfirmed', revision: 1, created_at: timestamp, updated_at: timestamp,
    };
    let state: 'available' | 'missing' | 'unavailable' = 'available';
    const fetch = vi.fn(async (request: Request) => {
      expect(request.headers.get('x-crm-agency-id')).toBe('org-a');
      expect(request.headers.get('x-crm-user-id')).toBe('alice');
      if (state === 'unavailable') throw new Error('CRM unavailable');
      return state === 'available' ? Response.json({ result: property })
        : Response.json({ error: { code: 'not_found', message: 'Property not found.' } }, { status: 404 });
    });
    env.CRM = { fetch } as unknown as Fetcher;
    const propertyPath = `/api/drafts/property-details:${propertyId}`;
    const input = {
      kind: 'property-details', resourceId: propertyId, baseRevision: 1, revision: null,
      writeId: crypto.randomUUID(), data: { address: 'Working copy' },
    };
    expect((await app.fetch(accountRequest(propertyPath, 'PUT', input), env)).status).toBe(200);
    const instructionId = '01944444-0040-7444-8444-004444444446';
    const instructionPath = `/api/drafts/property-details:instruction:${instructionId}`;
    const instructionInput = {
      ...input,
      baseRevision: `p:1:i:${String(instructionId.length)}:${instructionId}:r:1`,
      writeId: crypto.randomUUID(),
    };
    expect((await app.fetch(accountRequest(instructionPath, 'PUT', instructionInput), env)).status).toBe(200);
    state = 'missing';
    expect((await app.fetch(accountRequest(propertyPath), env)).status).toBe(404);
    expect(await (await app.fetch(accountRequest('/api/drafts'), env)).json()).toEqual({ drafts: [] });
    state = 'unavailable';
    expect((await app.fetch(accountRequest(propertyPath), env)).status).toBe(503);
    expect((await app.fetch(accountRequest(path, 'PUT', draft('Private chat')), env)).status).toBe(200);
    const partial = await app.fetch(accountRequest('/api/drafts'), env);
    expect(partial.status).toBe(200);
    expect(await partial.json()).toMatchObject({ drafts: [{ id: 'chat:first' }], propertyDraftsUnavailable: true });
    env.ESTATE_GUIDED_ORGANISATIONS = 'org-a';
    Object.assign(stub, { todayWork: vi.fn(async () => [{ id: 'first', title: 'Chat', updatedAt: 1000, files: [] }]) });
    const today = await app.fetch(accountRequest('/api/today?section=work'), env);
    expect(today.status).toBe(200);
    expect(await today.json()).toMatchObject({ items: [{ id: 'first' }], drafts: [{ id: 'chat:first' }], propertyDraftsUnavailable: true });
    const insert = db.raw.prepare('INSERT INTO office_drafts(organisation_id,user_id,id,kind,resource_id,base_revision,revision,data_json,updated_at) VALUES(?,?,?,?,?,?,?,?,?)');
    for (let index = 0; index < 20; index += 1) insert.run('org-a', 'alice', `property-${index}`, 'property-details', `property-${index}`, 'null', crypto.randomUUID(), '{}', timestamp);
    fetch.mockClear();
    const duringOutage = await app.fetch(accountRequest('/api/drafts'), env);
    expect(await duringOutage.json()).toMatchObject({ drafts: [{ id: 'chat:first' }], propertyDraftsUnavailable: true });
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(8);
    expect(fetch).toHaveBeenCalled();
  });

  it('recovers a lost response without overwriting another device and deletes only the committed revision', async () => {
    const { env } = await environment();
    const first = draft('Initial text');
    const put = (input: ReturnType<typeof draft>) => app.fetch(accountRequest(path, 'PUT', input), env);
    const response = await put(first);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-office-organisation')).toBe('org-a');
    expect(await response.json()).toMatchObject({ draft: { revision: first.writeId, data: first.data } });
    expect(await (await put(first)).json()).toMatchObject({ draft: { revision: first.writeId } });
    expect((await put({ ...first, data: { text: 'Changed request' } })).status).toBe(409);

    const newer = draft('A second device edited this', first.writeId);
    expect((await put(newer)).status).toBe(200);
    expect(await (await put(draft('The first device continued editing', first.writeId))).json()).toMatchObject({
      code: 'draft_conflict', current: { revision: newer.writeId, data: newer.data },
    });
    const deletion = accountRequest(path, 'DELETE');
    deletion.headers.set('if-match', first.writeId);
    expect((await app.fetch(deletion, env)).status).toBe(409);
    const freshDeletion = accountRequest(path, 'DELETE');
    freshDeletion.headers.set('if-match', newer.writeId);
    const deleted = await app.fetch(freshDeletion, env);
    expect(deleted.status).toBe(204);
    expect(deleted.headers.get('x-office-organisation')).toBe('org-a');
    const missing = await app.fetch(accountRequest(path), env);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('x-office-organisation')).toBe('org-a');
  });

  it('rejects deeply nested JSON drafts without exhausting the validation stack', async () => {
    const { env } = await environment();
    const writeId = crypto.randomUUID();
    const nested = `${'['.repeat(500)}0${']'.repeat(500)}`;
    const body = `{"kind":"chat","resourceId":"first","baseRevision":null,"revision":null,"writeId":"${writeId}","data":{"nested":${nested}}}`;
    const request = new Request(accountRequest(path, 'PUT', draft('placeholder')), { body });

    const response = await app.fetch(request, env);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid request' });
  });

  it('keeps drafts private even from another administrator in the same organisation', async () => {
    const { env, db } = await environment();
    db.raw.prepare("INSERT INTO memberships VALUES ('org-a','bob','admin','active')").run();
    db.raw.prepare("UPDATE sessions SET organisation_id='org-a' WHERE user_id='bob'").run();
    expect((await app.fetch(accountRequest(path, 'PUT', draft('Alice private text')), env)).status).toBe(200);
    expect((await app.fetch(accountRequest(path, 'GET', undefined, 'bob'), env)).status).toBe(404);
    const bobList = await app.fetch(accountRequest('/api/drafts', 'GET', undefined, 'bob'), env);
    expect(await bobList.json()).toEqual({ drafts: [] });
    expect(await (await app.fetch(accountRequest('/api/drafts'), env)).json()).toMatchObject({ drafts: [{ id: 'chat:first' }] });
    const row = await (await app.fetch(accountRequest('/api/drafts'), env)).json<{ drafts: { data?: unknown }[] }>();
    expect(row.drafts[0]?.data).toBeUndefined();
  });

  it('expires old drafts and removes drafts on revocation', async () => {
    const { env, db } = await environment();
    expect((await app.fetch(accountRequest(path, 'PUT', draft('Temporary text')), env)).status).toBe(200);
    db.raw.prepare('UPDATE office_drafts SET updated_at=?').run(now() - 31 * 86400);
    expect((await app.fetch(accountRequest(path), env)).status).toBe(404);
    await purgeExpiredDrafts(env);
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM office_drafts').get()?.count).toBe(0);
    expect((await app.fetch(accountRequest(path, 'PUT', draft('More temporary text')), env)).status).toBe(200);
    db.raw.prepare("UPDATE memberships SET status='revoked' WHERE user_id='alice'").run();
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM office_drafts').get()?.count).toBe(0);
    expect((await app.fetch(accountRequest(path, 'PUT', draft('Revoked write')), env)).ok).toBe(false);
  });
});
