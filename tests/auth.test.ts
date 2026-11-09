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
    if (url === `https://${f.env.AUTH0_DOMAIN}/.well-known/jwks.json`) return Response.json({ keys: [{ ...jwk, kid:'test-key', alg:'RS256', use:'sig' }] });
    if (url !== `https://${f.env.AUTH0_DOMAIN}/oauth/token`) throw new Error('Unexpected provider endpoint');
    const body = new URLSearchParams(String(init?.body));posts.push(body);
    return Response.json({ id_token:tokens.get(body.get('code')!), access_token:'discard-login-access-token', refresh_token:'discard-login-refresh-token' });
  });
  vi.stubGlobal('fetch',fetch);
  async function invite(email='new@example.com', role='member') {
    const token=randomToken();f.db.raw.prepare('INSERT INTO invitations(id,organisation_id,email,role,token_hash,created_by,expires_at) VALUES(?,?,?,?,?,?,?)')
      .run(crypto.randomUUID(),'org-a',email,role,await hash(token),'alice',now()+600);return token;
  }
  async function start(invitation?:string, returnTo?:string) {
    const url = new URL('/auth/login', f.env.APP_ORIGIN);
    if (invitation) url.searchParams.set('invite', invitation);
    if (returnTo) url.searchParams.set('returnTo', returnTo);
    const r=await app.fetch(new Request(url),f.env);
    expect(r.status).toBe(302);const location=new URL(r.headers.get('location')!);const cookie=r.headers.get('set-cookie')!.split(';')[0]!;
    return { location, cookie };
  }
  async function finish(flow: Awaited<ReturnType<typeof start>>, claims: JWTPayload={}, options:{ badSignature?:boolean; kid?:string; cookie?:string }={}) {
    const id=crypto.randomUUID();
    const token=await new SignJWT({ sub:'new-subject',email:'new@example.com',name:'New colleague',email_verified:true,nonce:flow.location.searchParams.get('nonce'),
      iss:`https://${f.env.AUTH0_DOMAIN}/`,aud:f.env.AUTH0_CLIENT_ID,
      iat:now(),exp:now()+300,...claims }).setProtectedHeader({alg:'RS256',kid:options.kid??'test-key'}).sign(options.badSignature?other.privateKey:signing.privateKey);
    tokens.set(id,token);
    const request=new Request(`${f.env.APP_ORIGIN}/auth/callback?code=${id}&state=${flow.location.searchParams.get('state')}`,{headers:{cookie:options.cookie??flow.cookie}});
    return {response:await app.fetch(request,f.env),request,token};
  }
  return {...f,fetch,posts,invite,start,finish};
}

