import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { accountProfile } from './account-profile.js';
import { agencyEmailAddresses } from './agency-email-addresses.js';
import { nativeMockCalendar } from './calendar-mock.js';
import { nativeCrm } from './crm-integration.js';
import { privateWorkspace } from './db.js';
import { drafts } from './drafts.js';
import { nativeSharedEmail } from './email.js';
import { nativeAccount } from './native-account.js';
import { getNativeAIPreference, setNativeAIPreference } from './native-ai.js';
import { nativeError, nativeOwnerResponse } from './native-errors.js';
import { nativeFiles } from './native-files.js';
import { revokeNativeWorkspaceVoice } from './native-live-voice.js';
import { submitNativePrompt } from './native-prompt.js';
import {
  nativeLoginEnabled, nativeOrganisationEnabled, nativeTokenPattern, readNativePrincipal,
  refreshNativeSession, selectNativeOrganisation,
} from './native-sessions.js';
import { nativeWorkspace } from './native-workspace.js';
import { boundedJson, now, bearerToken43Pattern } from './security.js';
import { setUserTheme } from './theme.js';
import { today } from './today.js';
import { nativeTodo } from './todo.js';
import type { AppBindings, Env, NativePrincipal } from './types.js';

const organisationHeader = 'X-Office-Organisation';
const bearer = bearerToken43Pattern;
const uuid = z.uuid().transform(value => value.toLowerCase());

export const nativeAuthenticated: MiddlewareHandler<AppBindings> = async (c, next) => {
  if (!nativeLoginEnabled(c.env)) return nativeError(404, 'Native access is unavailable');
  // The native boundary accepts only bearer credentials. It does not create,
  // validate or attach browser or workspace session cookies.
  if (c.req.header('Cookie') !== undefined) return nativeError(400, 'Browser cookies are not accepted by this API');
  const access = bearer.exec(c.req.header('Authorization') ?? '')?.[1];
  const principal = access ? await readNativePrincipal(c.env, access) : null;
  if (!principal) return nativeError(401, 'Sign in to continue');
  c.set('nativePrincipal', principal);
  c.set('principal', principal);
  await next();
};

export const nativeOrganisationContext: MiddlewareHandler<AppBindings> = async (c, next) => {
  const expected = c.req.header(organisationHeader);
  const { organisationId } = c.get('principal');
  if (!expected) return nativeError(428, 'Select the organisation for this request');
  if (!organisationId || expected !== organisationId) return nativeError(409, 'Your organisation changed', 'organisation_changed');
  await next();
  // The workspace owner includes this header on its WebSocket handshake.
  if (!c.res.webSocket) c.header(organisationHeader, organisationId);
};

export const nativeAuthSessionRoutes = new Hono<AppBindings>();
nativeAuthSessionRoutes.post('/refresh', async c => {
  if (!nativeLoginEnabled(c.env)) return nativeError(404, 'Native access is unavailable');
  if (c.req.header('Cookie') !== undefined || c.req.header('Authorization') !== undefined) {
    return nativeError(400, 'Supply the refresh credential only');
  }
  const input = z.strictObject({ refreshToken: z.string().regex(nativeTokenPattern), requestId: uuid })
    .parse(await boundedJson(c.req.raw, 2048));
  return c.json(await refreshNativeSession(c.env, input.refreshToken, input.requestId));
});

async function profileForDevice(env: Env, principal: NativePrincipal) {
  const profile = await accountProfile(env, principal);
  if (!profile.authenticated) throw new HTTPException(401, { message: 'Sign in to continue' });
  const workspaceId = profile.organisationId ? (await privateWorkspace(env, principal)).id : null;
  return { ...profile, organisations: profile.organisations.filter(org => nativeOrganisationEnabled(env, org.id)),
    workspaceId, deviceId: principal.deviceId };
}

export const nativeApi = new Hono<AppBindings>();
nativeApi.use('*', nativeAuthenticated);
nativeApi.route('/', nativeAccount);
nativeApi.use('/workspace/*', nativeOrganisationContext);
nativeApi.post('/workspace/conversations/:conversationId/messages', submitNativePrompt);
nativeApi.route('/workspace', nativeWorkspace);
nativeApi.get('/today', nativeOrganisationContext, today);
nativeApi.use('/todo/*', nativeOrganisationContext);
nativeApi.route('/todo', nativeTodo);
nativeApi.use('/crm/*', nativeOrganisationContext);
nativeApi.route('/crm', nativeCrm);
nativeApi.use('/calendar-mock/*', nativeOrganisationContext);
nativeApi.route('/calendar-mock', nativeMockCalendar);
nativeApi.use('/files/*', nativeOrganisationContext);
nativeApi.route('/files', nativeFiles);
nativeApi.use('/drafts/*', nativeOrganisationContext, async (c, next) => {
  await next();
  c.res = await nativeOwnerResponse(c.res);
});
nativeApi.route('/drafts', drafts);
nativeApi.use('/email/*', nativeOrganisationContext);
nativeApi.route('/email', nativeSharedEmail);
nativeApi.use('/agency-email-addresses/*', nativeOrganisationContext);
nativeApi.route('/agency-email-addresses', agencyEmailAddresses);
nativeApi.get('/profile', async c => c.json(await profileForDevice(c.env, c.get('nativePrincipal')!)));
nativeApi.get('/preferences/ai', getNativeAIPreference);
nativeApi.put('/preferences/ai', setNativeAIPreference);
nativeApi.post('/preferences/theme', setUserTheme);
nativeApi.post('/organisation', async c => {
  const { organisationId } = z.strictObject({ organisationId: z.string().min(1).max(100) })
    .parse(await boundedJson(c.req.raw, 2048));
  const principal = c.get('nativePrincipal')!;
  await selectNativeOrganisation(c.env, principal, organisationId);
  if (organisationId !== principal.organisationId) {
    await revokeNativeWorkspaceVoice(c.env, principal.userId, principal.organisationId, principal.sessionHash);
  }
  const profile = await profileForDevice(c.env, { ...principal, organisationId, activeCrmMembership: 1 });
  if (profile.organisationId === null) return nativeError(403, 'Organisation access is not permitted');
  c.header(organisationHeader, profile.organisationId);
  return c.json(profile);
});

nativeApi.get('/devices', async c => {
  const principal = c.get('nativePrincipal')!;
  const rows = await c.env.DB.prepare(`SELECT device_id AS id,created_at AS createdAt,last_used_at AS lastUsedAt
    FROM sessions WHERE token_kind='ios' AND user_id=? AND expires_at>? ORDER BY last_used_at DESC,id LIMIT 100`)
    .bind(principal.userId, now()).all<{ id: string; createdAt: number; lastUsedAt: number }>();
  return c.json({ devices: rows.results.map(row => ({ ...row, current: row.id === principal.deviceId })) });
});

nativeApi.delete('/devices/:id', async c => {
  const principal = c.get('nativePrincipal')!;
  const target = c.req.param('id');
  const deviceId = target === 'current' ? principal.deviceId : uuid.parse(target);
  const deleted = await c.env.DB.prepare(`DELETE FROM sessions WHERE token_kind='ios' AND device_id=? AND user_id=?
    RETURNING token_hash,organisation_id`).bind(deviceId, principal.userId).first<{ token_hash: string; organisation_id: string | null }>();
  if (!deleted) return nativeError(404, 'Device session is unavailable');
  await revokeNativeWorkspaceVoice(c.env, principal.userId, deleted.organisation_id, deleted.token_hash);
  return c.body(null, 204);
});
