import { describe, expect, it } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { estateTodayAttentionCatalogueLimit, estateWorkflow, estateWorkflowRows, type EstateWorkflowRow } from '../apps/gateway/src/estate-workflow.js';
import type { CrmPropertyRow } from '../apps/gateway/src/crm-property-store.js';
import type { Env } from '../apps/gateway/src/types.js';
import { accountRequest as baseAccountRequest, environment } from './helpers.js';

const properties = '/api/estate-agents/properties';
type Property = { id: string; revision: number; workflow: { state: string } };
const property = async (response: Response) => (await response.json() as { property: Property }).property;
function accountRequest(path:string,method='GET',body?:unknown,user='alice'){
  const request=baseAccountRequest(path,method,body,user);
  const canonicalMutation=(method==='POST'&&path===properties)
    ||(method==='PATCH'&&path.startsWith(`${properties}/`))
    ||(method==='POST'&&path.startsWith(`${properties}/`)&&path.endsWith('/facts/confirm'));
  if(canonicalMutation)request.headers.set('x-idempotency-key',crypto.randomUUID());
  return request;
}

type CrmProperty = {
  id:string; organisation_id:string; category:null; marketing_type:'sale'|'letting'; is_auction:number;
  address:string; price:null; price_qualifier:null; bedrooms:null; bathrooms:null; status:'draft';
  facts_json:string; fact_suggestions_json:string; fact_suggestions_job_id:null; facts_status:'unconfirmed';
  revision:number; created_at:number; updated_at:number;
};

function attachPropertyCrm(env: Awaited<ReturnType<typeof environment>>['env']) {
  const rows = new Map<string, CrmProperty>();
  const receipts = new Map<string, { fingerprint:string; row:CrmProperty }>();
  env.CRM = { fetch: async (request: Request) => {
    const operation = new URL(request.url).pathname.split('/').at(-1)!;
    const organisationId = request.headers.get('x-crm-agency-id')!;
    const body = await request.json() as { input:Record<string,unknown>; idempotencyKey?:string };
    const reply = (result:unknown, status=200) => Response.json(status<400?{ result }:{ error:result }, { status });
    if (operation === 'property.marketing.list' || operation === 'property.marketing.workflow.list') {
      const query = String(body.input.query??'').toLowerCase();
      const matches=[...rows.values()].filter(row=>row.organisation_id===organisationId&&row.address.toLowerCase().includes(query));
      return reply({ properties:operation==='property.marketing.workflow.list'
        ?matches.map(({id,organisation_id,address,status,fact_suggestions_job_id,facts_status,revision,updated_at})=>({
          id,organisation_id,address,status,fact_suggestions_job_id,facts_status,revision,updated_at,
        }))
        :matches, next:null });
    }
    if (operation === 'property.marketing.get') {
      const row = rows.get(String(body.input.id));
      return row?.organisation_id===organisationId?reply(row):reply({ message:'Property not found' },404);
    }
    if (operation === 'property.marketing.create') {
      const fingerprint=JSON.stringify(body.input),key=`${organisationId}:${operation}:${body.idempotencyKey}`;
      const prior=receipts.get(key);
      if(prior)return prior.fingerprint===fingerprint?reply(prior.row):reply({message:'This idempotency key belongs to another operation'},409);
      const ts=Date.now(),input=body.input,id=crypto.randomUUID();
      const row:CrmProperty={id,organisation_id:organisationId,category:null,marketing_type:input.marketingType as 'sale'|'letting',is_auction:Number(input.isAuction??false),address:String(input.address),price:null,price_qualifier:null,bedrooms:null,bathrooms:null,status:'draft',facts_json:JSON.stringify(input.facts??{}),fact_suggestions_json:'[]',fact_suggestions_job_id:null,facts_status:'unconfirmed',revision:1,created_at:ts,updated_at:ts};
      rows.set(id,row);receipts.set(key,{fingerprint,row});return reply(row);
    }
    if (operation === 'property.marketing.update') {
      const fingerprint=JSON.stringify(body.input),key=`${organisationId}:${operation}:${body.idempotencyKey}`;
      const prior=receipts.get(key);
      if(prior)return prior.fingerprint===fingerprint?reply(prior.row):reply({message:'This idempotency key belongs to another operation'},409);
      const row=rows.get(String(body.input.id));
      if(!row||row.organisation_id!==organisationId)return reply({message:'Property not found'},404);
      if(row.revision!==body.input.expectedRevision)return reply({message:'Property revision changed'},409);
      const changes=body.input.changes as {address?:string};
      const updated={...row,...(changes.address?{address:changes.address}:{}),revision:row.revision+1,updated_at:Date.now()};
      rows.set(row.id,updated);receipts.set(key,{fingerprint,row:updated});return reply(updated);
    }
    return reply({message:'Unsupported operation'},404);
  } } as Fetcher;
  return rows;
}

