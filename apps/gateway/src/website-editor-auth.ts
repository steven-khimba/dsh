import { getCookie } from 'hono/cookie';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { membership } from './db.js';
import { loginRateLimitedForRequest } from './login-rate-limit.js';
import { boundedJson, hash, now, randomToken, seal, unseal, gatewayIdentifier } from './security.js';
import type { AppBindings, Env, Principal } from './types.js';
import { configuredSite, requirePublishing } from './website-pages.js';
import {
  websiteEditorAreas, websiteEditorClientCredential, websitePublicOrigin, type WebsiteEditorArea,
} from './website-editor-config.js';

const identifier = gatewayIdentifier(100);
const browserState = z.string().min(16).max(512).regex(/^[A-Za-z0-9_-]+$/u);
const codeChallenge = z.string().length(43).regex(/^[A-Za-z0-9_-]+$/u);
const codeVerifier = z.string().min(43).max(128).regex(/^[A-Za-z0-9_-]+$/u);
const opaqueToken = z.string().length(43).regex(/^[A-Za-z0-9_-]+$/u);
const editorArea = z.enum(['news', 'pages', 'settings']);
const continuationPurpose = 'website-editor:continuation';
const codePurpose = 'website-editor:code';
const codeBinding = 'website-editor:code';
const grantBinding = 'website-editor:grant';
const codeLifetimeSeconds = 5 * 60;
const grantLifetimeSeconds = 60 * 60;

export interface WebsiteEditorRequest {
  siteId: string;
  state: string;
  codeChallenge: string;
  area: WebsiteEditorArea;
}

interface CodePayload extends WebsiteEditorRequest {
  userId: string;
  organisationId: string;
  sessionHash: string;
}

interface GrantPayload {
  version: 1;
  siteId: string;
  area: WebsiteEditorArea;
  userId: string;
  organisationId: string;
  sessionHash: string;
  expiresAt: number;
}

const requestSchema = z.object({ siteId: identifier, state: browserState, codeChallenge, area: editorArea }).strict();
const grantSchema = z.object({ version: z.literal(1), siteId: identifier, area: editorArea, userId: identifier,
  organisationId: identifier, sessionHash: opaqueToken, expiresAt: z.number().int().positive() }).strict();

function requestFromUrl(url: URL): WebsiteEditorRequest {
  return requestSchema.parse({ siteId: url.searchParams.get('siteId'), state: url.searchParams.get('state'),
    codeChallenge: url.searchParams.get('codeChallenge'), area: url.searchParams.get('area') });
}

function areaEnabled(env: Env, siteId: string, area: WebsiteEditorArea): boolean {
  return env.WEBSITE_EDITOR_PAUSED !== 'true'
    && websiteEditorClientCredential(env, siteId) !== null
    && websiteEditorAreas(env, siteId)[area];
}

function callbackUrl(env: Env, request: Pick<WebsiteEditorRequest, 'siteId' | 'state'>): URL {
  const origin = websitePublicOrigin(env, request.siteId);
  if (!origin) throw new HTTPException(404, { message: 'Website editing is unavailable for this site.' });
  const callback = new URL('/staff/editor/callback', origin);
  callback.searchParams.set('state', request.state);
  return callback;
}

export function websiteEditorErrorUrl(env: Env, request: WebsiteEditorRequest, error: string): string {
  const target = callbackUrl(env, request);
  target.searchParams.set('error', z.enum([
    'access_denied', 'choose_organisation', 'session_expired', 'sign_in_failed', 'unavailable',
  ]).parse(error));
  return target.toString();
}

export function websiteEditorErrorRedirect(env: Env, request: WebsiteEditorRequest, error: string): Response {
  return Response.redirect(websiteEditorErrorUrl(env, request, error), 303);
}

export async function resolveWebsiteEditorOrganisation(
  env: Env, userId: string,
): Promise<{ organisationId: string | null; error: 'access_denied' | 'choose_organisation' | null }> {
  const memberships = await env.DB.prepare(`SELECT m.organisation_id FROM memberships m
    JOIN organisations o ON o.id=m.organisation_id AND o.deleted_at IS NULL
    WHERE m.user_id=? AND m.status='active' AND m.role IN ('owner','admin') ORDER BY m.organisation_id`)
    .bind(userId).all<{ organisation_id: string }>();
  if (!memberships.results.length) return { organisationId: null, error: 'access_denied' };
  if (memberships.results.length !== 1) return { organisationId: null, error: 'choose_organisation' };
  return { organisationId: memberships.results[0]!.organisation_id, error: null };
}

async function storeContinuation(env: Env, request: WebsiteEditorRequest): Promise<string> {
  const token = randomToken();
  await env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(token), continuationPurpose, null,
      await seal(request, continuationPurpose, env.TOKEN_ENCRYPTION_KEYS), now() + 10 * 60).run();
  return token;
}

