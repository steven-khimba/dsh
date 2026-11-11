import { describe, expect, it } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { accountRequest, environment } from './helpers.js';

async function enter(env: Awaited<ReturnType<typeof environment>>['env'], input: unknown) {
  const launched = await app.fetch(accountRequest('/api/workspace/launch', 'POST', input), env);
  expect(launched.status).toBe(200);
  const { url } = await launched.json() as { url: string };
  const response = await app.fetch(new Request(url), env);
  expect(response.status).toBe(303);
  return { origin: new URL(url).origin, cookie: response.headers.get('set-cookie')!.split(';')[0]!, url };
}

describe('office launch destinations', () => {
  it('reports configured web capabilities without disclosing provider credentials', async () => {
    const { env } = await environment();
    const { origin, cookie } = await enter(env, { intent: 'new' });
    const read = async () => (await app.fetch(new Request(`${origin}/office-context`, { headers: { cookie } }), env)).json();
    expect(await read()).toMatchObject({ capabilities: { webSearch: false, webFetch: false } });
    env.MODEL_PROVIDER = 'openrouter';
    env.OPENROUTER_MODEL = 'test-model';
    expect(await read()).toMatchObject({ capabilities: { webSearch: false, webFetch: false } });
    env.OPENROUTER_API_KEY = 'private-provider-secret';
    const enabled = await read();
    expect(enabled).toMatchObject({ capabilities: { webSearch: true, webFetch: true } });
    expect(JSON.stringify(enabled)).not.toContain(env.OPENROUTER_API_KEY);
  });
  it('keeps a draft private and available until the client acknowledges it', async () => {
    const { env, db } = await environment();
    const intent = { intent: 'new', prompt: 'Draft my confidential meeting notes' };
    const { origin, cookie, url } = await enter(env, intent);
    expect(url).not.toContain('confidential');
    expect(db.raw.prepare('SELECT * FROM workspace_tickets').all()).toHaveLength(0);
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
  it('carries an Email workbench launch through the workspace ticket', async () => {
    const { env } = await environment();
    const { origin, cookie } = await enter(env, { intent: 'email' });
    const response = await app.fetch(new Request(`${origin}/office-launch-intent`, { method: 'POST', headers: { cookie, origin } }), env);
    expect(await response.json()).toMatchObject({ intent: { intent: 'email' }, receipt: expect.any(String) });
  });
  it('blocks cross-origin consumption, invalid destinations and unauthenticated context reads', async () => {
    const { env } = await environment();
    for (const input of [{ intent: 'elsewhere' }, { sessionId: 'a', intent: 'new' }, { prompt: 'auto send' }, { intent: 'new', prompt: 'a'.repeat(4001) }, { url: 'https://evil.test' }]) {
      expect((await app.fetch(accountRequest('/api/workspace/launch', 'POST', input), env)).status).toBe(400);
    }
    const { origin, cookie } = await enter(env, { intent: 'schedule' });
    expect((await app.fetch(new Request(`${origin}/office-context`), env)).status).toBe(401);
    expect((await app.fetch(new Request(`${origin}/office-launch-intent`, { method: 'POST', headers: { cookie, origin: 'https://evil.test' } }), env)).status).toBe(403);
    const context = await app.fetch(new Request(`${origin}/office-context`, { headers: { cookie } }), env);
    expect(context.headers.get('cache-control')).toContain('no-store');
    expect(await context.json()).toMatchObject({ accountURL: env.APP_ORIGIN, theme: { effective: 'dsh' } });
    expect(await (await app.fetch(new Request(`${origin}/office-launch-intent`, { method: 'POST', headers: { cookie, origin } }), env)).json()).toMatchObject({ intent: { intent: 'schedule' } });
  });
});
