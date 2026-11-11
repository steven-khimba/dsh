import { describe, expect, it } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { accountRequest, environment } from './helpers.js';

const properties = '/api/estate-agents/properties';
type Property = { id: string; revision: number; workflow: { state: string } };
const property = async (response: Response) => (await response.json() as { property: Property }).property;

describe('guided agency workflow', () => {
  it('uses the same next step on Today, property lists and property details', async () => {
    const { env, db } = await environment();
    db.raw.prepare("INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES('org-a',1,1,'alice'),('org-b',1,1,'bob')").run();
    env.ESTATE_GUIDED_ORGANISATIONS = 'org-a';
    const create = await app.fetch(accountRequest(properties, 'POST', { address: 'New property', marketingType: 'sale' }), env);
    const { id } = await property(create);
    const today = await app.fetch(accountRequest('/api/today?section=attention'), env);
    expect(await today.json()).toMatchObject({ items: [{ propertyId: id, action: 'Add material', stage: 'assets' }] });
    const filtered = await app.fetch(accountRequest(`${properties}?workflow=attention`), env);
    expect(await filtered.json()).toMatchObject({ properties: [{ id, workflow: { state: 'materials' } }] });
    const detail = await property(await app.fetch(accountRequest(`${properties}/${id}`), env));
    expect(detail.workflow.state).toBe('materials');
    expect((await app.fetch(accountRequest('/api/today?section=attention', 'GET', undefined, 'bob'), env)).status).toBe(404);
  });

  it('replays concurrent creates and acknowledged edits without duplicating shared writes', async () => {
    const { env, db } = await environment();
    db.raw.prepare("INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES('org-a',1,1,'alice')").run();
    const send = (path: string, method: string, input: unknown, key: string) => {
      const request = accountRequest(path, method, input);
      request.headers.set('x-idempotency-key', key);
      return app.fetch(request, env);
    };
    const createKey = crypto.randomUUID();
    const body = { address: 'A shared listing', marketingType: 'sale' };
    const [first, replay] = await Promise.all([
      send(properties, 'POST', body, createKey),
      send(properties, 'POST', body, createKey),
    ]);
    expect([first.status, replay.status]).toEqual([201, 201]);
    const created = await property(first);
    expect((await property(replay)).id).toBe(created.id);
    expect((await send(properties, 'POST', { ...body, address: 'Another listing' }, createKey)).status).toBe(409);
    const updateKey = crypto.randomUUID();
    const update = () => send(`${properties}/${created.id}`, 'PATCH', { revision: 1, address: 'The corrected listing' }, updateKey);
    expect((await property(await update())).revision).toBe(2);
    expect((await property(await update())).revision).toBe(2);
    const invalid = await send(`${properties}/${created.id}`, 'PATCH', { revision: 1, address: 'Stale edit' }, crypto.randomUUID());
    expect(invalid.status).toBe(409);
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_properties').get()).toEqual({ count: 1 });
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_operation_receipts').get()).toEqual({ count: 2 });
  });
  it('keeps staged files private and attaches them once to an explicitly selected property', async () => {
    const { env, db } = await environment();
    db.raw.prepare("INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES('org-a',1,1,'alice'),('org-b',1,1,'bob')").run();
    env.FILES = { put: async () => null, delete: async () => {} } as unknown as R2Bucket;
    const materials = '/api/estate-agents/draft-material/assets';
    const operationId = crypto.randomUUID();
    const upload = () => {
      const request = accountRequest(materials, 'POST');
      const headers = new Headers(request.headers);
      headers.set('content-type', 'application/pdf');
      headers.set('x-asset-kind', 'particulars');
      headers.set('x-filename', 'details.pdf');
      headers.set('x-idempotency-key', operationId);
      return app.fetch(new Request(request.url, { method: 'POST', headers, body: '%PDF-1.7 fixture' }), env);
    };
    const staged = await upload();
    expect(staged.status).toBe(201);
    const { asset } = await staged.json() as { asset: { id: string } };
    expect(await (await upload()).json()).toMatchObject({ asset });
    expect(await (await app.fetch(accountRequest(materials, 'GET', undefined, 'bob'), env)).json()).toEqual({ assets: [] });
    const create = () => app.fetch(accountRequest(properties, 'POST', { address: 'A property for materials', marketingType: 'sale' }), env);
    const first = await property(await create()), second = await property(await create());
    const attach = (id: string, assetIds: string[]) => app.fetch(accountRequest(`${properties}/${id}/draft-material`, 'POST', { assetIds }), env);
    expect((await attach(first.id, [asset.id, crypto.randomUUID()])).status).toBe(409);
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_assets').get()).toEqual({ count: 0 });
    const attached = await attach(first.id, [asset.id]);
    expect(attached.status).toBe(200);
    expect(await attached.json()).toMatchObject({ assets: [asset] });
    expect((await attach(first.id, [asset.id])).status).toBe(200);
    expect((await attach(second.id, [asset.id])).status).toBe(409);
    expect(await (await app.fetch(accountRequest(materials), env)).json()).toEqual({ assets: [] });
    expect(db.raw.prepare('SELECT property_id FROM estate_assets WHERE id=?').get(asset.id)).toEqual({ property_id: first.id });
  });

});