export async function consumeWebsiteEditorContinuation(env: Env, token: string): Promise<WebsiteEditorRequest> {
  const stateHash = await hash(opaqueToken.parse(token));
  const row = await env.DB.prepare(`DELETE FROM oauth_states WHERE state_hash=? AND purpose=? AND expires_at>?
    RETURNING payload`).bind(stateHash, continuationPurpose, now()).first<{ payload: string }>();
  if (!row) throw new HTTPException(400, { message: 'The website sign-in request expired. Start again from the website.' });
  try {
    return requestSchema.parse(await unseal<unknown>(row.payload, continuationPurpose, env.TOKEN_ENCRYPTION_KEYS));
  } catch { throw new HTTPException(400, { message: 'The website sign-in request is invalid.' }); }
}

export async function issueWebsiteEditorCode(
  env: Env,
  request: WebsiteEditorRequest,
  principal: Principal,
  verifiedSiteId?: string,
): Promise<string> {
  if (!areaEnabled(env, request.siteId, request.area) || !principal.organisationId) {
    return websiteEditorErrorUrl(env, request, 'access_denied');
  }
  if (verifiedSiteId !== request.siteId) {
    await membership(env, principal, ['owner', 'admin']);
  }
  if (verifiedSiteId !== request.siteId
    && await configuredSite(env, principal, AbortSignal.timeout(10_000)) !== request.siteId) {
    return websiteEditorErrorUrl(env, request, 'access_denied');
  }
  const code = randomToken();
  const payload: CodePayload = { ...request, userId: principal.userId,
    organisationId: principal.organisationId, sessionHash: principal.sessionHash };
  await env.DB.prepare('INSERT INTO oauth_states(state_hash,purpose,session_hash,payload,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(code), codePurpose, principal.sessionHash,
      await seal(payload, codeBinding, env.TOKEN_ENCRYPTION_KEYS), now() + codeLifetimeSeconds).run();
  const target = callbackUrl(env, request);
  target.searchParams.set('code', code);
  return target.toString();
}

