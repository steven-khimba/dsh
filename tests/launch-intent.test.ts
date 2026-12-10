import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { accountRequest, environment } from './helpers.js';
import { now } from '../apps/gateway/src/security.js';

async function enter(env: Awaited<ReturnType<typeof environment>>['env'], input: unknown) {
  const launched = await app.fetch(accountRequest('/api/workspace/launch', 'POST', input), env);
  expect(launched.status).toBe(200);
  const { url } = await launched.json() as { url: string };
  const response = await app.fetch(new Request(url), env);
  expect(response.status).toBe(303);
  return { origin: new URL(url).origin, cookie: response.headers.get('set-cookie')!.split(';')[0]!, url };
}

describe('office launch destinations', () => {
  it('opens and binds a private off-file case without reading the property catalogue', async () => {
    const { env, stub } = await environment();
    const valuationId = '019aa333-3333-4333-8333-333333333333';
    const crm = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/crm/v1/operations/valuation.case.get');
      expect(request.headers.get('x-crm-agency-id')).toBe('org-a');
      expect(request.headers.get('x-crm-user-id')).toBe('alice');
      expect(await request.json()).toEqual({ input: { id: valuationId } });
      return Response.json({ result: { id: valuationId, revision: 3, data: {
        propertyId: null, suppliedSubject: { address: 'Private off-file address', eircode: null, propertyType: null },
        purpose: 'Market valuation', status: 'draft',
      } } });
    });
    env.CRM = { fetch: crm } as unknown as Fetcher;
    const { origin, cookie, url } = await enter(env, { intent: 'valuation', valuationId });
    expect(url).not.toContain('Private');
    const headers = { cookie, origin, 'content-type': 'application/json' };
    const pending = await (await app.fetch(new Request(`${origin}/office-launch-intent`, { method: 'POST', headers }), env))
      .json<{ intent: unknown; receipt: string }>();
    expect(pending.intent).toMatchObject({ intent: 'valuation', valuationId, valuationRevision: 3 });
    expect(JSON.stringify(pending)).not.toContain('Private off-file address');
    const bind = (receipt: string) => app.fetch(new Request(`${origin}/sessions/valuation-draft/valuation-binding`, {
      method: 'POST', headers, body: JSON.stringify({ receipt }),
    }), env);
    expect((await bind('forged-receipt')).status).toBe(409);
    expect(await (await bind(pending.receipt)).json()).toMatchObject({
      sessionId: 'valuation-draft', prompt: expect.stringContaining('standalone valuation draft'),
    });
    expect(stub.bindValuationDraftSession).toHaveBeenCalledExactlyOnceWith(valuationId, expect.any(String), 'valuation-draft', undefined);
    expect(crm).toHaveBeenCalledTimes(2);

    stub.valuationDraftSession.mockResolvedValueOnce('valuation-draft');
    const resumed = await enter(env, { intent: 'valuation', valuationId });
    expect(await (await app.fetch(new Request(`${origin}/office-launch-intent`, {
      method: 'POST', headers: { cookie: resumed.cookie, origin },
    }), env)).json()).toMatchObject({ intent: { sessionId: 'valuation-draft' } });
  });

  it('requires current valuation case access before reopening a private case draft', async () => {
    const { env, stub } = await environment();
    env.CRM = { fetch: vi.fn(async () => new Response(null, { status: 403 })) } as unknown as Fetcher;
    const response = await app.fetch(accountRequest('/api/workspace/launch', 'POST', {
      intent: 'valuation', valuationId: '019aa333-3333-4333-8333-333333333333',
    }), env);
    expect(response.status).toBe(404);
    expect(stub.valuationDraftSession).not.toHaveBeenCalled();
    expect(stub.launch).not.toHaveBeenCalled();
  });

  it('rechecks a formal case on prefill and returns only the reviewable prospect fields', async () => {
    const { env, stub } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    const token = '019aa333-3333-4333-8333-333333333333';
    const valuationId = '019aa444-4444-4444-8444-444444444444';
    let caseAccess = true;
    const crm = vi.fn(async (request: Request) => {
      if (new URL(request.url).pathname.endsWith('/agency.access.get')) {
        return Response.json({ result: { releaseScope: 'full', peopleEnabled: true } });
      }
      expect(new URL(request.url).pathname).toMatch(/valuation\.case\.get$/u);
      if (!caseAccess) return new Response(null, { status: 403 });
      return Response.json({ result: { id: valuationId, revision: 3, data: {
        propertyId: null, suppliedSubject: { address: 'Off-file address', eircode: null, propertyType: 'House' },
        purpose: 'Market valuation', status: 'draft', clientPartyId: 'client-identifier', issuedVersionId: 'signed-report-identifier',
      } } });
    });
    env.CRM = { fetch: crm } as unknown as Fetcher;
    stub.valuationEnquiryHandoff.mockResolvedValue({ valuationId, propertyId: null });
    const get = () => app.fetch(accountRequest(`/api/workspace/valuation-enquiry-prefill/${token}`, 'GET'), env);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await get();
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(await response.json()).toEqual({ address: 'Off-file address', eircode: null, propertyType: 'House', purpose: 'Market valuation', propertyId: null });
    }
    expect(stub.valuationEnquiryHandoff).toHaveBeenCalledWith(token);
    caseAccess = false;
    expect((await get()).status).toBe(404);
  });

  it('returns the actual user theme and CRM access fields in workspace context', async () => {
    const { env, db } = await environment();
    env.CRM = { fetch: vi.fn(async () => Response.json({ error: { code: 'not_found', message: 'CRM operation not found.' } }, { status: 404 })) } as any;
    db.raw.exec(`CREATE TABLE crm_agencies (
      agency_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, release_scope TEXT NOT NULL,
      release_approved_at TEXT, release_approved_by TEXT
    ); CREATE TABLE crm_full_release_approvals (
      agency_id TEXT PRIMARY KEY, approved_at TEXT NOT NULL, approved_by TEXT NOT NULL
    )`);
    db.raw.prepare("INSERT INTO crm_agencies VALUES('org-a',1,'catalogue_demo',NULL,NULL)").run();
    db.raw.prepare("INSERT INTO user_preferences(user_id,appearance,updated_at) VALUES('alice','dark',?)").run(Date.now());
    const { origin, cookie } = await enter(env, { intent: 'new' });

    const response = await app.fetch(new Request(`${origin}/office-context`, { headers: { cookie } }), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      theme: { appearance: 'dark' },
      crmScope: 'catalogue_demo', crmPeopleEnabled: false, websiteEnabled: true,
    });
    db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();
    expect(await (await app.fetch(new Request(`${origin}/office-context`, { headers: { cookie } }), env)).json())
      .toMatchObject({ websiteEnabled: true });
  });

  it('accepts only canonical Website account destinations for CRM agency owners and admins', async () => {
    const { env, db } = await environment();
    env.CRM = { fetch: vi.fn(async () => Response.json({
      error: { code: 'not_found', message: 'CRM operation not found.' },
    }, { status: 404 })) } as any;
    db.raw.exec(`CREATE TABLE crm_agencies (
      agency_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, release_scope TEXT NOT NULL,
      release_approved_at TEXT, release_approved_by TEXT
    ); CREATE TABLE crm_full_release_approvals (
      agency_id TEXT PRIMARY KEY, approved_at TEXT NOT NULL, approved_by TEXT NOT NULL
    )`);
    db.raw.prepare("INSERT INTO crm_agencies VALUES('org-a',1,'catalogue_demo',NULL,NULL)").run();
    const launch = (destination: string) => app.fetch(accountRequest('/api/workspace/launch', 'POST', {
      intent: 'account', section: 'website', destination,
    }), env);
    for (const destination of ['#website', '#website/pages', '#website/news', '#website/settings', '#website/submissions']) {
      expect((await launch(destination)).status).toBe(200);
    }
    for (const destination of ['#website/other', '#website/../settings', '#website/news/anything']) {
      expect((await launch(destination)).status).toBe(400);
    }
    db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-a' AND user_id='alice'").run();
    expect((await launch('#website/pages')).status).toBe(403);
    expect((await launch('#website/submissions')).status).toBe(200);
    expect((await launch('#website')).status).toBe(200);
    db.raw.prepare("UPDATE memberships SET role='owner' WHERE organisation_id='org-a' AND user_id='alice'").run();
    db.raw.prepare("UPDATE crm_agencies SET enabled=0 WHERE agency_id='org-a'").run();
    expect((await launch('#website/pages')).status).toBe(403);
  });

  it('reports configured web capabilities without disclosing provider credentials', async () => {
    const { env } = await environment();
    const { origin, cookie } = await enter(env, { intent: 'new' });
    const read = async () => (await app.fetch(new Request(`${origin}/office-context`, { headers: { cookie } }), env)).json();
    expect(await read()).toMatchObject({ capabilities: {
      webSearch: false, webFetch: false, liveVoice: false, liveVoiceTranscription: false,
    } });
    env.MODEL_PROVIDER = 'openrouter';
    env.OPENROUTER_MODEL = 'test-model';
    expect(await read()).toMatchObject({ capabilities: { webSearch: false, webFetch: false } });
    env.OPENROUTER_API_KEY = 'private-provider-secret';
    const enabled = await read();
    expect(enabled).toMatchObject({ capabilities: { webSearch: true, webFetch: true } });
    expect(JSON.stringify(enabled)).not.toContain(env.OPENROUTER_API_KEY);
    env.LIVE_VOICE_OPENAI_API_KEY = 'private-voice-secret';
    env.LIVE_VOICE_ORGANISATIONS = 'org-a';
    expect(await read()).toMatchObject({ capabilities: { liveVoice: true, liveVoiceTranscription: true } });
  });
  it('keeps a draft private and available until the client acknowledges it', async () => {
    const { env, db } = await environment();
    const intent = { intent: 'new', prompt: 'Draft my confidential meeting notes' };
    const { origin, cookie, url } = await enter(env, intent);
    expect(url).not.toContain('confidential');
    expect(db.raw.prepare("SELECT * FROM workspace_sessions WHERE kind='ticket'").all()).toHaveLength(0);
    const request = () => new Request(`${origin}/office-launch-intent`, { method: 'POST', headers: { cookie, origin } });
    const first = await app.fetch(request(), env);
    const pending = await first.json() as { intent: unknown; receipt: string };
    expect(pending).toEqual({ intent, receipt: expect.any(String) });
    expect(first.headers.get('cache-control')).toContain('no-store');
    expect(await (await app.fetch(request(), env)).json()).toEqual(pending);
    expect(db.raw.prepare('SELECT launch_intent FROM workspace_sessions').get()?.launch_intent).not.toBeNull();
    const acknowledge = () => new Request(`${origin}/office-launch-intent`, {
      method: 'DELETE', headers: { cookie, origin, 'x-office-launch-receipt': pending.receipt },
    });
    expect((await app.fetch(acknowledge(), env)).status).toBe(204);
    expect((await app.fetch(acknowledge(), env)).status).toBe(204);
    expect(await (await app.fetch(request(), env)).json()).toEqual({ intent: null });
    expect(db.raw.prepare('SELECT launch_intent FROM workspace_sessions').get()?.launch_intent).toBeNull();
  });
  it('atomically gives one browser tab ownership of a pending launch', async () => {
    const { env, db } = await environment();
    const intent = { intent: 'new', prompt: 'Create this only once' };
    const { origin, cookie } = await enter(env, intent);
    const read = (claim?: string) => app.fetch(new Request(`${origin}/office-launch-intent`, {
      method: 'POST', headers: { cookie, origin, ...(claim ? { 'x-office-launch-claim': claim } : {}) },
    }), env);
    const firstClaim = '019aa111-1111-4111-8111-111111111111';
    const secondClaim = '019aa222-2222-4222-8222-222222222222';

    const first = await (await read(firstClaim)).json() as { intent: unknown; receipt: string; claimed: boolean };
    expect(first).toEqual({ intent, receipt: expect.any(String), claimed: true });
    const stored = String(db.raw.prepare('SELECT launch_intent FROM workspace_sessions').get()?.launch_intent);
    expect(stored).toContain('__officeLaunchClaim');

    const contender = await (await read(secondClaim)).json();
    expect(contender).toEqual({ intent, receipt: first.receipt, claimed: false, retryAfterMs: expect.any(Number) });
    expect(JSON.stringify(contender)).not.toContain('__officeLaunchClaim');

    const wrongAcknowledgement = await app.fetch(new Request(`${origin}/office-launch-intent`, {
      method: 'DELETE', headers: {
        cookie, origin, 'x-office-launch-receipt': first.receipt, 'x-office-launch-claim': secondClaim,
      },
    }), env);
    expect(wrongAcknowledgement.status).toBe(409);
    expect((await read()).status).toBe(200);

    const acknowledged = await app.fetch(new Request(`${origin}/office-launch-intent`, {
      method: 'DELETE', headers: {
        cookie, origin, 'x-office-launch-receipt': first.receipt, 'x-office-launch-claim': firstClaim,
      },
    }), env);
    expect(acknowledged.status).toBe(204);
    expect(await (await read()).json()).toEqual({ intent: null });
  });
  it('cannot acknowledge a newer launch using an older browser-session receipt', async () => {
    const { env } = await environment();
    const first = await enter(env, { intent: 'new', prompt: 'First draft' });
    const read = (launch: typeof first) => app.fetch(new Request(`${launch.origin}/office-launch-intent`, {
      method: 'POST', headers: { cookie: launch.cookie, origin: launch.origin },
    }), env);
    const { receipt } = await (await read(first)).json() as { receipt: string };
    const second = await enter(env, { intent: 'new', prompt: 'Second draft' });
    const result = await app.fetch(new Request(`${second.origin}/office-launch-intent`, {
      method: 'DELETE', headers: { cookie: second.cookie, origin: second.origin, 'x-office-launch-receipt': receipt },
    }), env);
    expect(result.status).toBe(409);
    expect(await (await read(second)).json()).toMatchObject({ intent: { intent: 'new', prompt: 'Second draft' } });
  });
  it('only resumes conversations belonging to the private workspace', async () => {
    const { env, stub } = await environment();
    expect((await app.fetch(accountRequest('/api/workspace/launch', 'POST', { sessionId: 'someone-elses-session' }), env)).status).toBe(404);
    expect(stub.launch).not.toHaveBeenCalled();
    stub.hasSession.mockResolvedValue(true);
    const { origin, cookie } = await enter(env, { sessionId: 'owned-session' });
    expect(await (await app.fetch(new Request(`${origin}/office-launch-intent`, { method: 'POST', headers: { cookie, origin } }), env)).json()).toMatchObject({ intent: { sessionId: 'owned-session' } });
  });
  it('carries a Properties launch through the workspace ticket', async () => {
    const { env } = await environment();
    const { origin, cookie } = await enter(env, { intent: 'properties' });
    const response = await app.fetch(new Request(`${origin}/office-launch-intent`, { method: 'POST', headers: { cookie, origin } }), env);
    expect(await response.json()).toMatchObject({ intent: { intent: 'properties' }, receipt: expect.any(String) });
  });
  it('carries an exact static account destination without a model connection', async () => {
    const { env, stub } = await environment();
    delete (env as Partial<typeof env>).DEEPSEEK_API_KEY;
    const intent = {
      intent: 'account', section: 'work', destination: '#work/files',
    };
    const { origin, cookie } = await enter(env, intent);
    const response = await app.fetch(new Request(`${origin}/office-launch-intent`, {
      method: 'POST', headers: { cookie, origin },
    }), env);
    expect(await response.json()).toMatchObject({ intent, receipt: expect.any(String) });
    expect(stub.hasSession).not.toHaveBeenCalled();
    expect(stub.bindPropertySession).not.toHaveBeenCalled();
  });
  it('carries a calendar view and date through an account launch', async () => {
    const { env } = await environment();
    const intent = { intent: 'account', section: 'calendar', destination: '#calendar/week/2026-11-13' };
    const { origin, cookie } = await enter(env, intent);
    const response = await app.fetch(new Request(`${origin}/office-launch-intent`, { method: 'POST', headers: { cookie, origin } }), env);
    expect(await response.json()).toMatchObject({ intent });
    for (const destination of ['#calendar/week/2026-02-31', '#calendar/year/2026-11-13', '#calendar/day/../../settings']) {
      expect((await app.fetch(accountRequest('/api/workspace/launch', 'POST', { intent: 'account', section: 'calendar', destination }), env)).status).toBe(400);
    }
  });
  it('fences entity destinations to the active workspace organisation even when another membership exists', async () => {
    const { env, db, stub } = await environment();
    const input = { intent: 'account', section: 'people', destination: '#people/org-b/person-1' };
    expect((await app.fetch(accountRequest('/api/workspace/launch', 'POST', input), env)).status).toBe(403);
    db.raw.prepare('INSERT INTO memberships(organisation_id,user_id,role,status) VALUES(?,?,?,?)').run('org-b', 'alice', 'member', 'active');
    expect((await app.fetch(accountRequest('/api/workspace/launch', 'POST', input), env)).status).toBe(403);
    expect(stub.initialise).not.toHaveBeenCalled();
    expect(stub.launch).not.toHaveBeenCalled();
  });
  it('validates encoded canonical route segments and fences the decoded organisation', async () => {
    const { env, db } = await environment();
    const time = now();
    db.raw.prepare('INSERT INTO organisations VALUES(?,?,?,?,NULL)').run('org:one', 'Encoded agency', 2, time);
    db.raw.prepare('INSERT INTO memberships(organisation_id,user_id,role,status) VALUES(?,?,?,?)').run('org:one', 'alice', 'owner', 'active');
    db.raw.prepare("UPDATE sessions SET organisation_id='org:one' WHERE user_id='alice'").run();
    db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,1,?,?)')
      .run('org:one', time, 'alice');
    const launch = (section: string, destination: string) => app.fetch(accountRequest('/api/workspace/launch', 'POST', {
      intent: 'account', section, destination,
    }, 'alice', 'org:one'), env);
    expect((await launch('properties', '#properties/org%3Aone/property%3A42/instructions/instruction%3A9/overview')).status).toBe(200);
    // A valid People destination gets as far as the existing feature gate.
    expect((await launch('people', '#people/org%3Aone/person%3A42')).status).toBe(403);
    expect((await launch('properties', '#properties/org%3Aother/property%3A42')).status).toBe(403);
    for (const destination of [
      '#properties/org%3Aone/%2E%2E%2Fother', '#properties/org%3Aone/property%252Fother',
      '#properties/org%3Aone/property%5Cother', '#properties/org%3Aone/property%ZZ',
    ]) expect((await launch('properties', destination)).status).toBe(400);
  });
  it.each(['owner', 'member'])('keeps the disabled-estate Properties setup reachable for an %s while gating records and creation', async role => {
    const { env, db, stub } = await environment();
    db.raw.prepare("UPDATE memberships SET role=? WHERE organisation_id='org-a' AND user_id='alice'").run(role);
    const root = await app.fetch(accountRequest('/api/workspace/launch', 'POST', {
      intent: 'account', section: 'properties', destination: '#properties',
    }), env);
    expect(root.status).toBe(200);
    for (const destination of ['#properties/new', '#properties/org-a/property-1/overview']) {
      expect((await app.fetch(accountRequest('/api/workspace/launch', 'POST', {
        intent: 'account', section: 'properties', destination,
      }), env)).status).toBe(403);
    }
    expect(stub.warm).toHaveBeenCalledOnce();
    expect(stub.launch).not.toHaveBeenCalled();
  });
  it('verifies and binds an instruction-scoped property launch', async () => {
    const { env, stub } = await environment();
    const crmFetch = vi.fn(async () => Response.json({ result: {
      property: { id: 'property-1', revision: 11 }, selectedInstruction: { id: 'instruction-1', revision: 4 },
      instructions: [], counts: {},
    } }));
    env.CRM = { fetch: crmFetch } as any;
    const launch = await enter(env, {
      intent: 'property', propertyId: 'property-1', instructionId: 'instruction-1', prompt: 'Prepare the viewing follow-up',
    });
    const pending = await (await app.fetch(new Request(`${launch.origin}/office-launch-intent`, {
      method: 'POST', headers: { cookie: launch.cookie, origin: launch.origin },
    }), env)).json() as { intent: Record<string, unknown>; receipt: string };
    expect(pending.intent).toEqual({
      intent: 'property', propertyId: 'property-1', propertyRevision: 11,
      instructionId: 'instruction-1', instructionRevision: 4, prompt: 'Prepare the viewing follow-up',
    });
    const claimed = await app.fetch(new Request(`${launch.origin}/office-launch-intent`, {
      method: 'POST', headers: {
        cookie: launch.cookie, origin: launch.origin,
        'x-office-launch-claim': '019aa333-3333-4333-8333-333333333333',
      },
    }), env);
    expect(await claimed.json()).toMatchObject({ claimed: true, intent: pending.intent });

    const bound = await app.fetch(new Request(`${launch.origin}/sessions/new-private-session/property-binding`, {
      method: 'POST', headers: { cookie: launch.cookie, origin: launch.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ propertyId: 'property-1', instructionId: 'instruction-1', receipt: pending.receipt, bindingMode: 'launch' }),
    }), env);

    expect(bound.status).toBe(200);
    expect(stub.bindPropertySession).toHaveBeenCalledWith({
      sessionId: 'new-private-session', propertyId: 'property-1', propertyRevision: 11,
      instructionId: 'instruction-1', instructionRevision: 4, receipt: pending.receipt, bindingMode: 'launch',
    });
    expect(crmFetch).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['an invalid envelope', () => Response.json({ result: { property: { id: 'property-1', revision: 'wrong' }, selectedInstruction: null } })],
    ['unreadable JSON', () => new Response('{', { headers: { 'content-type': 'application/json' } })],
    ['an oversized response', () => new Response('x'.repeat(1024 * 1024 + 1))],
  ])('treats %s from CRM as an upstream failure', async (_case, response) => {
    const { env, stub } = await environment();
    env.CRM = { fetch: vi.fn(async () => response()) } as unknown as Fetcher;
    const launch = await app.fetch(accountRequest('/api/workspace/launch', 'POST', { intent: 'property', propertyId: 'property-1' }), env);
    expect(launch.status).toBe(502);
    expect(stub.launch).not.toHaveBeenCalled();
  });
  it('bounds CRM property context requests with a timeout', async () => {
    const { env, stub } = await environment();
    vi.spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => AbortSignal.abort());
    const fetch = vi.fn(async (request: Request) => {
      expect(request.signal.aborted).toBe(true);
      throw new Error('CRM timed out');
    });
    env.CRM = { fetch } as unknown as Fetcher;
    const response = await app.fetch(accountRequest('/api/workspace/launch', 'POST', { intent: 'property', propertyId: 'property-1' }), env);
    expect(response.status).toBe(503);
    expect(stub.launch).not.toHaveBeenCalled();
  });
  it('treats a removed CRM property as unavailable', async () => {
    const { env } = await environment();
    env.CRM = { fetch: vi.fn(async () => new Response('gone', { status: 410 })) } as unknown as Fetcher;
    const response = await app.fetch(accountRequest('/api/workspace/launch', 'POST', { intent: 'property', propertyId: 'property-1' }), env);
    expect(response.status).toBe(404);
  });
  it('forwards caller cancellation to the CRM property context read', async () => {
    const { env } = await environment();
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const fetch = vi.fn((request: Request) => new Promise<Response>((_resolve, reject) => {
      request.signal.addEventListener('abort', () => { reject(request.signal.reason); }, { once: true });
      started();
    }));
    env.CRM = { fetch } as unknown as Fetcher;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const source = accountRequest('/api/workspace/launch', 'POST', { intent: 'property', propertyId: 'property-1' });
    const pending = app.fetch(new Request(source, { signal: controller.signal }), env);
    await ready;
    controller.abort();
    await pending;
    expect(fetch).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"category":"AbortError"'));
  });
  it('rejects launch revision drift before binding but replays an exact stored binding without refreshing CRM', async () => {
    const { env, stub } = await environment();
    const crmFetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ result: {
        property: { id: 'property-1', revision: 11 }, selectedInstruction: { id: 'instruction-1', revision: 4 },
        instructions: [], counts: {},
      } }))
      .mockResolvedValueOnce(Response.json({ result: {
        property: { id: 'property-1', revision: 12 }, selectedInstruction: { id: 'instruction-1', revision: 5 },
        instructions: [], counts: {},
      } }));
    env.CRM = { fetch: crmFetch } as any;
    const launch = await enter(env, { intent: 'property', propertyId: 'property-1', instructionId: 'instruction-1' });
    const pending = await (await app.fetch(new Request(`${launch.origin}/office-launch-intent`, {
      method: 'POST', headers: { cookie: launch.cookie, origin: launch.origin },
    }), env)).json() as { receipt: string };
    const request = () => app.fetch(new Request(`${launch.origin}/sessions/fresh-private-session/property-binding`, {
      method: 'POST', headers: { cookie: launch.cookie, origin: launch.origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        propertyId: 'property-1', instructionId: 'instruction-1', receipt: pending.receipt, bindingMode: 'launch',
      }),
    }), env);

    expect((await request()).status).toBe(409);
    expect(stub.bindPropertySession).not.toHaveBeenCalled();
    expect(crmFetch).toHaveBeenCalledTimes(2);

    stub.propertySessionContext.mockResolvedValueOnce({
      sessionId: 'fresh-private-session', propertyId: 'property-1', instructionId: 'instruction-1',
      propertyRevision: 11, instructionRevision: 4, boundAt: 1, boundEventSeq: 0, bindingMode: 'launch',
    } as any);
    expect((await request()).status).toBe(200);
    expect(crmFetch).toHaveBeenCalledTimes(2);
  });
  it('refuses unconfirmed manual links and contexts outside the launch receipt', async () => {
    const { env, stub } = await environment();
    env.CRM = { fetch: vi.fn(async () => Response.json({ result: {
      property: { id: 'property-1', revision: 1 }, selectedInstruction: null, instructions: [], counts: {},
    } })) } as any;
    const launch = await enter(env, { intent: 'property', propertyId: 'property-1' });
    const pending = await (await app.fetch(new Request(`${launch.origin}/office-launch-intent`, {
      method: 'POST', headers: { cookie: launch.cookie, origin: launch.origin },
    }), env)).json() as { receipt: string };
    const post = (body: unknown) => app.fetch(new Request(`${launch.origin}/sessions/existing/property-binding`, {
      method: 'POST', headers: { cookie: launch.cookie, origin: launch.origin, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }), env);

    expect((await post({ propertyId: 'property-1', bindingMode: 'manual' })).status).toBe(409);
    expect((await post({ propertyId: 'property-2', receipt: pending.receipt, bindingMode: 'launch' })).status).toBe(409);
    expect(stub.bindPropertySession).not.toHaveBeenCalled();
  });
  it('carries an Email workbench launch through the workspace ticket', async () => {
    const { env } = await environment();
    const { origin, cookie } = await enter(env, { intent: 'email' });
    const response = await app.fetch(new Request(`${origin}/office-launch-intent`, { method: 'POST', headers: { cookie, origin } }), env);
    expect(await response.json()).toMatchObject({ intent: { intent: 'email' }, receipt: expect.any(String) });
  });
  it('blocks cross-origin consumption, invalid destinations and unauthenticated context reads', async () => {
    const { env } = await environment();
    for (const input of [
      { intent: 'elsewhere' }, { sessionId: 'a', intent: 'new' }, { prompt: 'auto send' },
      { intent: 'new', prompt: 'a'.repeat(4001) }, { url: 'https://evil.test' },
      { intent: 'account', section: 'properties', destination: 'https://evil.test' },
      { intent: 'account', section: 'settings', destination: '#properties' },
      { intent: 'account', section: 'people', destination: '#people/org-a/person/extra' },
    ]) {
      expect((await app.fetch(accountRequest('/api/workspace/launch', 'POST', input), env)).status).toBe(400);
    }
    const { origin, cookie } = await enter(env, { intent: 'schedule' });
    expect((await app.fetch(new Request(`${origin}/office-context`), env)).status).toBe(401);
    expect((await app.fetch(new Request(`${origin}/office-launch-intent`, { method: 'POST', headers: { cookie, origin: 'https://evil.test' } }), env)).status).toBe(403);
    const context = await app.fetch(new Request(`${origin}/office-context`, { headers: { cookie } }), env);
    expect(context.headers.get('cache-control')).toContain('no-store');
    expect(await context.json()).toMatchObject({ accountURL: env.APP_ORIGIN, theme: { appearance: 'system' } });
    expect(await (await app.fetch(new Request(`${origin}/office-launch-intent`, { method: 'POST', headers: { cookie, origin } }), env)).json()).toMatchObject({ intent: { intent: 'schedule' } });
  });
});
