import { beforeAll, describe, it, expect, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { app } from '../apps/gateway/src/index.js';
import { environment, accountRequest } from './helpers.js';
import { hash, now, randomToken } from '../apps/gateway/src/security.js';

let signing: Awaited<ReturnType<typeof generateKeyPair>>;
let other: Awaited<ReturnType<typeof generateKeyPair>>;
let jwk: Awaited<ReturnType<typeof exportJWK>>;
beforeAll(async () => { signing=await generateKeyPair('RS256');other=await generateKeyPair('RS256');jwk=await exportJWK(signing.publicKey); });
async function fixture() {
  const f = await environment(); const tokens = new Map<string,string>(); const posts: URLSearchParams[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    // Match workerd, which rejects the standard Fetch 'error' redirect mode.
    if (init?.redirect === 'error') throw new TypeError('Unsupported redirect mode');
    const url = String(input);
    if (url === 'https://www.googleapis.com/oauth2/v3/certs') {
      return Response.json({ keys: [{ ...jwk, kid:'test-key', alg:'RS256', use:'sig' }] });
    }
    if (url !== 'https://oauth2.googleapis.com/token') throw new Error('Unexpected provider endpoint');
    const body = new URLSearchParams(String(init?.body));posts.push(body);
    return Response.json({ id_token:tokens.get(body.get('code')!), access_token:'discard-login-access-token', refresh_token:'discard-login-refresh-token' });
  });
  vi.stubGlobal('fetch',fetch);
  async function invite(email='new@example.com', role='member', issuer='alice') {
    const token=randomToken();f.db.raw.prepare('INSERT INTO invitations(id,organisation_id,email,role,token_hash,created_by,expires_at) VALUES(?,?,?,?,?,?,?)')
      .run(crypto.randomUUID(),'org-a',email,role,await hash(token),issuer,now()+600);return token;
  }
  async function start(invitation?:string, returnTo?:string, editorContinuation?:string) {
    const url = new URL('/auth/login', f.env.APP_ORIGIN);
    if (invitation) url.searchParams.set('invite', invitation);
    if (returnTo) url.searchParams.set('returnTo', returnTo);
    if (editorContinuation) url.searchParams.set('editorContinuation', editorContinuation);
    const r=await app.fetch(new Request(url),f.env);
    expect(r.status).toBe(302);const location=new URL(r.headers.get('location')!);const cookie=r.headers.get('set-cookie')!.split(';')[0]!;
    return { location, cookie };
  }
  async function startNative(invitation?: string) {
    f.env.NATIVE_IOS_ORGANISATIONS = 'org-a';
    const state = randomToken();
    const codeVerifier = randomToken();
    const url = new URL('/auth/native/google', f.env.APP_ORIGIN);
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', await hash(codeVerifier));
    if (invitation) url.searchParams.set('invite', invitation);
    const response = await app.fetch(new Request(url), f.env);
    expect(response.status).toBe(302);
    return {
      location: new URL(response.headers.get('location')!),
      cookie: response.headers.get('set-cookie')!.split(';')[0]!,
      state,
      codeVerifier,
    };
  }
  async function finish(flow: Awaited<ReturnType<typeof start>>, claims: JWTPayload={}, options:{ badSignature?:boolean; kid?:string; cookie?:string }={}) {
    const id=crypto.randomUUID();
    const token=await new SignJWT({ sub:'new-subject',email:'new@example.com',name:'New colleague',email_verified:true,nonce:flow.location.searchParams.get('nonce'),
      iss:'https://accounts.google.com',aud:f.env.GOOGLE_LOGIN_CLIENT_ID,
      iat:now(),exp:now()+300,...claims }).setProtectedHeader({alg:'RS256',kid:options.kid??'test-key'}).sign(options.badSignature?other.privateKey:signing.privateKey);
    tokens.set(id,token);
    const callback = new URL(flow.location.searchParams.get('redirect_uri')!);
    callback.search = new URLSearchParams({ code: id, state: flow.location.searchParams.get('state')! }).toString();
    const request=new Request(callback,{headers:{cookie:options.cookie??flow.cookie}});
    return {response:await app.fetch(request,f.env),request,token};
  }
  async function redeemAlice(setupMembership: () => void) {
    f.db.raw.prepare(`INSERT INTO login_identities(provider,issuer,subject,user_id,created_at)
      VALUES(?,?,?,?,?)`).run('google','https://accounts.google.com','alice-subject','alice',now());
    f.db.raw.prepare("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES('org-a','bob','owner','active')").run();
    setupMembership();
    const invitation=await invite('alice@example.com','member','bob');
    return finish(await start(invitation),{sub:'alice-subject',email:'alice@example.com'});
  }
  return {...f,fetch,posts,invite,start,startNative,finish,redeemAlice};
}

