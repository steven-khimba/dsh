import { describe, it, expect } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { environment, accountRequest } from './helpers.js';
import { hash, now } from '../apps/gateway/src/security.js';
describe('gateway authorisation', () => {
  it('keeps setup-only publication closed even when credentials and a valid session exist', async () => {
    const { env, stub } = await environment(); env.SETUP_ONLY = 'true';
    expect(await (await app.fetch(accountRequest('/api/me'),env)).json()).toMatchObject({ authenticated:false, loginConfigured:false, setupRequired:true });
    for(const path of ['/auth/login','/auth/callback','/connections','/api/files/secret','/api/workspace/launch'])expect((await app.fetch(accountRequest(path),env)).status).toBe(503);
    expect((await app.fetch(new Request(`https://w-${'a'.repeat(32)}.${env.WORKSPACE_DOMAIN}/`),env)).status).toBe(503);
    expect(stub.proxy).not.toHaveBeenCalled(); expect(stub.launch).not.toHaveBeenCalled();
    expect((await app.fetch(new Request(`${env.APP_ORIGIN}/`),env)).status).toBe(200);
    expect(await (await app.fetch(new Request(`${env.APP_ORIGIN}/health`),env)).json()).toMatchObject({ status:'ok',setupRequired:true });
  });
  it('serves a configured-off sign-in state without exposing secrets', async () => {
    const { env } = await environment(); env.AUTH0_CLIENT_SECRET=''; const response = await app.fetch(new Request(`${env.APP_ORIGIN}/api/me`),env);
    expect(await response.json()).toMatchObject({ authenticated:false, loginConfigured:false }); expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });
  it('refuses unauthenticated file and workspace access', async () => {
    const { env, stub } = await environment(); expect((await app.fetch(new Request(`${env.APP_ORIGIN}/api/files/secret`),env)).status).toBe(401); expect(stub.artifact).not.toHaveBeenCalled();
  });
  it('refuses spoofed hosts and cross-origin mutations', async () => {
    const { env, stub } = await environment(); expect((await app.fetch(new Request('https://evil.test/api/me'),env)).status).toBe(404);
    const request = accountRequest('/api/workspace/launch','POST',{}); request.headers.set('origin','https://evil.test'); expect((await app.fetch(request,env)).status).toBe(403); expect(stub.launch).not.toHaveBeenCalled();
  });
  it('prevents switching into another customer organisation', async () => {
    const { env } = await environment(); expect((await app.fetch(accountRequest('/api/organisation','POST',{ organisationId:'org-b' }),env)).status).toBe(403);
  });
  it('checks membership for every request and blocks revoked users', async () => {
    const { env, db, stub } = await environment(); db.raw.exec("UPDATE memberships SET status='inactive' WHERE user_id='alice'");
    expect((await app.fetch(accountRequest('/api/workspace/launch','POST',{}),env)).status).toBe(403); expect(stub.launch).not.toHaveBeenCalled();
  });
  it('keeps file reads on the authenticated user workspace', async () => {
    const { env, db } = await environment(); await app.fetch(accountRequest('/api/files/arbitrary-other-user-file'),env);
    const row = db.raw.prepare('SELECT user_id,organisation_id FROM workspaces').get(); expect(row).toMatchObject({ user_id:'alice',organisation_id:'org-a' });
  });
  it('issues a one-use workspace ticket bound to the original session and host', async () => {
    const { env, stub } = await environment(); const launch = await app.fetch(accountRequest('/api/workspace/launch','POST',{}),env); expect(launch.status).toBe(200);
    const { url } = await launch.json() as {url:string}; const wrong = new URL(url); wrong.hostname = `w-${'b'.repeat(32)}.${env.WORKSPACE_DOMAIN}`;
    expect((await app.fetch(new Request(wrong),env)).status).toBe(401);
    const entered = await app.fetch(new Request(url),env); expect(entered.status).toBe(303); expect(entered.headers.get('set-cookie')).toContain('HttpOnly');
    expect((await app.fetch(new Request(url),env)).status).toBe(401);
    const cookie = entered.headers.get('set-cookie')!.split(';')[0]!; const origin = new URL(url).origin;
    expect((await app.fetch(new Request(`${origin}/`,{headers:{cookie}}),env)).status).toBe(200); expect(stub.proxy).toHaveBeenCalled();
    expect((await app.fetch(new Request(`${origin}/__bridge/flush`,{headers:{cookie}}),env)).status).toBe(401);
    await app.fetch(accountRequest('/auth/logout','POST',{}),env);
    expect((await app.fetch(new Request(`${origin}/`,{headers:{cookie}}),env)).status).toBe(401); expect(stub.revokeBrowserSessions).toHaveBeenCalled();
  });
  it('does not permit a workspace cookie on a different workspace host', async () => {
    const { env } = await environment(); const { url } = await (await app.fetch(accountRequest('/api/workspace/launch','POST',{}),env)).json() as {url:string};
    const entered = await app.fetch(new Request(url),env); const cookie = entered.headers.get('set-cookie')!.split(';')[0]!;
    const response = await app.fetch(new Request(`https://w-${'b'.repeat(32)}.${env.WORKSPACE_DOMAIN}/`,{headers:{cookie}}),env); expect(response.status).toBe(401);
  });
  it('creates an invitation link without sending email and restricts invitation roles', async () => {
    const { env, db } = await environment(); const response = await app.fetch(accountRequest('/api/invitations','POST',{email:'colleague@example.com',role:'member'}),env);
    expect(response.status).toBe(200); const {url} = await response.json() as {url:string}; const token = new URL(url).searchParams.get('invite')!;
    const row = db.raw.prepare('SELECT token_hash FROM invitations').get(); expect(row?.token_hash).toBe(await hash(token)); expect(row?.token_hash).not.toBe(token);
    expect((await app.fetch(accountRequest('/api/invitations','POST',{email:'c@example.com',role:'owner'}),env)).status).toBe(400);
  });
  it('removes the old identity webhook endpoint', async () => { const { env } = await environment(); expect((await app.fetch(accountRequest('/auth/webhook','POST',{}),env)).status).toBe(404); });
});