describe('DSH Auth0 sign-in',()=>{
  it.each([['settings', '/account#settings'], [undefined, '']])('returns shared-host sign-ins to the requested destination %s', async (returnTo, suffix) => {
    const f = await fixture();
    f.env.WORKSPACE_ROUTING = 'shared';
    const { response } = await f.finish(await f.start(await f.invite(), returnTo));
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(`${f.env.APP_ORIGIN}${suffix}`);
  });
  it.each([['settings', '/#settings'], ['https://external.example/', ''], ['//external.example/', '']])(
    'limits the post-sign-in destination for %s to an account route', async (returnTo, suffix) => {
      const f = await fixture();
      const flow = await f.start(await f.invite(), returnTo);
      expect(flow.location.searchParams.has('returnTo')).toBe(false);
      const { response } = await f.finish(flow);
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(`${f.env.APP_ORIGIN}${suffix}`);
    },
  );
  it('uses only identity scopes, PKCE and the shared Auth0 authority without forcing a fresh login',async()=>{
    const f=await fixture();const flow=await f.start();const p=flow.location.searchParams;
    expect(p.get('scope')).toBe('openid email profile');expect(p.get('code_challenge_method')).toBe('S256');expect(p.get('nonce')).toHaveLength(43);
    expect(p.get('redirect_uri')).toBe(`${f.env.APP_ORIGIN}/auth/callback`);expect(p.has('access_type')).toBe(false);expect(p.has('prompt')).toBe(false);expect(p.has('audience')).toBe(false);expect(flow.location.origin).toBe(`https://${f.env.AUTH0_DOMAIN}`);
    expect(flow.cookie).toContain('__Host-office_login_auth0');
  });
  it('enrols an invited Auth0 identity and retains no provider tokens',async()=>{
    const f=await fixture();const flow=await f.start(await f.invite());const {response,token}=await f.finish(flow);
    expect(response.status).toBe(302);expect(response.headers.get('set-cookie')).toContain('HttpOnly');expect(response.headers.get('location')).toBe(f.env.APP_ORIGIN);
    const identity=f.db.raw.prepare('SELECT * FROM login_identities').get();expect(identity).toMatchObject({provider:'auth0',subject:'new-subject'});
    expect(f.db.raw.prepare('SELECT role,status FROM memberships WHERE user_id=?').get(identity!.user_id!)).toMatchObject({role:'member',status:'active'});
    const sessionCookie=response.headers.get('set-cookie')!.match(/__Host-office_session=([^;]+)/)![1]!;
    expect(f.db.raw.prepare('SELECT token_hash FROM sessions WHERE user_id=?').get(identity!.user_id!)?.token_hash).toBe(await hash(sessionCookie));
    expect(await hash(f.posts[0]!.get('code_verifier')!)).toBe(flow.location.searchParams.get('code_challenge'));
    const saved=JSON.stringify(f.db.raw.prepare('SELECT * FROM users').all())+JSON.stringify(f.db.raw.prepare('SELECT * FROM sessions').all())+JSON.stringify(f.db.raw.prepare('SELECT * FROM login_identities').all());
    expect(saved).not.toContain(token);expect(saved).not.toContain('discard-login');expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM connections').get()?.n).toBe(0);
  });
  it('rejects Auth0 token redirects without forwarding credentials',async()=>{
    const f=await fixture();const flow=await f.start(await f.invite());
    f.fetch.mockResolvedValueOnce(new Response(null,{status:302,headers:{location:'https://untrusted.example/token'}}));
    const {response}=await f.finish(flow);
    expect(response.status).toBe(502);expect(f.fetch).toHaveBeenCalledTimes(1);
    expect(f.fetch.mock.calls[0]![1]?.redirect).toBe('manual');
    expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM login_identities').get()?.n).toBe(0);
  });
  it('refuses public signup and never links an existing account by its email alone',async()=>{
    const f=await fixture();expect((await f.finish(await f.start(),{email:'alice@example.com'})).response.status).toBe(403);
    expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM users').get()?.n).toBe(2);
  });
  it('requires an invitation matching the presented address',async()=>{
    const f=await fixture();expect((await f.finish(await f.start(await f.invite('another@example.com')))).response.status).toBe(403);
    expect(f.db.raw.prepare('SELECT redeemed_at FROM invitations').get()?.redeemed_at).toBeNull();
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
    expect(f.fetch).not.toHaveBeenCalled();expect((await f.finish(flow)).response.status).toBe(400);
  });
  it('does not accept office connection state as a login transaction',async()=>{
    const f=await fixture();const flow=await f.start(await f.invite());
    f.db.raw.prepare("UPDATE oauth_states SET purpose='connect:google'").run();
    expect((await f.finish(flow)).response.status).toBe(400);expect(f.fetch).not.toHaveBeenCalled();
  });
  it('rejects callback replay and allows a subsequent login with the same immutable identity',async()=>{
    const f=await fixture();const {response,request}=await f.finish(await f.start(await f.invite()));expect(response.status).toBe(302);
    expect((await app.fetch(request,f.env)).status).toBe(400);expect((await f.finish(await f.start())).response.status).toBe(302);
    expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM login_identities').get()?.n).toBe(1);
  });
  it('prevents linking another Auth0 subject even with a fresh invitation for the same address',async()=>{
    const f=await fixture();expect((await f.finish(await f.start(await f.invite()))).response.status).toBe(302);
    const invite=await f.invite();expect((await f.finish(await f.start(invite),{sub:'other-subject'})).response.status).toBe(409);
    expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM login_identities').get()?.n).toBe(1);
  });
  it('does not change an active membership role when an existing user redeems another invitation',async()=>{
    const f=await fixture();
    f.db.raw.prepare('INSERT INTO login_identities VALUES(?,?,?,?,?)').run('auth0',`https://${f.env.AUTH0_DOMAIN}/`,'alice-subject','alice',now());
    f.db.raw.prepare("UPDATE memberships SET role='admin' WHERE organisation_id='org-a' AND user_id='alice'").run();
    const invitation=await f.invite('alice@example.com','member');

    const {response}=await f.finish(await f.start(invitation),{sub:'alice-subject',email:'alice@example.com'});

    expect(response.status).toBe(302);
    expect(f.db.raw.prepare("SELECT role,status FROM memberships WHERE organisation_id='org-a' AND user_id='alice'").get())
      .toEqual({role:'admin',status:'active'});
  });
  it('reactivates an inactive membership with the invited role',async()=>{
    const f=await fixture();
    f.db.raw.prepare('INSERT INTO login_identities VALUES(?,?,?,?,?)').run('auth0',`https://${f.env.AUTH0_DOMAIN}/`,'alice-subject','alice',now());
    f.db.raw.prepare("UPDATE memberships SET role='admin',status='inactive' WHERE organisation_id='org-a' AND user_id='alice'").run();
    const invitation=await f.invite('alice@example.com','member');

    const {response}=await f.finish(await f.start(invitation),{sub:'alice-subject',email:'alice@example.com'});

    expect(response.status).toBe(302);
    expect(f.db.raw.prepare("SELECT role,status FROM memberships WHERE organisation_id='org-a' AND user_id='alice'").get())
      .toEqual({role:'member',status:'active'});
  });
  it('rejects tokens issued to another client rather than the dedicated DSH client',async()=>{
    const f=await fixture();expect((await f.finish(await f.start(await f.invite()),{aud:'ai-ireland-client'})).response.status).toBe(403);
  });
  it('disables login for a missing secret or malformed authority',async()=>{
    const f=await fixture();f.env.AUTH0_CLIENT_SECRET='';
    expect((await app.fetch(new Request(`${f.env.APP_ORIGIN}/auth/login`),f.env)).status).toBe(503);
    f.env.AUTH0_CLIENT_SECRET='test';f.env.AUTH0_DOMAIN='tenant.auth0.com@evil.example/path';
    expect((await app.fetch(new Request(`${f.env.APP_ORIGIN}/auth/login`),f.env)).status).toBe(503);expect(f.fetch).not.toHaveBeenCalled();
  });
  it('keeps an invitation single-use when enrolment races',async()=>{
    const f=await fixture();const invite=await f.invite();const first=await f.start(invite);const second=await f.start(invite);
    const responses=await Promise.all([f.finish(first,{sub:'one'}),f.finish(second,{sub:'two'})]);
    expect(responses.filter(r=>r.response.status===302)).toHaveLength(1);expect(responses.every(r=>[302,403,409].includes(r.response.status))).toBe(true);
    expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM login_identities').get()?.n).toBe(1);
  });
  it('removes local access and prevents a removed member from signing back in',async()=>{
    const f=await fixture();await f.finish(await f.start(await f.invite()));const row=f.db.raw.prepare('SELECT user_id FROM login_identities').get()!;
    f.db.raw.prepare('INSERT INTO workspaces(id,organisation_id,user_id,created_at) VALUES(?,?,?,?)').run('a'.repeat(32),'org-a',row.user_id!,now());
    expect((await app.fetch(accountRequest(`/api/members/${row.user_id}`,'DELETE'),f.env)).status).toBe(200);
    expect(f.stub.stopWorkspace).toHaveBeenCalled();expect(f.db.raw.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?').get(row.user_id!)?.n).toBe(0);
    expect((await f.finish(await f.start())).response.status).toBe(403);
  });
});