describe('guided agency workflow', () => {
  it('reads independent local workflow projections concurrently after campaigns resolve', async () => {
    let releaseJobs!: () => void;
    const jobsBlocked = new Promise<void>(resolve => { releaseJobs = resolve; });
    const started = new Set<string>();
    const statement = (sql: string) => ({
      bind: (..._values: unknown[]) => ({
        async all<T>() {
          if (sql.includes('FROM estate_campaigns campaign')) return { results: [] as T[] };
          if (sql.includes('FROM json_each(?) target')) {
            started.add('jobs');
            await jobsBlocked;
            return { results: [] as T[] };
          }
          if (sql.includes('FROM estate_assets')) {
            started.add('assets');
            return { results: [] as T[] };
          }
          throw new Error(`Unexpected all query: ${sql}`);
        },
        async first<T>() {
          if (sql.includes('FROM estate_brand_versions')) {
            started.add('brand');
            return null as T | null;
          }
          throw new Error(`Unexpected first query: ${sql}`);
        },
      }),
    });
    const env = { DB: { prepare: statement } } as unknown as Env;
    const property = {
      id: 'property-1', status: 'draft', facts_status: 'unconfirmed', revision: 1,
      fact_suggestions_job_id: null,
    } as CrmPropertyRow;

    const rows = estateWorkflowRows(env, 'org-a', [property]);
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(new Set(['jobs', 'brand', 'assets']));
    releaseJobs();
    await expect(rows).resolves.toMatchObject(new Map([['property-1', { workflow_has_assets: false }]]));
  });

  it('returns the job that belongs to the selected workflow state', () => {
    const base: EstateWorkflowRow = {
      status: 'draft', facts_status: 'unconfirmed', revision: 2, fact_suggestions_job_id: null,
      workflow_campaign_id: 'campaign-1', workflow_campaign_status: 'generating',
      workflow_campaign_property_revision: 2, workflow_campaign_brand_version_id: 'brand-1',
      workflow_active_brand_id: 'brand-1', workflow_marketing_job_id: 'marketing-job',
      workflow_marketing_job_status: 'running', workflow_extraction_job_id: 'extraction-job',
      workflow_extraction_job_status: 'running', workflow_issues: null, workflow_has_assets: true,
    };

    expect(estateWorkflow(base)).toMatchObject({ state: 'extracting', jobId: 'extraction-job' });
    expect(estateWorkflow({ ...base, facts_status: 'confirmed', workflow_extraction_job_status: null }))
      .toMatchObject({ state: 'rendering', jobId: 'marketing-job' });
  });

  it('uses the canonical marketing workflow consistently on Today, property lists and details', async () => {
    const { env, db } = await environment();
    attachPropertyCrm(env);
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

  it('uses the approved canonical marketing bridge for Today in a catalogue-only agency', async () => {
    const { env, db } = await environment();
    db.raw.prepare("INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES('org-a',1,1,'alice')").run();
    db.raw.prepare(`INSERT INTO estate_brand_versions
      (id,organisation_id,version,status,created_by,created_at,activated_by,activated_at)
      VALUES('brand-active','org-a',1,'active','alice',1,'alice',1)`).run();
    db.raw.prepare(`INSERT INTO estate_campaigns
      (id,organisation_id,property_id,brand_version_id,version,property_revision,status,created_by,created_at,updated_by,updated_at)
      VALUES('campaign-ready','org-a','property-1','brand-active',1,2,'ready','alice',1,'alice',1)`).run();
    env.ESTATE_GUIDED_ORGANISATIONS = 'org-a';
    const operations: string[] = [];
    env.CRM = { fetch: async (request: Request) => {
      const operation = new URL(request.url).pathname.split('/').at(-1)!;
      operations.push(operation);
      if (operation !== 'property.marketing.workflow.list') {
        return Response.json({ error: { message: 'CRM operation not found.' } }, { status: 404 });
      }
      return Response.json({ result: { properties: [{
        id: 'property-1', organisation_id: 'org-a', address: '18 Main Street, Dublin', status: 'facts_confirmed',
        fact_suggestions_job_id: null, facts_status: 'confirmed', revision: 2, updated_at: 2,
      }], next: null } });
    } } as Fetcher;

    const response = await app.fetch(accountRequest('/api/today?section=attention'), env);

    expect(response.status).toBe(200);
    expect(response.headers.get('server-timing')).toMatch(
      /^today_membership;dur=\d+\.\d, today_config;dur=\d+\.\d, today_crm;dur=\d+\.\d, today_workflow;dur=\d+\.\d, total;dur=\d+\.\d$/u,
    );
    expect(await response.json()).toMatchObject({ attentionIncomplete: false, attentionScanned: 1, items: [{
      propertyId: 'property-1', address: '18 Main Street, Dublin',
      action: 'Review marketing pack', stage: 'campaign',
    }] });
    expect(operations).toEqual(['property.marketing.workflow.list']);
  });

  it('keeps social videos out of the ordinary marketing-pack workflow', async () => {
    const { env, db } = await environment();
    db.raw.prepare("INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES('org-a',1,1,'alice')").run();
    db.raw.prepare(`INSERT INTO estate_brand_versions
      (id,organisation_id,version,status,created_by,created_at,activated_by,activated_at)
      VALUES('brand-active','org-a',1,'active','alice',1,'alice',1)`).run();
    const insertCampaign = db.raw.prepare(`INSERT INTO estate_campaigns
      (id,organisation_id,property_id,brand_version_id,version,property_revision,status,content_json,created_by,created_at,updated_by,updated_at)
      VALUES(?, 'org-a', ?, 'brand-active', ?, 1, ?, ?, 'alice', ?, 'alice', ?)`);
    insertCampaign.run('pack-ready', 'property-mixed', 1, 'ready', '{}', 1, 1);
    insertCampaign.run('video-newer', 'property-mixed', 2, 'generating', '{"kind":"social_video"}', 2, 2);
    insertCampaign.run('video-only', 'property-video-only', 1, 'ready', '{"kind":"social_video"}', 1, 1);
    const crmRows = new Map(['property-mixed', 'property-video-only'].map((id, index) => [id, {
      id, organisation_id: 'org-a', category: 'residential', marketing_type: 'sale', is_auction: 0,
      address: `${index + 1} Main Street`, price: 500000, price_qualifier: null, bedrooms: 3, bathrooms: 2,
      status: 'facts_confirmed', facts_json: '{}', fact_suggestions_json: '[]', fact_suggestions_job_id: null,
      facts_status: 'confirmed', revision: 1, created_at: 1, updated_at: 1,
    }]));
    env.CRM = { fetch: async (request: Request) => {
      const operation = new URL(request.url).pathname.split('/').at(-1)!;
      const body = await request.json() as { input: { id?: string } };
      if (operation === 'property.marketing.get') {
        const row = crmRows.get(body.input.id ?? '');
        return row
          ? Response.json({ result: row })
          : Response.json({ error: { message: 'Property not found' } }, { status: 404 });
      }
      return Response.json({ error: { message: 'CRM operation not found' } }, { status: 404 });
    } } as Fetcher;

    const mixed = await property(await app.fetch(accountRequest(`${properties}/property-mixed`), env));
    const videoOnly = await property(await app.fetch(accountRequest(`${properties}/property-video-only`), env));

    expect(mixed.workflow).toMatchObject({ state: 'review', campaignId: 'pack-ready' });
    expect(videoOnly.workflow).toMatchObject({ state: 'generate' });
    expect(videoOnly.workflow).not.toHaveProperty('campaignId');
  });

  it('returns an authorised bounded preview instead of failing or claiming full coverage above 2,000 properties', async () => {
    const { env, db } = await environment();
    db.raw.prepare("INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES('org-a',1,1,'alice')").run();
    env.ESTATE_GUIDED_ORGANISATIONS = 'org-a';
    const catalogue = Array.from({ length: 2_501 }, (_, index) => ({
      id: `property-${String(index).padStart(4, '0')}`, organisation_id: 'org-a', address: `${index} Main Street`,
      status: 'draft' as const, fact_suggestions_job_id: null, facts_status: 'unconfirmed' as const,
      revision: 1, updated_at: index,
    }));
    let calls = 0;
    env.CRM = { fetch: async (request: Request) => {
      calls += 1;
      expect(new URL(request.url).pathname).toBe('/crm/v1/operations/property.marketing.workflow.list');
      expect(request.headers.get('x-crm-agency-id')).toBe('org-a');
      expect(request.headers.get('x-crm-user-id')).toBe('alice');
      const body = await request.json() as { input: { after?: string; limit?: number } };
      expect(body.input).toEqual({ limit: estateTodayAttentionCatalogueLimit });
      const page = catalogue.slice(0, body.input.limit);
      return Response.json({ result: { properties: page, next: page.at(-1)!.id } });
    } } as Fetcher;

    const response = await app.fetch(accountRequest('/api/today?section=attention'), env);

    expect(response.status).toBe(200);
    const result = await response.json() as { attentionIncomplete: boolean; attentionScanned: number; items: Array<{ propertyId: string }> };
    expect(result).toMatchObject({ attentionIncomplete: true, attentionScanned: estateTodayAttentionCatalogueLimit });
    expect(result.items).toHaveLength(6);
    expect(result.items.map(item => item.propertyId)).toEqual([
      'property-0031', 'property-0030', 'property-0029', 'property-0028', 'property-0027', 'property-0026',
    ]);
    expect(calls).toBe(1);
  });

  it('replays concurrent creates and acknowledged edits without duplicating shared writes', async () => {
    const { env, db } = await environment();
    const crmProperties=attachPropertyCrm(env);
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
    expect(crmProperties.size).toBe(1);
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_operation_receipts').get()).toEqual({ count: 0 });
  });
  it('keeps staged files private and attaches them once to an explicitly selected property', async () => {
    const { env, db } = await environment();
    attachPropertyCrm(env);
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
    const attachPath = `${properties}/${first.id}/draft-material`;
    const command = accountRequest(attachPath, 'POST');
    expect((await app.fetch(new Request(command, { body: JSON.stringify({ assetIds: [asset.id], padding: 'x'.repeat(8 * 1024) }) }), env)).status).toBe(413);
    expect((await app.fetch(new Request(command, { body: '{"assetIds":' }), env)).status).toBe(400);
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_assets').get()).toEqual({ count: 0 });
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