describe('Reagent Google sign-in',()=>{
  it('exchanges a browser-bound Google login for a single-use native device session', async () => {
    const f = await fixture();
    const flow = await f.startNative(await f.invite());
    expect(flow.location.searchParams.get('redirect_uri')).toBe(`${f.env.APP_ORIGIN}/auth/callback/google`);
    expect(flow.location.searchParams.get('code_challenge')).not.toBe(await hash(flow.codeVerifier));
    expect(flow.cookie).toContain('__Host-office_login_google_native');

    const { response } = await f.finish(flow);
    expect(response.status).toBe(303);
    const callback = new URL(response.headers.get('location')!);
    expect(callback.origin).toBe(f.env.APP_ORIGIN);
    expect(callback.pathname).toBe('/ios/auth/callback');
    expect(callback.searchParams.get('state')).toBe(flow.state);
    expect(callback.searchParams.get('code')).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(response.headers.get('set-cookie')).not.toContain('office_session=');

    const exchange = () => app.fetch(new Request(`${f.env.APP_ORIGIN}/auth/native/token`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: callback.searchParams.get('code'), codeVerifier: flow.codeVerifier }),
    }), f.env);
    const tokenResponse = await exchange();
    expect(tokenResponse.status).toBe(200);
    const credentials = await tokenResponse.json() as Record<string, unknown>;
    expect(credentials).toMatchObject({
      accessToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      refreshToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      deviceId: expect.any(String),
      accessExpiresAt: expect.any(Number),
      refreshExpiresAt: expect.any(Number),
    });
    expect(f.db.raw.prepare("SELECT token_kind,organisation_id FROM sessions WHERE token_kind='ios'").get())
      .toEqual({ token_kind: 'ios', organisation_id: 'org-a' });
    expect((await exchange()).status).toBe(400);
    const browserRead = await app.fetch(new Request(`${f.env.APP_ORIGIN}/api/me`, {
      headers: { cookie: `__Host-office_session=${credentials.accessToken}` },
    }), f.env);
    expect(await browserRead.json()).toMatchObject({ authenticated: false });
  });

  it('returns to a remembered OIDC authorization request after sign-in', async () => {
    const f = await fixture();
    f.env.OIDC_CLIENT_ID = 'signudoc';
    f.env.OIDC_CLIENT_SECRET = 'signudoc-secret';
    f.env.OIDC_REDIRECT_URIS = 'https://sign.example.com/api/auth/callback/sso';
    f.env.OIDC_SIGNING_KEY = JSON.stringify({ kty: 'RSA', n: 'test', e: 'AQAB', d: 'test' });
    const authorize = new URL(`${f.env.APP_ORIGIN}/oidc/authorize`);
    authorize.search = new URLSearchParams({
      client_id: 'signudoc', redirect_uri: 'https://sign.example.com/api/auth/callback/sso',
      response_type: 'code', scope: 'openid email profile', state: 'state-1', nonce: 'nonce-1',
      code_challenge: 'a'.repeat(43), code_challenge_method: 'S256',
    }).toString();
    const pending = await app.fetch(new Request(authorize), f.env);
    expect(pending.status).toBe(303);
    const oidcCookie = pending.headers.get('set-cookie')!.split(';')[0]!;
    const flow = await f.start(await f.invite());
    const { response } = await f.finish(flow, {}, { cookie: `${flow.cookie}; ${oidcCookie}` });
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location')!);
    expect(location.pathname).toBe('/oidc/authorize');
    expect(location.searchParams.get('state')).toBe('state-1');
    expect(location.searchParams.get('code_challenge')).toBe('a'.repeat(43));
  });

  it('keeps native provider state usable after a callback from the wrong browser', async () => {
    const f = await fixture();
    const flow = await f.startNative(await f.invite());
    const wrong = await f.finish(flow, {}, { cookie: '' });
    expect(wrong.response.status).toBe(403);
    expect(wrong.response.headers.get('location')).toBeNull();
    expect(f.fetch).not.toHaveBeenCalled();

    const correct = await f.finish(flow);
    expect(correct.response.status).toBe(303);
    expect(new URL(correct.response.headers.get('location')!).pathname).toBe('/ios/auth/callback');
  });

  it('does not consume a native exchange code when the app PKCE verifier is wrong', async () => {
    const f = await fixture();
    const flow = await f.startNative(await f.invite());
    const { response } = await f.finish(flow);
    const code = new URL(response.headers.get('location')!).searchParams.get('code');
    const exchange = (codeVerifier: string) => app.fetch(new Request(`${f.env.APP_ORIGIN}/auth/native/token`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, codeVerifier }),
    }), f.env);
    expect((await exchange(randomToken())).status).toBe(403);
    expect((await exchange(flow.codeVerifier)).status).toBe(200);
  });

  it('rejects an invitation for an organisation outside the native pilot before enrolment', async () => {
    const f = await fixture();
    const invitation = await f.invite();
    const flow = await f.startNative(invitation);
    f.env.NATIVE_IOS_ORGANISATIONS = 'org-b';
    const { response } = await f.finish(flow);
    expect(response.status).toBe(303);
    const callback = new URL(response.headers.get('location')!);
    expect(callback.pathname).toBe('/ios/auth/callback');
    expect(callback.searchParams.get('state')).toBe(flow.state);
    expect(callback.searchParams.get('error')).toBe('sign_in_failed');
    expect(f.db.raw.prepare('SELECT redeemed_at FROM invitations').get()?.redeemed_at).toBeNull();
    expect(f.db.raw.prepare("SELECT id FROM users WHERE email='new@example.com'").get()).toBeUndefined();
    expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM login_identities').get()?.n).toBe(0);
  });

  it.each([
    { returnTo: 'settings', estateEnabled: true, suffix: '/account#settings' },
    { returnTo: undefined, estateEnabled: true, suffix: '/account' },
    { returnTo: undefined, estateEnabled: false, suffix: '' },
  ])('returns shared-host sign-ins to $suffix', async ({ returnTo, estateEnabled, suffix }) => {
    const f = await fixture();
    f.env.WORKSPACE_ROUTING = 'shared';
    if (estateEnabled) f.db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by,active_brand_id) VALUES(?,?,?,?,NULL)').run('org-a', 1, now(), 'alice');
    const { response } = await f.finish(await f.start(await f.invite(), returnTo));
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(`${f.env.APP_ORIGIN}${suffix}`);
  });
  it.each([
    ['email', '/#email'], ['settings', '/#settings'], ['work/files', '/#work/files'],
    ['files', '/#files'], ['chats', '/#chats'], ['connections', '/#connections'],
    ['catalogue', '/#catalogue'], ['legacy-properties', '/#legacy-properties'],
    ['properties/org-a/one/details', '/account#properties/org-a/one/details'],
    ['properties/org-a/one/marketing/video', '/account#properties/org-a/one/marketing/video'],
    ['properties/org-a/one/instructions/instruction-1/assets', '/account#properties/org-a/one/instructions/instruction-1/assets'],
    ['https://external.example/', ''], ['//external.example/', ''], ['properties/org-a/../../example', ''],
  ])(
    'limits the post-sign-in destination for %s to an account route', async (returnTo, suffix) => {
      const f = await fixture();
      const flow = await f.start(await f.invite(), returnTo);
      expect(flow.location.searchParams.has('returnTo')).toBe(false);
      const { response } = await f.finish(flow);
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(`${f.env.APP_ORIGIN}${suffix}`);
    },
  );
  it.each(['properties/org-b/record:one', 'people/org-b/record:one', 'properties/org-b/record:one/marketing/video', 'properties/org-b/record:one/instructions/instruction-one/work'])('continues to a shared %s record after Google sign-in and selects its workspace', async destination => {
    const f = await fixture();
    await f.finish(await f.start(await f.invite()));
    const user = f.db.raw.prepare("SELECT id FROM users WHERE email='new@example.com'").get()?.id;
    if (typeof user !== 'string') throw new Error('Expected the signed-in test account');
    f.db.raw.prepare("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES('org-b',?,'member','active')").run(user);
    const { response } = await f.finish(await f.start(undefined, destination));
    expect(response.headers.get('location')).toBe(`${f.env.APP_ORIGIN}/account#${destination}`);
    const session = response.headers.get('set-cookie')!.match(/__Host-office_session=([^;]+)/)![1]!;
    expect(f.db.raw.prepare('SELECT organisation_id FROM sessions WHERE token_hash=?').get(await hash(session)))
      .toEqual({ organisation_id: 'org-b' });
  });
  it('preserves an exact conversation handoff through Google sign-in and selects only its encoded organisation', async () => {
    const f = await fixture();
    await f.finish(await f.start(await f.invite()));
    const user = f.db.raw.prepare("SELECT id FROM users WHERE email='new@example.com'").get()?.id;
    if (typeof user !== 'string') throw new Error('Expected the signed-in test account');
    f.db.raw.prepare("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES('org-b',?,'member','active')").run(user);
    const destination = `work/conversation/${Buffer.from('org-b').toString('base64url')}/${Buffer.from('work/session-one').toString('base64url')}`;
    const { response } = await f.finish(await f.start(undefined, destination));
    expect(response.headers.get('location')).toBe(`${f.env.APP_ORIGIN}/account#${destination}`);
    const session = response.headers.get('set-cookie')!.match(/__Host-office_session=([^;]+)/)![1]!;
    expect(f.db.raw.prepare('SELECT organisation_id FROM sessions WHERE token_hash=?').get(await hash(session)))
      .toEqual({ organisation_id: 'org-b' });
  });
  it('does not grant a linked workspace to an account outside its membership', async () => {
    const f = await fixture();
    const destination = 'properties/org-b/property-one';
    const { response } = await f.finish(await f.start(await f.invite(), destination));
    expect(response.headers.get('location')).toBe(`${f.env.APP_ORIGIN}/account#${destination}`);
    const session = response.headers.get('set-cookie')!.match(/__Host-office_session=([^;]+)/)![1]!;
    expect(f.db.raw.prepare('SELECT organisation_id FROM sessions WHERE token_hash=?').get(await hash(session)))
      .toEqual({ organisation_id: null });
  });
  it('uses only identity scopes, PKCE and the Google authority without forcing a fresh login',async()=>{
    const f=await fixture();const flow=await f.start();const p=flow.location.searchParams;
    expect(p.get('scope')).toBe('openid email profile');expect(p.get('code_challenge_method')).toBe('S256');expect(p.get('nonce')).toHaveLength(43);
    expect(p.get('redirect_uri')).toBe(`${f.env.APP_ORIGIN}/auth/callback/google`);expect(p.has('access_type')).toBe(false);expect(p.has('prompt')).toBe(false);expect(p.has('audience')).toBe(false);expect(flow.location.origin).toBe('https://accounts.google.com');
    expect(flow.cookie).toContain('__Host-office_login_google');
  });
  it('enrols an invited Google identity and retains no provider tokens',async()=>{
    const f=await fixture();const flow=await f.start(await f.invite());const {response,token}=await f.finish(flow,{iss:'accounts.google.com'});
    expect(response.status).toBe(302);expect(response.headers.get('set-cookie')).toContain('HttpOnly');expect(response.headers.get('location')).toBe(f.env.APP_ORIGIN);
    const identity=f.db.raw.prepare('SELECT * FROM login_identities').get();expect(identity).toMatchObject({provider:'google',issuer:'https://accounts.google.com',subject:'new-subject'});
    expect(f.db.raw.prepare('SELECT role,status FROM memberships WHERE user_id=?').get(identity!.user_id!)).toMatchObject({role:'member',status:'active'});
    expect(f.db.raw.prepare('SELECT id,organisation_id,deleted_at FROM workspaces WHERE user_id=?').all(identity!.user_id!))
      .toEqual([{ id: expect.stringMatching(/^[a-f0-9]{32}$/), organisation_id: 'org-a', deleted_at: null }]);
    const sessionCookie=response.headers.get('set-cookie')!.match(/__Host-office_session=([^;]+)/)![1]!;
    const workspace=f.db.raw.prepare('SELECT id FROM workspaces WHERE user_id=?').get(identity!.user_id!);
    expect(f.env.WORKSPACES.getByName).toHaveBeenCalledWith(workspace!.id);
    expect(f.stub.initialise).toHaveBeenCalledWith(workspace!.id);
    expect(f.stub.prewarm).toHaveBeenCalledExactlyOnceWith(await hash(sessionCookie));
    expect(f.stub.launch).not.toHaveBeenCalled();
    expect(f.db.raw.prepare('SELECT token_hash FROM sessions WHERE user_id=?').get(identity!.user_id!)?.token_hash).toBe(await hash(sessionCookie));
    expect(await hash(f.posts[0]!.get('code_verifier')!)).toBe(flow.location.searchParams.get('code_challenge'));
    const saved=JSON.stringify(f.db.raw.prepare('SELECT * FROM users').all())+JSON.stringify(f.db.raw.prepare('SELECT * FROM sessions').all())+JSON.stringify(f.db.raw.prepare('SELECT * FROM login_identities').all());
    expect(saved).not.toContain(token);expect(saved).not.toContain('discard-login');expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM connections').get()?.n).toBe(0);
  });
  it('preserves the Reagent parent session when Google sign-in returns to the website editor', async () => {
    const f = await fixture();
    const credential = 'w'.repeat(43);
    const editorState = randomToken();
    const verifier = randomToken();
    f.env.WEBSITE_PUBLIC_ORIGINS = JSON.stringify({ 'site-a': 'https://website.example.com' });
    f.env.WEBSITE_EDITOR_AREAS = JSON.stringify({ 'site-a': ['news'] });
    f.env.WEBSITE_EDITOR_CLIENTS = JSON.stringify({ 'site-a': credential });
    f.env.CRM = { fetch: async () => Response.json({ result: { siteId: 'site-a' } }) } as unknown as typeof f.env.CRM;
    f.db.raw.prepare('INSERT INTO login_identities(provider,issuer,subject,user_id,created_at) VALUES(?,?,?,?,?)')
      .run('google', 'https://accounts.google.com', 'alice-subject', 'alice', now());
    const query = new URLSearchParams({ siteId: 'site-a', area: 'news', state: editorState,
      codeChallenge: await hash(verifier) });
    const authorise = await app.fetch(new Request(`${f.env.APP_ORIGIN}/auth/website-editor/authorize?${query.toString()}`), f.env);
    const continuation = new URL(authorise.headers.get('location')!, f.env.APP_ORIGIN).searchParams.get('editorContinuation')!;
    const { response } = await f.finish(await f.start(undefined, undefined, continuation), {
      sub: 'alice-subject', email: 'alice@example.com', name: 'Alice',
    });
    expect(response.status).toBe(303);
    const callback = new URL(response.headers.get('location')!);
    expect(callback.origin).toBe('https://website.example.com');
    expect(callback.searchParams.get('state')).toBe(editorState);
    expect(callback.searchParams.get('code')).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const parentSession = response.headers.get('set-cookie')?.match(/__Host-office_session=([^;]+)/u)?.[1];
    expect(parentSession).toBeTruthy();
    expect(f.db.raw.prepare('SELECT user_id,organisation_id FROM sessions WHERE token_hash=?').get(await hash(parentSession!)))
      .toEqual({ user_id: 'alice', organisation_id: 'org-a' });
  });
  it('keeps a successful sign-in usable when workspace warming cannot be queued', async () => {
    const f = await fixture();
    f.stub.prewarm.mockRejectedValueOnce(new Error('private runtime detail'));
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { response } = await f.finish(await f.start(await f.invite()));
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(f.env.APP_ORIGIN);
    const session = response.headers.get('set-cookie')!.match(/__Host-office_session=([^;]+)/)![1]!;
    expect(f.db.raw.prepare('SELECT token_hash FROM sessions WHERE token_hash=?').get(await hash(session))).toBeTruthy();
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'workspace_prewarm_enqueue_failed', category: 'Error' }));
  });
  it('waits for an organisation choice before queuing a workspace start', async () => {
    const f = await fixture();
    await f.finish(await f.start(await f.invite()));
    const user = f.db.raw.prepare("SELECT id FROM users WHERE email='new@example.com'").get()!.id!;
    f.db.raw.prepare("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES('org-b',?,'member','active')").run(user);
    f.stub.prewarm.mockClear();
    vi.mocked(f.env.WORKSPACES.getByName).mockClear();
    const { response } = await f.finish(await f.start());
    expect(response.status).toBe(302);
    expect(f.stub.prewarm).not.toHaveBeenCalled();
    expect(f.env.WORKSPACES.getByName).not.toHaveBeenCalled();
  });
  it('rejects Google token redirects without forwarding credentials',async()=>{
    const f=await fixture();const flow=await f.start(await f.invite());
    f.fetch.mockResolvedValueOnce(new Response(null,{status:302,headers:{location:'https://untrusted.example/token'}}));
    const {response}=await f.finish(flow);
    expect(response.status).toBe(502);expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.fetch.mock.calls[0]![1]?.redirect).toBe('manual');
    expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM login_identities').get()?.n).toBe(0);
    expect(f.stub.prewarm).not.toHaveBeenCalled();
  });
  it('refuses public signup and never links an existing account by its email alone',async()=>{
    const f=await fixture();expect((await f.finish(await f.start(),{email:'alice@example.com'})).response.status).toBe(403);
    expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM users').get()?.n).toBe(2);
  });
  it('does not offer Microsoft web sign-in and removes the legacy sign-in endpoints', async () => {
    const f = await fixture();
    const request = (path: string) => app.fetch(new Request(`${f.env.APP_ORIGIN}${path}`), f.env);
    expect(await (await request('/api/me')).json()).toMatchObject({ loginProviders: { google: true, microsoft: false } });
    expect((await request('/auth/login?provider=microsoft')).status).toBe(400);
    expect((await request('/auth/login?provider=auth0')).status).toBe(400);
    expect((await request('/auth/callback')).status).toBe(404);
    expect(f.db.raw.prepare('SELECT state_hash FROM oauth_states').all()).toEqual([]);
  });
  it('requires an invitation matching the presented address',async()=>{
    const f=await fixture();expect((await f.finish(await f.start(await f.invite('another@example.com')))).response.status).toBe(403);
    expect(f.db.raw.prepare('SELECT redeemed_at FROM invitations').get()?.redeemed_at).toBeNull();
  });
  it('requires the issuer to retain authority when an invitation is redeemed', async () => {
    const f = await fixture();
    const flow = await f.start(await f.invite());
    f.db.raw.prepare("UPDATE memberships SET status='inactive' WHERE organisation_id='org-a' AND user_id='alice'").run();
    expect((await f.finish(flow)).response.status).toBe(403);
    expect(f.db.raw.prepare('SELECT redeemed_at FROM invitations').get()?.redeemed_at).toBeNull();
  });
  it('accepts a deployment bootstrap invitation for the first owner', async () => {
    const f = await fixture();
    f.db.raw.prepare("DELETE FROM memberships WHERE organisation_id='org-a'").run();
    const invitation = await f.invite('new@example.com', 'owner', 'deployment-bootstrap');
    expect((await f.finish(await f.start(invitation))).response.status).toBe(302);
    expect(f.db.raw.prepare("SELECT role FROM memberships WHERE organisation_id='org-a'").get()).toEqual({ role: 'owner' });
  });
  it.each(['expired','redeemed'] as const)('rejects an %s invitation',async state=>{
    const f=await fixture();const token=await f.invite();f.db.raw.exec(state==='expired'?`UPDATE invitations SET expires_at=${now()-1}`:`UPDATE invitations SET redeemed_at=${now()}`);
    expect((await f.finish(await f.start(token))).response.status).toBe(403);
  });
  it.each([
    ['nonce',{nonce:'wrong'}],['audience',{aud:'another-client'}],['issuer',{iss:'https://attacker.example'}],['expiry',{exp:now()-60}],['unverified email',{email_verified:false}],['authorised party',{azp:'another-client'}],
  ] as const)('rejects a token with the wrong %s',async(_name,claims)=>{
    const f=await fixture();expect((await f.finish(await f.start(await f.invite()),claims)).response.status).toBe(403);
    expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM login_identities').get()?.n).toBe(0);
  });
  it('rejects a signature made with an untrusted key',async()=>{
    const f=await fixture();expect((await f.finish(await f.start(await f.invite()),{},{badSignature:true})).response.status).toBe(403);
  });
  it('requires the initiating browser and consumes the state once',async()=>{
    const f=await fixture();const flow=await f.start(await f.invite());expect((await f.finish(flow,{},{cookie:''})).response.status).toBe(403);
    expect(f.fetch).not.toHaveBeenCalled();
    const { response, request } = await f.finish(flow);
    expect(response.status).toBe(302);
    expect((await app.fetch(request, f.env)).status).toBe(400);
  });
  it('returns an expired browser callback to the sign-in page without exchanging a code', async () => {
    const f = await fixture();
    const flow = await f.start();
    f.db.raw.prepare("UPDATE oauth_states SET expires_at=? WHERE purpose='login:google'").run(now() - 1);
    const callback = new URL(flow.location.searchParams.get('redirect_uri')!);
    callback.search = new URLSearchParams({ state: flow.location.searchParams.get('state')!, code: 'unused' }).toString();
    const response = await app.fetch(new Request(callback, { headers: { accept: 'text/html,application/xhtml+xml', cookie: flow.cookie } }), f.env);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${f.env.APP_ORIGIN}/?signIn=expired`);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(f.fetch).not.toHaveBeenCalled();
  });
  it('does not accept office connection state as a login transaction',async()=>{
    const f=await fixture();const flow=await f.start(await f.invite());
    f.db.raw.prepare("UPDATE oauth_states SET purpose='connect:google'").run();
    expect((await f.finish(flow)).response.status).toBe(400);expect(f.fetch).not.toHaveBeenCalled();
  });
  it('rejects callback replay and reopens the same workspace after stopping and signing back in', async () => {
    const f = await fixture();
    const { response, request } = await f.finish(await f.start(await f.invite()));
    expect(response.status).toBe(302);
    const workspaces = f.db.raw.prepare('SELECT id FROM workspaces ORDER BY id');
    const workspaceId = workspaces.get()!.id;
    const firstSession = response.headers.get('set-cookie')!.match(/__Host-office_session=([^;]+)/)![1]!;
    const launch = (session: string, input: { sessionId?: string } = {}) =>
      app.fetch(accountRequest('/api/workspace/launch', 'POST', input, session), f.env);
    expect((await launch(firstSession)).status).toBe(200);
    expect(f.env.WORKSPACES.getByName).toHaveBeenLastCalledWith(workspaceId);
    expect((await app.fetch(accountRequest('/api/workspace/stop', 'POST', undefined, firstSession), f.env)).status).toBe(200);
    expect((await app.fetch(accountRequest('/auth/logout', 'POST', undefined, firstSession), f.env)).status).toBe(200);
    expect((await app.fetch(request, f.env)).status).toBe(400);

    const next = await f.finish(await f.start());
    expect(next.response.status).toBe(302);
    const nextSession = next.response.headers.get('set-cookie')!.match(/__Host-office_session=([^;]+)/)![1]!;
    f.stub.hasSession.mockResolvedValueOnce(true);
    expect((await launch(nextSession, { sessionId: 'saved-conversation' })).status).toBe(200);
    expect(f.stub.hasSession).toHaveBeenCalledWith('saved-conversation');
    expect(f.env.WORKSPACES.getByName).toHaveBeenLastCalledWith(workspaceId);
    expect(workspaces.all()).toEqual([{ id: workspaceId }]);
    expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM login_identities').get()?.n).toBe(1);
  });
  it('prevents linking another Google subject even with a fresh invitation for the same address',async()=>{
    const f=await fixture();expect((await f.finish(await f.start(await f.invite()))).response.status).toBe(302);
    const invite=await f.invite();expect((await f.finish(await f.start(invite),{sub:'other-subject'})).response.status).toBe(409);
    expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM login_identities').get()?.n).toBe(1);
  });
  it('does not change an active membership role when an existing user redeems another invitation',async()=>{
    const f=await fixture();
    const {response}=await f.redeemAlice(() => {
      f.db.raw.prepare("UPDATE memberships SET role='admin' WHERE organisation_id='org-a' AND user_id='alice'").run();
    });

    expect(response.status).toBe(302);
    expect(f.db.raw.prepare("SELECT role,status FROM memberships WHERE organisation_id='org-a' AND user_id='alice'").get())
      .toEqual({role:'admin',status:'active'});
  });
  it('reactivates an inactive membership with the invited role and its original workspace',async()=>{
    const f=await fixture();
    const workspaceId = 'a'.repeat(32);
    const {response}=await f.redeemAlice(() => {
      f.db.raw.prepare("UPDATE memberships SET role='admin',status='inactive' WHERE organisation_id='org-a' AND user_id='alice'").run();
      f.db.raw.prepare('INSERT INTO workspaces(id,organisation_id,user_id,created_at) VALUES(?,?,?,?)').run(workspaceId, 'org-a', 'alice', 1);
    });

    expect(response.status).toBe(302);
    expect(f.db.raw.prepare("SELECT role,status,access_generation FROM memberships WHERE organisation_id='org-a' AND user_id='alice'").get())
      .toEqual({role:'member',status:'active',access_generation:2});
    expect(f.db.raw.prepare("SELECT id,created_at FROM workspaces WHERE organisation_id='org-a' AND user_id='alice'").all())
      .toEqual([{ id: workspaceId, created_at: 1 }]);
  });
  it('rejects tokens issued to another client rather than the dedicated DSH client',async()=>{
    const f=await fixture();expect((await f.finish(await f.start(await f.invite()),{aud:'ai-ireland-client'})).response.status).toBe(403);
  });
  it('disables login for a missing secret or invalid client ID',async()=>{
    const f=await fixture();f.env.GOOGLE_LOGIN_CLIENT_SECRET='';
    expect((await app.fetch(new Request(`${f.env.APP_ORIGIN}/auth/login`),f.env)).status).toBe(503);
    f.env.GOOGLE_LOGIN_CLIENT_SECRET='test';f.env.GOOGLE_LOGIN_CLIENT_ID='wrong-client';
    expect((await app.fetch(new Request(`${f.env.APP_ORIGIN}/auth/login`),f.env)).status).toBe(503);expect(f.fetch).not.toHaveBeenCalled();
  });
  it('keeps an invitation single-use when enrolment races',async()=>{
    const f=await fixture();const invite=await f.invite();const first=await f.start(invite);const second=await f.start(invite);
    const responses=await Promise.all([f.finish(first,{sub:'one'}),f.finish(second,{sub:'two'})]);
    expect(responses.filter(r=>r.response.status===302)).toHaveLength(1);expect(responses.every(r=>[302,403,409].includes(r.response.status))).toBe(true);
    expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM login_identities').get()?.n).toBe(1);
    expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM workspaces').get()?.n).toBe(1);
  });
  it('keeps the invitation usable when workspace provisioning fails', async () => {
    const f = await fixture();
    const invitation = await f.invite();
    f.db.raw.exec(`CREATE TRIGGER fail_workspace BEFORE INSERT ON workspaces BEGIN SELECT RAISE(ABORT, 'test failure'); END`);

    expect((await f.finish(await f.start(invitation))).response.status).toBe(500);
    expect(f.db.raw.prepare('SELECT redeemed_at FROM invitations').get()?.redeemed_at).toBeNull();
    expect(f.db.raw.prepare("SELECT id FROM users WHERE email='new@example.com'").get()).toBeUndefined();

    f.db.raw.exec('DROP TRIGGER fail_workspace');
    expect((await f.finish(await f.start(invitation))).response.status).toBe(302);
    expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM workspaces').get()?.n).toBe(1);
  });
  it('removes local access and prevents a removed member from signing back in',async()=>{
    const f=await fixture();await f.finish(await f.start(await f.invite()));const row=f.db.raw.prepare('SELECT user_id FROM login_identities').get()!;
    expect((await app.fetch(accountRequest(`/api/members/${row.user_id}`,'DELETE'),f.env)).status).toBe(200);
    expect(f.db.raw.prepare('SELECT status,access_generation FROM memberships WHERE user_id=?').get(row.user_id!))
      .toEqual({ status: 'inactive', access_generation: 2 });
    expect(f.stub.stopWorkspace).toHaveBeenCalled();expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?').get(row.user_id!)?.n).toBe(0);
    expect((await f.finish(await f.start())).response.status).toBe(403);
  });
});
