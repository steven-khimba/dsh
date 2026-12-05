import { describe, expect, it } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { websiteEditorAreas } from '../apps/gateway/src/website-editor-config.js';
import { resolveWebsiteEditorOrganisation } from '../apps/gateway/src/website-editor-auth.js';
import { hash, randomToken } from '../apps/gateway/src/security.js';
import type { Env } from '../apps/gateway/src/types.js';
import { accountRequest, environment } from './helpers.js';

const origin = 'https://website.example.com';
const credential = 'w'.repeat(43);

function configure(env: Env) {
  env.WEBSITE_PUBLIC_ORIGINS = JSON.stringify({ 'site-a': origin });
  env.WEBSITE_EDITOR_AREAS = JSON.stringify({ 'site-a': ['news', 'pages', 'settings'] });
  env.WEBSITE_EDITOR_CLIENTS = JSON.stringify({ 'site-a': credential });
  env.CRM = { fetch: async (request: Request) => Response.json({ result: {
    siteId: request.headers.get('x-crm-agency-id') === 'org-a' ? 'site-a' : 'site-b',
  } }) } as unknown as Env['CRM'];
}

async function authorise(env: Env, area: 'news' | 'pages' | 'settings', user = 'alice') {
  const verifier = randomToken();
  const state = randomToken();
  const query = new URLSearchParams({ siteId: 'site-a', area, state, codeChallenge: await hash(verifier) });
  const response = await app.fetch(accountRequest(`/auth/website-editor/authorize?${query.toString()}`, 'GET', undefined, user), env);
  return { response, verifier, state };
}