async function secureEquals(left: string, right: string): Promise<boolean> {
  const [leftHash, rightHash] = await Promise.all([hash(left), hash(right)]);
  let difference = leftHash.length ^ rightHash.length;
  const length = Math.max(leftHash.length, rightHash.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (leftHash.charCodeAt(index) || 0) ^ (rightHash.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function bearer(request: Request): string | null {
  const authorization = request.headers.get('authorization');
  return authorization?.startsWith('Bearer ') === true && authorization.length > 7 ? authorization.slice(7) : null;
}

async function requireClient(env: Env, request: Request, siteId: string, useAuthorization = false): Promise<void> {
  const expected = websiteEditorClientCredential(env, siteId);
  const presented = useAuthorization ? bearer(request) : request.headers.get('x-website-editor-client');
  if (!expected || !presented || !await secureEquals(expected, presented)) {
    throw new HTTPException(401, { message: 'Website editor client authentication failed.' });
  }
}

async function principalForGrant(env: Env, grant: Pick<GrantPayload, 'sessionHash' | 'userId' | 'organisationId'>): Promise<Principal> {
  const row = await env.DB.prepare(`SELECT u.id AS userId,u.email,u.name,s.organisation_id AS organisationId
    FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.user_id=? AND s.organisation_id=? AND s.expires_at>? AND s.token_kind='browser'`)
    .bind(grant.sessionHash, grant.userId, grant.organisationId, now()).first<Omit<Principal, 'sessionHash'>>();
  if (!row) throw new HTTPException(401, { message: 'Sign in to Reagent again to continue editing.' });
  return { ...row, sessionHash: grant.sessionHash };
}

const exchangeInput = z.object({ siteId: identifier, code: opaqueToken, codeVerifier }).strict();
const codePayloadSchema = requestSchema.extend({ userId: identifier, organisationId: identifier,
  sessionHash: opaqueToken }).strict();

export const websiteEditorExchange = new Hono<AppBindings>();
websiteEditorExchange.post('/', async c => {
  if (await loginRateLimitedForRequest(c.req.header('cf-connecting-ip'), c.env, 'website-editor-exchange')) {
    throw new HTTPException(429, { message: 'Too many sign-in attempts. Try again shortly.' });
  }
  const input = exchangeInput.parse(await boundedJson(c.req.raw, 16 * 1024));
  await requireClient(c.env, c.req.raw, input.siteId, true);
  const stateHash = await hash(input.code);
  const row = await c.env.DB.prepare(`SELECT payload,session_hash FROM oauth_states
    WHERE state_hash=? AND purpose=? AND expires_at>?`).bind(stateHash, codePurpose, now())
    .first<{ payload: string; session_hash: string }>();
  if (!row) throw new HTTPException(400, { message: 'The website editor code expired or was already used.' });
  let payload: CodePayload;
  try { payload = await unseal<CodePayload>(row.payload, codeBinding, c.env.TOKEN_ENCRYPTION_KEYS); }
  catch { throw new HTTPException(400, { message: 'The website editor code is invalid.' }); }
  if (!codePayloadSchema.safeParse(payload).success || payload.siteId !== input.siteId
    || payload.codeChallenge !== await hash(input.codeVerifier) || payload.sessionHash !== row.session_hash) {
    throw new HTTPException(400, { message: 'The website editor code is invalid.' });
  }
  if (!areaEnabled(c.env, payload.siteId, payload.area)) {
    throw new HTTPException(403, { message: 'Website editing is unavailable.' });
  }
  const principal = await principalForGrant(c.env, payload);
  await requirePublishing(c.env, principal, payload.siteId, c.req.raw.signal);
  const consumed = await c.env.DB.prepare(`DELETE FROM oauth_states
    WHERE state_hash=? AND purpose=? AND expires_at>? AND payload=? AND session_hash=? RETURNING state_hash`)
    .bind(stateHash, codePurpose, now(), row.payload, row.session_hash).first();
  if (!consumed) throw new HTTPException(400, { message: 'The website editor code expired or was already used.' });
  const grantPayload: GrantPayload = { version: 1, siteId: payload.siteId, area: payload.area,
    userId: payload.userId, organisationId: payload.organisationId, sessionHash: payload.sessionHash,
    expiresAt: now() + grantLifetimeSeconds };
  return c.json({ grant: await seal(grantPayload, grantBinding, c.env.TOKEN_ENCRYPTION_KEYS),
    expiresIn: grantLifetimeSeconds });
});

export const websiteEditorAuthenticated: MiddlewareHandler<AppBindings> = async (c, next) => {
  const siteId = identifier.parse(c.req.header('x-website-site-id'));
  await requireClient(c.env, c.req.raw, siteId);
  const grantToken = bearer(c.req.raw);
  if (!grantToken) throw new HTTPException(401, { message: 'Website editor authorisation is required.' });
  let parsed: z.infer<typeof grantSchema>;
  try { parsed = grantSchema.parse(await unseal<unknown>(grantToken, grantBinding, c.env.TOKEN_ENCRYPTION_KEYS)); }
  catch { throw new HTTPException(401, { message: 'Website editor authorisation is invalid.' }); }
  if (parsed.expiresAt <= now() || parsed.siteId !== siteId || !areaEnabled(c.env, siteId, parsed.area)) {
    throw new HTTPException(401, { message: 'Website editor authorisation expired or is invalid.' });
  }
  const principal = await principalForGrant(c.env, parsed);
  await requirePublishing(c.env, principal, siteId, c.req.raw.signal);
  const path = new URL(c.req.url).pathname;
  const prefix = `/website/v1/staff/editor/${parsed.area}`;
  const sessionPath = path === '/website/v1/staff/editor/session' && c.req.method === 'GET';
  if (!sessionPath && path !== prefix && !path.startsWith(`${prefix}/`)) {
    throw new HTTPException(403, { message: 'This website editing session is out of scope.' });
  }
  c.set('principal', principal);
  c.set('websiteEditor', { siteId, area: parsed.area });
  await next();
};

export const websiteEditorAuthorization = new Hono<AppBindings>();
websiteEditorAuthorization.get('/authorize', async c => {
  const request = requestFromUrl(new URL(c.req.url));
  if (!areaEnabled(c.env, request.siteId, request.area)) return websiteEditorErrorRedirect(c.env, request, 'unavailable');
  const cookieName = c.env.ENVIRONMENT === 'local' ? 'office_session' : '__Host-office_session';
  const token = getCookie(c, cookieName);
  const sessionHash = token ? await hash(token) : null;
  const principal = sessionHash ? await c.env.DB.prepare(`SELECT u.id AS userId,u.email,u.name,s.organisation_id AS organisationId
    FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND s.token_kind='browser'`)
    .bind(sessionHash, now()).first<Omit<Principal, 'sessionHash'>>() : null;
  if (!principal || !sessionHash) {
    const clientKey = c.req.header('cf-connecting-ip');
    if (await loginRateLimitedForRequest(clientKey, c.env, 'website-editor')) {
      throw new HTTPException(429, { message: 'Too many sign-in attempts. Try again shortly.' });
    }
    const continuation = await storeContinuation(c.env, request);
    return c.redirect(`/auth/login?provider=google&editorContinuation=${encodeURIComponent(continuation)}`, 303);
  }
  if (!principal.organisationId) return websiteEditorErrorRedirect(c.env, request, 'choose_organisation');
  try {
    await membership(c.env, principal, ['owner', 'admin']);
    if (await configuredSite(c.env, { ...principal, sessionHash }, c.req.raw.signal) !== request.siteId) {
      return websiteEditorErrorRedirect(c.env, request, 'choose_organisation');
    }
  } catch (error) {
    if (error instanceof HTTPException && error.status === 403) {
      return websiteEditorErrorRedirect(c.env, request, 'access_denied');
    }
    return websiteEditorErrorRedirect(c.env, request, 'unavailable');
  }
  return c.redirect(await issueWebsiteEditorCode(c.env, request, { ...principal, sessionHash }, request.siteId), 303);
});