function exchange(env: Env, code: string, verifier: string, presentedCredential = credential) {
  return app.fetch(new Request(`${env.APP_ORIGIN}/website/v1/staff/exchange`, {
    method: 'POST', headers: { authorization: `Bearer ${presentedCredential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ siteId: 'site-a', code, codeVerifier: verifier }),
  }), env);
}

describe('website editor authorisation', () => {
  it('probes the configured CRM site only once during signed-in launch', async () => {
    const { env } = await environment();
    configure(env);
    let crmCalls = 0;
    const crm = env.CRM!;
    env.CRM = { fetch: async (request: Request) => {
      crmCalls += 1;
      return crm.fetch(request);
    } } as unknown as Env['CRM'];
    const { response } = await authorise(env, 'pages');
    expect(response.status).toBe(303);
    expect(crmCalls).toBe(1);
  });

  it('keeps cutover active while credential removal pauses staff access', async () => {
    const { env } = await environment(); configure(env);
    expect(websiteEditorAreas(env, 'site-a')).toEqual({ news: true, pages: true, settings: true });
    delete env.WEBSITE_EDITOR_CLIENTS;
    expect(websiteEditorAreas(env, 'site-a')).toEqual({ news: true, pages: true, settings: true });
    const { response } = await authorise(env, 'pages');
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get('location')!).searchParams.get('error')).toBe('unavailable');
  });

  it('preserves an unauthenticated request through a bounded Reagent sign-in continuation', async () => {
    const { env, db } = await environment(); configure(env);
    const verifier = randomToken();
    const query = new URLSearchParams({ siteId: 'site-a', area: 'news', state: randomToken(), codeChallenge: await hash(verifier) });
    const response = await app.fetch(new Request(`${env.APP_ORIGIN}/auth/website-editor/authorize?${query.toString()}`), env);
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location')!, env.APP_ORIGIN);
    expect(location.pathname).toBe('/auth/login');
    expect(location.searchParams.get('editorContinuation')).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM oauth_states WHERE purpose='website-editor:continuation'").get())
      .toEqual({ count: 1 });
  });

  it('rate-limits unauthenticated editor continuations before another state row is written', async () => {
    const { env, db } = await environment(); configure(env);
    const client = '203.0.113.241';
    for (let index = 0; index < 30; index += 1) {
      const query = new URLSearchParams({ siteId: 'site-a', area: 'news', state: randomToken(),
        codeChallenge: await hash(randomToken()) });
      const response = await app.fetch(new Request(`${env.APP_ORIGIN}/auth/website-editor/authorize?${query.toString()}`, {
        headers: { 'cf-connecting-ip': client },
      }), env);
      expect(response.status).toBe(303);
    }
    const query = new URLSearchParams({ siteId: 'site-a', area: 'news', state: randomToken(),
      codeChallenge: await hash(randomToken()) });
    const limited = await app.fetch(new Request(`${env.APP_ORIGIN}/auth/website-editor/authorize?${query.toString()}`, {
      headers: { 'cf-connecting-ip': client },
    }), env);
    expect(limited.status).toBe(429);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM oauth_states WHERE purpose='website-editor:continuation'").get())
      .toEqual({ count: 30 });
  });

  it('does not silently change the selected organisation', async () => {
    const { env, db } = await environment(); configure(env);
    const { response, state } = await authorise(env, 'pages', 'bob');
    expect(response.status).toBe(303);
    const callback = new URL(response.headers.get('location')!);
    expect(callback.origin).toBe(origin);
    expect(callback.searchParams.get('state')).toBe(state);
    expect(callback.searchParams.get('error')).toBe('choose_organisation');
    expect(db.raw.prepare('SELECT organisation_id FROM sessions WHERE user_id=?').get('bob'))
      .toEqual({ organisation_id: 'org-b' });
  });

  it('returns a chooser for a fresh multi-agency sign-in without probing every agency website', async () => {
    const { env, db } = await environment(); configure(env);
    db.raw.prepare("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES('org-b','alice','owner','active')").run();
    await expect(resolveWebsiteEditorOrganisation(env, 'alice')).resolves.toEqual({
      organisationId: null, error: 'choose_organisation',
    });
  });

  it('does not consume a code for a wrong verifier and scopes the grant on the shared production host', async () => {
    const { env, db } = await environment(); configure(env);
    env.WORKSPACE_ROUTING = 'shared';
    const { response, verifier } = await authorise(env, 'settings');
    const code = new URL(response.headers.get('location')!).searchParams.get('code')!;
    expect((await exchange(env, code, verifier, 'x'.repeat(43))).status).toBe(401);
    expect((await exchange(env, code, randomToken())).status).toBe(400);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM oauth_states WHERE purpose='website-editor:code'").get())
      .toEqual({ count: 1 });
    const successful = await exchange(env, code, verifier);
    expect(successful.status).toBe(200);
    const { grant } = await successful.json() as { grant: string };
    expect((await exchange(env, code, verifier)).status).toBe(400);
    const request = (path: string) => new Request(`${env.APP_ORIGIN}/website/v1/staff/editor${path}`, { headers: {
      authorization: `Bearer ${grant}`, 'x-website-editor-client': credential, 'x-website-site-id': 'site-a',
    } });
    expect((await app.fetch(request('/session'), env)).status).toBe(200);
    expect((await app.fetch(request('/pages'), env)).status).toBe(403);
  });

  it('revokes a grant with its parent Reagent session or membership', async () => {
    const { env, db } = await environment(); configure(env);
    const { response, verifier } = await authorise(env, 'news');
    const code = new URL(response.headers.get('location')!).searchParams.get('code')!;
    const issued = await exchange(env, code, verifier);
    const { grant } = await issued.json() as { grant: string };
    const request = () => new Request(`${env.APP_ORIGIN}/website/v1/staff/editor/session`, { headers: {
      authorization: `Bearer ${grant}`, 'x-website-editor-client': credential, 'x-website-site-id': 'site-a',
    } });
    db.raw.prepare("UPDATE memberships SET role='member' WHERE user_id='alice' AND organisation_id='org-a'").run();
    expect((await app.fetch(request(), env)).status).toBe(403);
    db.raw.prepare("UPDATE memberships SET role='owner' WHERE user_id='alice' AND organisation_id='org-a'").run();
    db.raw.prepare("DELETE FROM sessions WHERE user_id='alice'").run();
    expect((await app.fetch(request(), env)).status).toBe(401);
  });
});
