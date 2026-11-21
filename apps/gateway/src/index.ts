import { deletePrivateResourceDrafts, drafts, listPrivateDrafts, purgeExpiredDrafts, workspaceDraftRequest } from './drafts.js';
import { purgeEstateDraftMaterial } from './estate-draft-material.js';
import { estateVoiceEnabled, purgeEstateVoiceDrafts } from './estate-voice.js';
import { estateTodayAttention } from './estate-workflow.js';
import { estateAgents, processEstateJobs } from './estate-agents.js';
import { pruneValuationLearning } from './valuation-learning.js';
import { readValuationDraftContext, valuationDraftPrompt, valuationDraftSubjectKey, valuationIdSchema } from './valuation-draft-launch.js';
import { crmAccountRoutes, processCrmBrochureJobs, staffWebsiteSettings } from './crm-integration.js';
import { crmPropertyGet } from './crm-property-store.js';
import { getCrmAccess } from './crm-access.js';
import {
  forwardWebsiteCatalogue, forwardWebsiteIntake, forwardWebsiteSite, websiteCataloguePaths,
  websiteIntakePath, websitePublicSitePath,
} from './crm-website-intake.js';
import {
  publicWebsiteNews, publicWebsiteNewsArticle, publicWebsiteNewsMedia, publicWebsitePage, staffWebsitePages, websitePages,
} from './website-pages.js';
import { reconcileWebsiteMedia } from './website-media.js';
export { CrmEstateBridge, CrmOfficeBridge } from './crm-integration.js';
export { EstateJob } from './estate-agents.js';
export { EstateContainer } from './estate-container.js';
import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { auth, authenticated, organisationContext, readPrincipal, sessionCookie } from './auth.js';
import { websiteEditorAuthenticated, websiteEditorExchange } from './website-editor-auth.js';
import { email } from './email.js';
import { mockCalendar } from './calendar-mock.js';
import { todo } from './todo.js';
import { connections } from './connections.js';
import { membership, privateWorkspace, audit } from './db.js';
import { boundedBody, boundedJson, decodeURIComponentHeader, hash, integerLimit, now, randomToken, requireSameOrigin, safeFilename } from './security.js';
import { modelConfigured, modelConnection } from './model.js';
import { officeLogo } from './office-logo.js';
import { agencyEmailAddresses } from './agency-email-addresses.js';
import { handlePropertyResultRequest, propertyFiles, propertyResults } from './property-result-publication.js';
import { documentPreviews, handleDocumentPreviewRequest } from './document-previews.js';
import { userTheme, themeWorkspace } from './theme.js';
import { accountProfile, agencyExperienceEnabled } from './account-profile.js';
import { ServerTiming } from './server-timing.js';
import { WORKSPACE_SAVE_INCOMPLETE } from './workspace.js';
import type { Workspace } from './workspace.js';
import { officePanelDocument } from './office-panel-document.js';
import { criticalAppearanceCspSource } from './critical-appearance.js';
import type { AppBindings, Env, WorkspaceRecord } from './types.js';
export { Workspace, ContainerProxy } from './workspace.js';
export { GrantVault } from './vault.js';

import { accountLaunchDestination, accountLaunchSection } from './account-launch.js';

const app = new Hono<AppBindings>();
const accountJsonMaximumBytes = 64 * 1024;
const estateWelcomeImage = '/images/estate-welcome.webp';
const propertyContextId = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);
type VerifiedPropertyWorkContext = {
  propertyId: string; propertyRevision: number; instructionId?: string; instructionRevision?: number;
};

async function verifyPropertyWorkContext(
  env: Env,
  actor: { organisationId: string; userId: string },
  input: { propertyId: string; instructionId?: string },
  requestSignal?: AbortSignal,
): Promise<VerifiedPropertyWorkContext> {
  if (!env.CRM) throw new HTTPException(503, { message: 'The CRM is unavailable.' });
  let response: Response;
  try {
    response = await env.CRM.fetch(new Request('https://crm.internal/crm/v1/operations/property.work.get', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-crm-agency-id': propertyContextId.parse(actor.organisationId),
        'x-crm-user-id': propertyContextId.parse(actor.userId),
      },
      body: JSON.stringify({ input }),
      signal: requestSignal ? AbortSignal.any([requestSignal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    }));
  } catch {
    requestSignal?.throwIfAborted();
    throw new HTTPException(503, { message: 'The CRM is unavailable.' });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const status = response.status === 403 ? 403 : response.status === 404 || response.status === 410 ? 404 : response.status === 409 ? 409 : 502;
    throw new HTTPException(status, { message: status === 404
      ? 'This property or instruction is no longer available.'
      : status === 403 ? 'You do not have access to this property.' : 'The property context could not be verified.' });
  }
  let body: unknown;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await boundedBody(response, 1024 * 1024))); }
  catch { requestSignal?.throwIfAborted(); throw new HTTPException(502, { message: 'The CRM returned an unreadable property context.' }); }
  const parsed = z.object({ result: z.looseObject({
    property: z.looseObject({ id: propertyContextId, revision: z.number().int().positive() }),
    selectedInstruction: z.looseObject({ id: propertyContextId, revision: z.number().int().positive() }).nullable(),
  }) }).safeParse(body);
  if (!parsed.success) throw new HTTPException(502, { message: 'The CRM returned an invalid property context.' });
  const envelope = parsed.data;
  if (envelope.result.property.id !== input.propertyId) throw new HTTPException(502, { message: 'The CRM returned a mismatched property context.' });
  if (input.instructionId && envelope.result.selectedInstruction?.id !== input.instructionId) {
    throw new HTTPException(502, { message: 'The CRM returned a mismatched instruction context.' });
  }
  return {
    propertyId: envelope.result.property.id, propertyRevision: envelope.result.property.revision,
    ...(input.instructionId ? {
      instructionId: input.instructionId, instructionRevision: envelope.result.selectedInstruction!.revision,
    } : {}),
  };
}
app.onError((error, c) => {
  const incompleteSave = error.message === WORKSPACE_SAVE_INCOMPLETE;
  const status = incompleteSave ? 503 : error instanceof HTTPException ? error.status : error instanceof z.ZodError ? 400 : 500;
  const message = incompleteSave || error instanceof HTTPException ? error.message : error instanceof z.ZodError ? 'Invalid request' : 'The operation could not be completed. Please retry.';
  // Deliberately omit request bodies, OAuth query strings and provider error objects.
  console.error(JSON.stringify({ event: 'request_failed', status, path: c.req.path, category: error.name }));
  return c.json({ error: message }, status);
});
app.use('*', async (c, next) => {
  const url = new URL(c.req.url);
  if (c.env.ENVIRONMENT !== 'local' && url.protocol !== 'https:') return c.redirect(`https://${url.host}${url.pathname}${url.search}`, 308);
  const workspace = /^w-([a-f0-9]{32})\./.exec(url.hostname);
  if (workspace && url.hostname === `w-${workspace[1]}.${c.env.WORKSPACE_DOMAIN}`) {
    if (c.env.SETUP_ONLY === 'true') return c.json({ error: 'Workspace setup is in progress' }, 503);
    if (c.env.WORKSPACE_ROUTING !== 'shared') return workspaceRequest(c.req.raw, c.env, workspace[1]!);
    if (!['GET', 'HEAD'].includes(c.req.method)) return c.json({ error: 'Open this workspace at the Reagent address before making changes.' }, 409);
    return legacyWorkspaceAccountEntry(url, c.env)
      ?? c.json({ error: 'This old workspace link is not a recognised Reagent screen.' }, 404);
  }
  if (url.origin !== c.env.APP_ORIGIN) return c.json({ error: 'Unknown host' }, 404);
  // ASSETS decodes URL paths before lookup. Keep the build-only owner document
  // inaccessible through both literal and encoded account asset aliases.
  if (isWorkspaceShellAsset(url.pathname)) return c.notFound();
  if (c.env.WORKSPACE_ROUTING === 'shared' && c.env.SETUP_ONLY !== 'true' && isSharedWorkspacePath(url.pathname)) {
    return workspaceRequest(c.req.raw, c.env);
  }
  await next();
  c.header('X-Content-Type-Options', 'nosniff'); c.header('Referrer-Policy', 'no-referrer');
  const publicIllustration = url.pathname === estateWelcomeImage && [200, 304].includes(c.res.status);
  // Only content-addressed build output is immutable. Check the response type
  // too: a missing asset can fall through to the static host's HTML document.
  const contentType = c.res.headers.get('content-type') ?? '';
  const accountBuildAsset = /^\/office-assets\/[\w-]+-[A-Z0-9]{8}\.(?:js|css)$/u.test(url.pathname)
    && [200, 304].includes(c.res.status)
    && /^(?:text\/(?:javascript|css)|application\/javascript)(?:;|$)/u.test(contentType);
  const nativeBuildAsset = /^\/office-assets\/native\/[a-f0-9]{16,64}\//u.test(url.pathname)
    && [200, 304].includes(c.res.status)
    && !/^text\/html(?:;|$)/u.test(contentType);
  const privateThumbnail = /^\/api\/estate-agents\/properties\/[^/]+\/assets\/[^/]+\/thumbnail$/u.test(url.pathname)
    && c.res.status === 200 && contentType === 'image/webp'
    && c.res.headers.get('cache-control') === 'private, max-age=604800';
  c.header('Cache-Control', accountBuildAsset || nativeBuildAsset ? 'public, max-age=31536000, immutable' : publicIllustration ? 'public, max-age=86400' : privateThumbnail ? 'private, max-age=604800' : 'no-store');
  const ancestor = c.get('officePanelAncestor') ?? "'none'";
  const frameSources = c.get('officePanelAncestor') ? "'self' blob:" : "'self'";
  c.header('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self' ${criticalAppearanceCspSource}; img-src 'self' data: https://mediaserver.4pm.ie https://coonan.com; media-src 'self' blob:; font-src 'self'; connect-src 'self'; frame-src ${frameSources}; frame-ancestors ${ancestor}; base-uri 'none'; form-action 'self'`);
  if (c.env.ENVIRONMENT !== 'local') c.header('Strict-Transport-Security', 'max-age=31536000');
});
app.get('/health', c => c.json({ status: 'ok', service: 'dsh-office', harness: '0.2.2-rc.5', setupRequired: c.env.SETUP_ONLY === 'true' }));
app.use('*', async (c, next) => {
  if (c.env.SETUP_ONLY !== 'true') return next();
  if (c.req.path === '/api/me') return c.json({ authenticated: false, loginConfigured: false, setupRequired: true, environment: c.env.ENVIRONMENT });
  if (/^\/(?:api|auth|connections|workspace|office-panel)(?:\/|$)/.test(c.req.path)) return c.json({ error: 'Account setup is in progress. Sign-in is not available yet.' }, 503);
  return next();
});
app.all(websiteIntakePath, c => forwardWebsiteIntake(c.req.raw, c.env.SETUP_ONLY === 'true' ? undefined : c.env.CRM));
app.all(websitePublicSitePath, c => forwardWebsiteSite(c.req.raw, c.env.SETUP_ONLY === 'true' ? undefined : c.env.CRM));
app.get('/website/v1/public/news', c => publicWebsiteNews(c.req.raw, c.env));
app.on(['GET', 'HEAD'], '/website/v1/public/news/:slug/media/:mediaId', c =>
  publicWebsiteNewsMedia(c.req.raw, c.env, c.req.param('slug'), c.req.param('mediaId')));
app.get('/website/v1/public/news/:slug', c => publicWebsiteNewsArticle(c.req.raw, c.env, c.req.param('slug')));
app.get('/website/v1/public/pages/:slug', c => publicWebsitePage(c.req.raw, c.env, c.req.param('slug')));
app.route('/website/v1/staff/exchange', websiteEditorExchange);
app.use('/website/v1/staff/editor/*', websiteEditorAuthenticated);
app.get('/website/v1/staff/editor/session', c => c.json(c.get('websiteEditor')));
app.route('/website/v1/staff/editor', staffWebsitePages);
app.route('/website/v1/staff/editor', staffWebsiteSettings);
for (const path of websiteCataloguePaths) {
  app.all(path, c => forwardWebsiteCatalogue(c.req.raw, c.env.SETUP_ONLY === 'true' ? undefined : c.env.CRM));
}
app.route('/auth', auth);
app.route('/connections', connections);
app.get('/api/me', async c => {
  const timing = new ServerTiming();
  const p = await timing.measure('profile_session', () => readPrincipal(c.env, getCookie(c, sessionCookie(c.env))));
  const profile = await accountProfile(c.env, p, timing);
  c.header('Server-Timing', timing.header());
  return c.json(profile);
});
app.get('/office-panel', async c => {
  const timing = new ServerTiming();
  const p = await timing.measure('panel_session', () => readPrincipal(c.env, getCookie(c, sessionCookie(c.env))));
  if (!p) throw new HTTPException(401, { message: 'Sign in to continue' });
  await timing.measure('panel_membership', () => membership(c.env, p));
  const requestedOrganisation = c.req.query('organisation');
  if (requestedOrganisation !== undefined && requestedOrganisation !== p.organisationId) {
    throw new HTTPException(409, { message: 'This panel belongs to a different agency' });
  }
  const [workspace, profile, documentResponse] = await Promise.all([
    timing.measure('panel_workspace', () => c.env.DB.prepare(
      'SELECT id FROM workspaces WHERE organisation_id=? AND user_id=? AND deleted_at IS NULL',
    ).bind(p.organisationId, p.userId).first<{ id: string }>()),
    // A profile read can fail independently of the authorised frame. In that
    // case let the client perform its normal recoverable /api/me retry.
    accountProfile(c.env, p, timing).catch(() => null),
    timing.measure('panel_document', () => c.env.ASSETS.fetch(new Request(`${c.env.APP_ORIGIN}/`))),
  ]);
  if (!workspace || workspace.id !== c.req.query('workspace') || !/^[a-f0-9]{32}$/.test(workspace.id)) {
    throw new HTTPException(404, { message: 'Workspace not found' });
  }
  if (profile && (!profile.authenticated || profile.user.id !== p.userId || profile.organisationId !== p.organisationId)) {
    throw new HTTPException(409, { message: 'This panel belongs to a different agency' });
  }
  // Only the signed-in user's active workspace can frame this account view.
  c.set('officePanelAncestor', workspaceOrigin(c.env, workspace.id));
  const response = await officePanelDocument(documentResponse, workspaceOrigin(c.env, workspace.id),
    { userId: p.userId, organisationId: p.organisationId! }, profile ?? undefined);
  response.headers.set('server-timing', timing.header());
  return response;
});
app.use('/api/*', authenticated);
const apiOrganisationContext: MiddlewareHandler<AppBindings> = (c, next) => {
  if (c.req.path === '/api/organisation' || c.req.path === '/api/preferences/theme') return next();
  return organisationContext(c, next);
};
app.use('/api/*', apiOrganisationContext);
app.route('/api/estate-agents', estateAgents);
app.route('/api/drafts', drafts);
app.route('/api/email', email);
app.route('/api/calendar-mock', mockCalendar);
app.route('/api/todo', todo);
app.route('/api/crm', crmAccountRoutes);
app.route('/api/property-results', propertyResults);
app.route('/api/property-files', propertyFiles);
app.route('/api/document-previews', documentPreviews);
app.route('/api/office-logo', officeLogo);
app.route('/api/agency-email-addresses', agencyEmailAddresses);
app.route('/api/website-pages', websitePages);
app.post('/api/preferences/theme', async c => {
  const preference = z.object({ appearance: z.enum(['system', 'light', 'dark']) }).strict()
    .parse(await boundedJson(c.req.raw, accountJsonMaximumBytes));
  const p = c.get('principal');
  await c.env.DB.prepare(`INSERT INTO user_preferences(user_id,appearance,updated_at) VALUES(?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET
      appearance=excluded.appearance,
      updated_at=excluded.updated_at`)
    .bind(p.userId, preference.appearance, now()).run();
  return c.json({ theme: await userTheme(c.env, p.userId) });
});
app.post('/api/organisation', async c => {
  const { organisationId } = z.object({ organisationId: z.string().max(100) }).strict()
    .parse(await boundedJson(c.req.raw, accountJsonMaximumBytes));
  const p = c.get('principal'); await membership(c.env, { ...p, organisationId });
  const [switched] = await c.env.DB.batch<{ token_hash: string }>([
    c.env.DB.prepare(`UPDATE sessions SET organisation_id=? WHERE token_hash=? AND user_id=? AND EXISTS(
      SELECT 1 FROM memberships m JOIN organisations o ON o.id=m.organisation_id
      WHERE m.organisation_id=? AND m.user_id=sessions.user_id AND m.status='active' AND o.deleted_at IS NULL
    ) RETURNING token_hash`).bind(organisationId, p.sessionHash, p.userId, organisationId),
    c.env.DB.prepare('DELETE FROM workspace_sessions WHERE session_hash=?').bind(p.sessionHash),
  ]);
  if (!switched?.results.length) throw new HTTPException(403, { message: 'Organisation access is not permitted' });
  const spaces = await c.env.DB.prepare('SELECT id FROM workspaces WHERE user_id=? AND deleted_at IS NULL').bind(p.userId).all<{ id: string }>();
  await Promise.all(spaces.results.map(s => c.env.WORKSPACES.getByName(s.id).revokeBrowserSessions()));
  return c.json({ ok: true });
});
app.get('/api/today', async c => {
  const timing = new ServerTiming();
  const principal = c.get('principal');
  await timing.measure('today_membership', () => membership(c.env, principal));
  const organisationId = principal.organisationId!;
  const enabled = agencyExperienceEnabled(c.env, organisationId)
    && await timing.measure('today_config', () => c.env.DB.prepare('SELECT 1 FROM estate_settings WHERE organisation_id=? AND enabled=1')
      .bind(organisationId).first());
  if (!enabled) throw new HTTPException(404, { message: 'Today is unavailable for this agency' });
  const section = z.enum(['attention', 'work', 'schedule']).parse(c.req.query('section'));
  const updatedAt = new Date().toISOString();
  if (section === 'attention') {
    const preview = await estateTodayAttention(c.env, organisationId, principal.userId, timing);
    c.header('Server-Timing', timing.header());
    return c.json({ section, updatedAt, items: preview.items,
      attentionIncomplete: preview.incomplete, attentionScanned: preview.scanned });
  }
  const workspace = await timing.measure('today_workspace', () => privateWorkspace(c.env, principal));
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  await timing.measure('today_init', () => stub.initialise(workspace.id));
  if (section === 'schedule') {
    const items = await timing.measure('today_schedule', () => stub.todaySchedule());
    c.header('Server-Timing', timing.header());
    return c.json({ section, updatedAt, items });
  }
  const [items, privateDrafts] = await Promise.all([
    timing.measure('today_work', () => stub.todayWork()),
    timing.measure('today_drafts', () => listPrivateDrafts(c.env, principal, 5)),
  ]);
  c.header('Server-Timing', timing.header());
  return c.json({ section, updatedAt, items, ...privateDrafts });
});
app.get('/api/workspace', async c => {
  const w = await privateWorkspace(c.env, c.get('principal')); const stub = c.env.WORKSPACES.getByName(w.id);
  await stub.initialise(w.id);
  // Durable Object RPC calls are promises at runtime, but the generated stub
  // type is not exposed as PromiseLike to typescript-eslint.
  const status = await (stub.status() as unknown as Promise<Awaited<ReturnType<Workspace['status']>>>);
  return c.json({ id: w.id, ...status });
});
app.post('/api/workspace/launch', async c => {
  const input = z.object({
    sessionId: z.string().min(1).max(200).optional(),
    intent: z.enum(['new', 'schedule', 'properties', 'email', 'property', 'valuation', 'account']).optional(),
    section: accountLaunchSection.optional(),
    destination: z.string().min(1).max(512).optional(),
    prompt: z.string().max(4000).optional(),
    propertyId: propertyContextId.optional(),
    instructionId: propertyContextId.optional(),
    valuationId: valuationIdSchema.optional(),
  }).strict().refine(value => !(value.sessionId && (value.intent || value.section || value.destination || value.prompt || value.propertyId || value.instructionId || value.valuationId)), 'Choose one launch destination')
    .refine(value => value.intent === 'account' ? Boolean(value.section && value.destination) : !value.section && !value.destination,
      'Account launches require one canonical destination')
    .refine(value => !value.prompt || value.intent === 'new' || value.intent === 'property', 'Drafts require a new task')
    .refine(value => value.intent === 'property' ? Boolean(value.propertyId) : !value.propertyId && !value.instructionId,
      'Property context requires a property launch')
    .refine(value => value.intent === 'valuation' ? Boolean(value.valuationId) : !value.valuationId,
      'A valuation launch requires a valuation case')
    .refine(value => !value.instructionId || Boolean(value.propertyId), 'Choose a property before an instruction')
    .parse(await boundedJson(c.req.raw, accountJsonMaximumBytes));
  const p = c.get('principal'); const w = await privateWorkspace(c.env, p);
  if (input.intent !== 'account' && !modelConfigured(c.env)) throw new HTTPException(503, { message: 'The model connection is not configured yet' });
  if (input.intent === 'account') {
    const destination = accountLaunchDestination(input.section!, input.destination!);
    if (!destination) throw new HTTPException(400, { message: 'Choose a canonical account destination' });
    if (destination.organisationId && destination.organisationId !== w.organisation_id) {
      throw new HTTPException(403, { message: 'This saved link belongs to another organisation' });
    }
    const [estate, crmAccess] = await Promise.all([
      c.env.DB.prepare('SELECT enabled FROM estate_settings WHERE organisation_id=?')
        .bind(w.organisation_id).first<{ enabled: number }>(),
      getCrmAccess(c.env, { userId: w.user_id, organisationId: w.organisation_id }),
    ]);
    const estateEnabled = estate?.enabled === 1;
    const agencyExperience = estateEnabled && agencyExperienceEnabled(c.env, w.organisation_id);
    const propertyRecords = crmAccess.crmScope != null || estateEnabled;
    if (input.section === 'website' && input.destination !== '#website' && input.destination !== '#website/submissions') {
      await membership(c.env, p, ['owner', 'admin']);
    }
    if (destination.fullCrm && crmAccess.crmScope !== 'full'
      || input.section === 'properties' && input.destination !== '#properties' && !propertyRecords
      || input.section === 'people' && !crmAccess.crmPeopleEnabled
      || input.section === 'website' && !crmAccess.crmScope
      || input.section === 'agency-brand' && !estateEnabled
      || input.section === 'today' && !agencyExperience
      || input.section === 'work' && input.destination !== '#work/files' && agencyExperience) {
      throw new HTTPException(403, { message: 'This account destination is unavailable' });
    }
  }
  const stub = c.env.WORKSPACES.getByName(w.id); await stub.initialise(w.id);
  if (input.sessionId && !await stub.hasSession(input.sessionId)) throw new HTTPException(404, { message: 'This conversation is no longer available' });
  const workspaceActor = { organisationId: w.organisation_id, userId: w.user_id };
  let valuationLaunch;
  if (input.intent === 'valuation') {
    const valuation = await readValuationDraftContext(c.env, workspaceActor, input.valuationId!, c.req.raw.signal);
    const subjectKey = await valuationDraftSubjectKey(valuation);
    const priorSession = await stub.valuationDraftSession(valuation.id, subjectKey);
    if (priorSession) {
      valuationLaunch = { intent: 'valuation' as const, sessionId: priorSession, valuationId: valuation.id, valuationRevision: valuation.revision,
        ...(valuation.data.propertyId ? { propertyId: valuation.data.propertyId } : {}) };
    } else {
      const context = valuation.data.propertyId
        ? await verifyPropertyWorkContext(c.env, workspaceActor, { propertyId: valuation.data.propertyId }, c.req.raw.signal)
        : undefined;
      valuationLaunch = { intent: 'valuation' as const, valuationId: valuation.id, valuationRevision: valuation.revision, ...context };
    }
  }
  const verified = input.intent === 'property'
    ? await verifyPropertyWorkContext(c.env, workspaceActor, {
      propertyId: input.propertyId!, ...(input.instructionId ? { instructionId: input.instructionId } : {}),
    }, c.req.raw.signal)
    : undefined;
  const launchIntent = valuationLaunch ?? (verified ? {
    intent: 'property' as const, ...verified, ...(input.prompt ? { prompt: input.prompt } : {}),
  } : input);
  // Account screens are gateway-owned and can open while the native Host boots.
  // Task launches still wait: their native mutation must not race readiness.
  if (input.intent === 'account') await stub.warm();
  else await stub.launch();
  const ticket = randomToken();
  await c.env.DB.prepare('INSERT INTO workspace_tickets(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,?)')
    .bind(await hash(ticket), w.id, p.sessionHash, now() + 60, Object.keys(launchIntent).length ? JSON.stringify(launchIntent) : null).run();
  return c.json({ url: `${workspaceOrigin(c.env, w.id)}/__office/enter?ticket=${ticket}` });
});
app.post('/api/workspace/stop', async c => {
  const w = await privateWorkspace(c.env, c.get('principal')); await c.env.WORKSPACES.getByName(w.id).stopWorkspace(); return c.json({ ok: true });
});
app.get('/api/workspace/valuation-enquiry-prefill/:token', async c => {
  const token = z.uuid().parse(c.req.param('token'));
  const principal = c.get('principal');
  if ((await getCrmAccess(c.env, principal)).crmScope !== 'full') throw new HTTPException(403, { message: 'Prospect capture requires Full CRM access.' });
  const workspace = await privateWorkspace(c.env, principal);
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  const handoff = await stub.valuationEnquiryHandoff(token);
  if (!handoff) throw new HTTPException(404, { message: 'The valuation handoff expired.' });
  const actor = { organisationId: workspace.organisation_id, userId: workspace.user_id };
  const valuation = handoff.valuationId
    ? await readValuationDraftContext(c.env, actor, handoff.valuationId, c.req.raw.signal)
    : undefined;
  const propertyId = valuation ? valuation.data.propertyId : handoff.propertyId;
  const property = propertyId ? await crmPropertyGet(c.env, actor, propertyId) : undefined;
  const subject = valuation?.data.suppliedSubject;
  const headers = { 'cache-control': 'private, no-store', 'x-office-organisation': workspace.organisation_id };
  return c.json({
    propertyId,
    address: property?.address ?? subject?.address ?? null,
    eircode: subject?.eircode ?? null,
    propertyType: property?.category ?? subject?.propertyType ?? null,
    purpose: valuation?.data.purpose ?? null,
  }, 200, headers);
});
app.post('/api/workspace/upload', async c => {
  const w = await privateWorkspace(c.env, c.get('principal'));
  let filename: string;
  try { filename = safeFilename(decodeURIComponentHeader(c.req.header('x-filename'), 'filename')); }
  catch (error) {
    if (error instanceof URIError) throw new HTTPException(400, { message: 'Invalid filename' });
    throw error;
  }
  const bytes = await boundedBody(c.req.raw, integerLimit(c.env.MAX_FILE_BYTES, 52428800, 52428800));
  const stub = c.env.WORKSPACES.getByName(w.id); await stub.initialise(w.id);
  return c.json(await stub.putArtifact(filename, bytes, c.req.header('content-type') ?? 'application/octet-stream', 'source'));
});
app.get('/api/files/:id', async c => {
  const w = await privateWorkspace(c.env, c.get('principal')); return c.env.WORKSPACES.getByName(w.id).artifact(c.req.param('id'));
});
app.delete('/api/files/:id', async c => {
  const p = c.get('principal'); const w = await privateWorkspace(c.env, p);
  const version = z.coerce.number().int().positive().parse(c.req.header('x-file-version'));
  const deleted = await c.env.WORKSPACES.getByName(w.id).deleteArtifact(c.req.param('id'), version);
  if (!deleted) throw new HTTPException(409, { message: 'This file changed before it could be deleted. Refresh All files and try again.' });
  await audit(c.env, 'file.deleted', 'success', p, c.req.param('id')); return c.json({ ok: true });
});
app.get('/api/conversations/:id/archive', async c => {
  const w = await privateWorkspace(c.env, c.get('principal'));
  return c.env.WORKSPACES.getByName(w.id).traceDownload(c.req.param('id'));
});
app.get('/api/conversations/:id/archive/status', async c => {
  const w = await privateWorkspace(c.env, c.get('principal'));
  return c.env.WORKSPACES.getByName(w.id).traceStatus(c.req.param('id'));
});
app.delete('/api/conversations/:id', async c => {
  const p = c.get('principal'); const w = await privateWorkspace(c.env, p);
  await c.env.WORKSPACES.getByName(w.id).deleteHistory(c.req.param('id')); await deletePrivateResourceDrafts(c.env, { userId: p.userId, organisationId: w.organisation_id }, 'chat', c.req.param('id')); await audit(c.env, 'conversation.deleted', 'success', p, c.req.param('id')); return c.json({ ok: true });
});
app.delete('/api/workspace', async c => {
  const p = c.get('principal'); const w = await privateWorkspace(c.env, p);
  await c.env.WORKSPACES.getByName(w.id).deleteWorkspace(w.id); await audit(c.env, 'workspace.deleted', 'success', p, w.id); return c.json({ ok: true });
});
app.get('/api/members', async c => {
  const p = c.get('principal'); await membership(c.env, p, ['owner', 'admin']);
  const members = await c.env.DB.prepare(`SELECT u.id,u.name,u.email,m.role,m.status FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.organisation_id=?`).bind(p.organisationId).all();
  return c.json({ organisationId: p.organisationId, members: members.results });
});
app.post('/api/invitations', async c => {
  const p = c.get('principal'); const role = await membership(c.env, p, ['owner', 'admin']);
  const input = z.object({ email: z.email(), role: z.enum(['admin', 'member']).default('member') }).strict()
    .parse(await boundedJson(c.req.raw, accountJsonMaximumBytes));
  if (role === 'admin' && input.role !== 'member') throw new HTTPException(403, { message: 'Only owners can invite administrators' });
  const email = input.email.toLowerCase();
  const existing = await c.env.DB.prepare(`SELECT m.role,m.status FROM users u JOIN memberships m ON m.user_id=u.id
    WHERE u.email=? AND m.organisation_id=?`).bind(email, p.organisationId).first<{ role: string; status: string }>();
  if (existing?.status === 'active') throw new HTTPException(409, { message: 'This person already has access to the organisation' });
  if (existing?.role === 'owner' || (role === 'admin' && existing?.role !== undefined && existing.role !== 'member')) {
    throw new HTTPException(403, { message: 'This membership cannot be changed by invitation' });
  }
  const token = randomToken(); const id = crypto.randomUUID();
  const saved = await c.env.DB.prepare(`INSERT INTO invitations(id,organisation_id,email,role,token_hash,created_by,expires_at)
    SELECT ?,?,?,?,?,?,? WHERE EXISTS (
      SELECT 1 FROM memberships issuer JOIN organisations o ON o.id=issuer.organisation_id
      WHERE issuer.organisation_id=? AND issuer.user_id=? AND issuer.status='active' AND o.deleted_at IS NULL
        AND (issuer.role='owner' OR (issuer.role='admin' AND ?='member'))
    ) RETURNING id`).bind(id, p.organisationId, email, input.role, await hash(token), p.userId, now() + 7 * 86400,
    p.organisationId, p.userId, input.role).first<{ id: string }>();
  if (!saved) throw new HTTPException(403, { message: 'Organisation access is not permitted' });
  await audit(c.env, 'invitation.created', 'success', p, id);
  const invitationPath = c.env.WORKSPACE_ROUTING === 'shared' ? '/account' : '/';
  return c.json({ url: `${c.env.APP_ORIGIN}${invitationPath}?invite=${token}`, expiresInDays: 7 });
});
app.delete('/api/members/:id', async c => {
  const p = c.get('principal'); await membership(c.env, p, ['owner', 'admin']);
  const targetId = c.req.param('id');
  const permitted = `SELECT 1 FROM memberships target JOIN memberships actor ON actor.organisation_id=target.organisation_id
    JOIN organisations o ON o.id=target.organisation_id
    WHERE target.organisation_id=? AND target.user_id=? AND actor.user_id=? AND actor.status='active'
    AND o.deleted_at IS NULL AND target.role<>'owner' AND (actor.role='owner' OR (actor.role='admin' AND target.role='member'))`;
  const [removed] = await c.env.DB.batch<{ user_id: string }>([
    c.env.DB.prepare(`UPDATE memberships SET status='inactive' WHERE organisation_id=? AND user_id=? AND EXISTS(${permitted}) RETURNING user_id`)
      .bind(p.organisationId, targetId, p.organisationId, targetId, p.userId),
    c.env.DB.prepare(`DELETE FROM invitations WHERE organisation_id=?
      AND (created_by=? OR email=(SELECT email FROM users WHERE id=?))
      AND redeemed_at IS NULL AND EXISTS(${permitted})`).bind(p.organisationId, targetId, targetId, p.organisationId, targetId, p.userId),
    c.env.DB.prepare(`DELETE FROM sessions WHERE organisation_id=? AND user_id=? AND EXISTS(${permitted})`)
      .bind(p.organisationId, targetId, p.organisationId, targetId, p.userId),
  ]);
  if (!removed?.results.length) throw new HTTPException(403, { message: 'This membership cannot be removed here' });
  const spaces = await c.env.DB.prepare('SELECT id FROM workspaces WHERE organisation_id=? AND user_id=?').bind(p.organisationId, targetId).all<{ id: string }>();
  await Promise.all(spaces.results.map(w => c.env.WORKSPACES.getByName(w.id).stopWorkspace(true)));
  return c.json({ ok: true });
});
app.all('/workspace/*', async c => {
  if (c.env.ENVIRONMENT !== 'local') return c.notFound();
  const p = await readPrincipal(c.env, getCookie(c, sessionCookie(c.env)));
  if (!p) throw new HTTPException(401);
  const w = await privateWorkspace(c.env, p);
  const url = new URL(c.req.url); url.pathname = url.pathname.replace(/^\/workspace/, '') || '/';
  return workspaceRequest(new Request(url, c.req.raw), c.env, w.id, true);
});
app.get('/account', c => c.env.ASSETS.fetch(new Request(`${c.env.APP_ORIGIN}/`)));
app.get('/account/*', c => {
  const url = new URL(c.req.url);
  url.pathname = url.pathname.replace(/^\/account/, '') || '/';
  return c.env.ASSETS.fetch(new Request(url, c.req.raw));
});
app.get('*', c => c.env.ASSETS.fetch(c.req.raw));

function isWorkspaceShellAsset(pathname: string): boolean {
  try {
    const decoded = new URL(decodeURIComponent(pathname), 'https://internal.invalid').pathname
      .replace(/\/+/gu, '/').replace(/^\/account(?=\/)/u, '');
    return /^\/workspace-shell(?:\.html)?\/?$/u.test(decoded);
  } catch { return true; }
}

function workspaceOrigin(env: Env, id: string): string {
  if (env.WORKSPACE_ROUTING === 'shared') return env.APP_ORIGIN;
  return env.ENVIRONMENT === 'local' ? `http://w-${id}.localhost:8787` : `https://w-${id}.${env.WORKSPACE_DOMAIN}`;
}

const sharedAccountPaths = [
  '/health', '/auth', '/connections', '/office-panel', '/account', websiteIntakePath, ...websiteCataloguePaths,
  // The build owns hashed modules under one reserved namespace.
  '/office-assets', '/appearance.js', '/paper-tokens.css', '/office-theme.css',
  '/images', '/crm-brochure-fonts',
  '/api/crm', '/api/workspace/valuation-enquiry-prefill',
  estateWelcomeImage, '/office-assets',
  '/api/me', '/api/organisation', '/api/preferences', '/api/estate-agents',
  '/api/today', '/api/drafts', '/api/calendar-mock', '/api/todo', '/api/email', '/api/files', '/api/property-results', '/api/property-files', '/api/document-previews',
  '/api/conversations', '/api/members', '/api/invitations', '/api/office-logo', '/api/agency-email-addresses', '/api/website-pages',
  '/website/v1/staff',
];

const sharedAccountWorkspacePaths = new Set([
  '/api/workspace', '/api/workspace/launch', '/api/workspace/stop', '/api/workspace/upload',
]);

function isSharedWorkspacePath(pathname: string): boolean {
  if (pathname === websitePublicSitePath) return false;
  if (pathname === '/website/v1/public/news' || pathname.startsWith('/website/v1/public/news/')) return false;
  if (pathname.startsWith('/website/v1/public/pages/')) return false;
  if (sharedAccountWorkspacePaths.has(pathname)) return false;
  return !sharedAccountPaths.some(path => pathname === path || pathname.startsWith(`${path}/`));
}

function requestCookie(request: Request, name: string): string | undefined {
  return request.headers.get('cookie')?.split(';').map(value => value.trim())
    .find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
}

function workspaceCookie(env: Env, token: string): string {
  const name = env.ENVIRONMENT === 'local' ? 'office_workspace' : '__Host-office_workspace';
  return `${name}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${env.ENVIRONMENT === 'local' ? '' : '; Secure'}`;
}

function accountScreen(screen: string | null | undefined): string | undefined {
  if (!screen) return undefined;
  const section = accountLaunchSection.safeParse(screen.split('/')[0]).data;
  if (!section) return undefined;
  if (accountLaunchDestination(section, `#${screen}`)) return screen;
  return accountLaunchDestination(section, `#${section}`) ? section : undefined;
}

function sharedAccountEntry(url: URL, env: Env, preferredScreen?: string): Response {
  const target = new URL(`/account${url.search}`, env.APP_ORIGIN);
  const screen = accountScreen(preferredScreen) ?? accountScreen(url.searchParams.get('screen'));
  if (screen) target.hash = screen;
  return new Response(null, { status: 303, headers: {
    location: target.href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
  } });
}

function legacyWorkspaceAccountEntry(url: URL, env: Env): Response | undefined {
  if (url.pathname === '/' || url.pathname === '/index.html') return sharedAccountEntry(url, env);
  let path: string;
  try { path = decodeURIComponent(url.pathname).replace(/^\/+|\/+$/gu, ''); }
  catch { return undefined; }
  const screen = accountScreen(path);
  return screen ? sharedAccountEntry(url, env, screen) : undefined;
}
async function openSharedWorkspace(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const accountToken = requestCookie(request, sessionCookie(env));
  const principal = await readPrincipal(env, accountToken);
  if (!principal?.organisationId) {
    return sharedAccountEntry(url, env);
  }
  const organisation = await env.DB.prepare(`SELECT e.enabled FROM memberships m
    JOIN organisations o ON o.id=m.organisation_id LEFT JOIN estate_settings e ON e.organisation_id=o.id
    WHERE m.user_id=? AND o.id=? AND m.status='active' AND o.deleted_at IS NULL`)
    .bind(principal.userId, principal.organisationId).first<{ enabled: number | null }>();
  if (!organisation) return sharedAccountEntry(url, env);
  const workspace = await privateWorkspace(env, principal);
  const stub = env.WORKSPACES.getByName(workspace.id);
  await stub.initialise(workspace.id);
  await stub.warm();
  const token = randomToken();
  const crmAccess = await getCrmAccess(env, { userId: principal.userId, organisationId: principal.organisationId });
  const agencyExperience = organisation.enabled === 1 && agencyExperienceEnabled(env, principal.organisationId);
  const section = agencyExperience ? 'today' : crmAccess.crmScope != null || organisation.enabled === 1 ? 'properties' : 'work';
  const launchIntent = JSON.stringify({ intent: 'account', section, destination: `#${section}` });
  await env.DB.prepare('INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,?)')
    .bind(await hash(token), workspace.id, principal.sessionHash, now() + 8 * 3600, launchIntent).run();
  return new Response(null, { status: 303, headers: {
    location: `/${url.search}`, 'set-cookie': workspaceCookie(env, token), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
  } });
}

const launchClaimField = '__officeLaunchClaim';
// A client attempt is bounded at 30 seconds. Keep the server lease beyond that
// boundary so a timed-out owner stops before another tab can take over.
const launchClaimSeconds = 60;
type StoredLaunchIntent = Record<string, unknown> & {
  [launchClaimField]?: { id: string; expiresAt: number };
};

function storedLaunchIntent(value: string): StoredLaunchIntent {
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid stored workspace launch');
  return parsed as StoredLaunchIntent;
}

function publicLaunchIntent(value: StoredLaunchIntent): Record<string, unknown> {
  const { [launchClaimField]: _claim, ...intent } = value;
  return intent;
}

async function workspaceRequest(request: Request, env: Env, workspaceId?: string, local = false): Promise<Response> {
  const url = new URL(request.url); const cookieName = env.ENVIRONMENT === 'local' ? 'office_workspace' : '__Host-office_workspace';
  // External document navigations must establish a same-site account page
  // before entering the private shell. Redirect chains retain cross-site
  // fetch metadata even after a shared-host workspace grant is issued.
  if (!workspaceId && request.method === 'GET' && ['/', '/index.html'].includes(url.pathname)
    && request.headers.get('sec-fetch-site') === 'cross-site'
    && request.headers.get('sec-fetch-mode') === 'navigate'
    && request.headers.get('sec-fetch-dest') === 'document') {
    return sharedAccountEntry(url, env);
  }
  const cookie = requestCookie(request, cookieName);
  const sharedAccountToken = workspaceId ? undefined : requestCookie(request, sessionCookie(env));
  if (url.pathname === '/__office/enter') {
    const ticket = url.searchParams.get('ticket'); if (!ticket) return new Response('Invitation link expired', { status: 401 });
    if (!workspaceId && !sharedAccountToken) return new Response('Sign in to open this workspace.', { status: 401 });
    const row = workspaceId
      ? await env.DB.prepare(`DELETE FROM workspace_tickets WHERE token_hash=? AND workspace_id=? AND expires_at>? RETURNING workspace_id,session_hash,launch_intent`).bind(await hash(ticket), workspaceId, now()).first<{ workspace_id: string; session_hash: string; launch_intent: string | null }>()
      : await env.DB.prepare(`DELETE FROM workspace_tickets WHERE token_hash=? AND session_hash=? AND expires_at>? RETURNING workspace_id,session_hash,launch_intent`).bind(await hash(ticket), await hash(sharedAccountToken!), now()).first<{ workspace_id: string; session_hash: string; launch_intent: string | null }>();
    if (!row) return new Response('Workspace link expired. Open it from your account again.', { status: 401 });
    const token = randomToken(); await env.DB.prepare('INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,?)').bind(await hash(token), row.workspace_id, row.session_hash, now() + 8 * 3600, row.launch_intent).run();
    return new Response(null, { status: 303, headers: { location: local ? '/workspace/' : '/', 'set-cookie': workspaceCookie(env, token), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  }
  if (url.pathname.startsWith('/__bridge') || url.pathname.startsWith('/__office')) return new Response('Open your workspace from DSH Office.', { status: 401 });
  if (!cookie) {
    if (!workspaceId && request.method === 'GET' && ['/', '/index.html'].includes(url.pathname)) {
      return url.searchParams.has('screen') ? sharedAccountEntry(url, env) : openSharedWorkspace(request, env);
    }
    return new Response('Open your workspace from DSH Office.', { status: 401 });
  }
  if (!workspaceId && !sharedAccountToken) {
    if (request.method === 'GET' && ['/', '/index.html'].includes(url.pathname)) {
      return url.searchParams.has('screen') ? sharedAccountEntry(url, env) : openSharedWorkspace(request, env);
    }
    return new Response('Sign in to open this workspace.', { status: 401 });
  }
  const query = `SELECT w.*,s.token_hash AS session_hash,ws.token_hash AS workspace_grant_hash,
    u.email AS user_email,u.name AS user_name FROM workspace_sessions ws JOIN sessions s ON s.token_hash=ws.session_hash
    JOIN workspaces w ON w.id=ws.workspace_id JOIN memberships m ON m.organisation_id=w.organisation_id AND m.user_id=w.user_id
    JOIN organisations o ON o.id=w.organisation_id JOIN users u ON u.id=w.user_id
    WHERE ws.token_hash=? ${workspaceId ? 'AND ws.workspace_id=?' : 'AND s.token_hash=?'} AND ws.expires_at>? AND s.expires_at>? AND w.deleted_at IS NULL
    AND s.user_id=w.user_id AND s.organisation_id=w.organisation_id AND m.status='active' AND o.deleted_at IS NULL`;
  const statement = env.DB.prepare(query);
  const allowed = workspaceId
    ? await statement.bind(await hash(cookie), workspaceId, now(), now()).first<WorkspaceRecord & { session_hash: string; workspace_grant_hash: string; user_email: string; user_name: string }>()
    : await statement.bind(await hash(cookie), await hash(sharedAccountToken!), now(), now()).first<WorkspaceRecord & { session_hash: string; workspace_grant_hash: string; user_email: string; user_name: string }>();
  if (!allowed) {
    if (!workspaceId && request.method === 'GET' && ['/', '/index.html'].includes(url.pathname)) {
      return url.searchParams.has('screen') ? sharedAccountEntry(url, env) : openSharedWorkspace(request, env);
    }
    return new Response('Your workspace session expired. Sign in again.', { status: 401 });
  }
  workspaceId = allowed.id;
  if (!['GET','HEAD'].includes(request.method) || request.headers.get('upgrade') === 'websocket') requireSameOrigin(request, local ? env.APP_ORIGIN : url.origin);
  if (request.headers.get('sec-fetch-site') === 'cross-site') return new Response('Cross-site request refused', { status: 403 });
  // The shared host can acquire a different workspace cookie while this tab
  // still holds a private draft or an open message from its original workspace.
  const nativeEmailPost = request.method === 'POST' && ['/api/dsh-email/mailbox', '/api/dsh-email/drafts', '/api/dsh-email/drafts/upload'].includes(url.pathname);
  const draftAttachment = ['GET', 'HEAD'].includes(request.method) && url.pathname === '/api/dsh-email/drafts';
  if (nativeEmailPost || draftAttachment) {
    const attachmentWorkspace = url.searchParams.getAll('workspace');
    const sameWorkspace = nativeEmailPost
      ? request.headers.get('x-office-workspace-id') === workspaceId && request.headers.get('x-office-organisation') === allowed.organisation_id
      : attachmentWorkspace.length === 1 && attachmentWorkspace[0] === workspaceId;
    if (!sameWorkspace) {
      return Response.json({ ok: false, error: { code: 'workspace_changed', message: 'This email view belongs to a different workspace. Reopen Email and try again.' } }, {
        status: 409, headers: { 'cache-control': 'private, no-store' },
      });
    }
  }
  if (url.pathname === '/api/document-previews' || url.pathname.startsWith('/api/document-previews/')) {
    if (!['GET', 'HEAD'].includes(request.method) && request.headers.get('x-office-organisation') !== allowed.organisation_id) {
      return Response.json({ error: 'This request belongs to a different organisation.' }, { status: 409 });
    }
    return handleDocumentPreviewRequest(request, env, {
      userId: allowed.user_id, organisationId: allowed.organisation_id, sessionHash: allowed.session_hash,
      email: allowed.user_email, name: allowed.user_name, activeCrmMembership: 1,
    }, allowed, local ? env.APP_ORIGIN : url.origin);
  }
  const propertyResultResponse = await handlePropertyResultRequest(request, env, allowed);
  if (propertyResultResponse) return propertyResultResponse;
  if (url.pathname === '/office-drafts' || url.pathname.startsWith('/office-drafts/')) {
    return workspaceDraftRequest(request, env, { userId: allowed.user_id, organisationId: allowed.organisation_id });
  }
  if (url.pathname === '/office-todo/tasks') {
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    if (request.headers.get('x-office-organisation') !== allowed.organisation_id) return Response.json({ error: 'This request belongs to a different organisation.' }, { status: 409 });
    const target = new URL(request.url);
    target.pathname = '/todo/tasks';
    return env.WORKSPACES.getByName(workspaceId).todoRequest(new Request(target, request));
  }
  if (url.pathname === '/office-todo/messages') {
    if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
    const query = z.object({ sessionId: z.string().min(1).max(256), before: z.string().regex(/^(0|[1-9][0-9]{0,4})$/u).optional() }).strict()
      .safeParse(Object.fromEntries(url.searchParams));
    if (!query.success || (query.data.before !== undefined && Number(query.data.before) > 50000)) return Response.json({ error: 'Invalid message request.' }, { status: 400 });
    return env.WORKSPACES.getByName(workspaceId).todoMessagePage(query.data.sessionId, query.data.before === undefined ? undefined : Number(query.data.before));
  }
  if (url.pathname === '/office-context' && request.method === 'GET') {
    const [estate, profile, theme, crmAccess] = await Promise.all([
      env.DB.prepare('SELECT enabled FROM estate_settings WHERE organisation_id=?').bind(allowed.organisation_id).first<{ enabled: number }>(),
      env.DB.prepare('SELECT name,email FROM users WHERE id=?').bind(allowed.user_id).first<{ name: string; email: string }>(),
      userTheme(env, allowed.user_id),
      getCrmAccess(env, { userId: allowed.user_id, organisationId: allowed.organisation_id }),
    ]);
    const webEnabled = modelConnection(env)?.provider === 'openrouter';
    const accountURL = env.WORKSPACE_ROUTING === 'shared' ? `${env.APP_ORIGIN}/account` : env.APP_ORIGIN;
    const agencyExperience = estate?.enabled === 1 && agencyExperienceEnabled(env, allowed.organisation_id);
    const voiceEnabled = agencyExperience && await estateVoiceEnabled(env, allowed.organisation_id);
    const websiteEnabled = crmAccess.crmScope !== null;
    return Response.json({ accountURL, workspaceId, userId: allowed.user_id, organisationId: allowed.organisation_id, agencyExperience, websiteEnabled, accountName: profile?.name, accountEmail: profile?.email, theme, ...crmAccess, estateAgents: { enabled: estate?.enabled === 1, voiceEnabled }, capabilities: { webSearch: webEnabled, webFetch: webEnabled } }, { headers: { 'cache-control': 'private, no-store' } });
  }
  const propertyBindingPath = /^\/sessions\/([^/]+)\/property-binding$/u.exec(url.pathname);
  const valuationBindingPath = /^\/sessions\/([^/]+)\/valuation-binding$/u.exec(url.pathname);
  const valuationEnquiryPath = /^\/sessions\/([^/]+)\/valuation-enquiry$/u.exec(url.pathname);
  if (valuationEnquiryPath && (request.method === 'GET' || request.method === 'POST')) {
    const sessionId = z.string().min(1).max(256).parse(decodeURIComponent(valuationEnquiryPath[1]!));
    const stub = env.WORKSPACES.getByName(workspaceId);
    await stub.initialise(workspaceId);
    const headers = { 'cache-control': 'private, no-store' };
    if (request.method === 'POST') {
      if (request.headers.get('x-office-workspace-id') !== workspaceId
        || (await getCrmAccess(env, { userId: allowed.user_id, organisationId: allowed.organisation_id })).crmScope !== 'full') {
        return Response.json({ error: 'The prospect workflow is unavailable for this workspace.' }, { status: 403, headers });
      }
      const token = await stub.startValuationEnquiryHandoff(sessionId);
      return token ? Response.json({ token }, { headers }) : Response.json({ error: 'This valuation conversation is unavailable.' }, { status: 404, headers });
    }
    return Response.json({ available: await stub.canStartValuationEnquiry(sessionId) }, {
      headers,
    });
  }
  if (valuationBindingPath) {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
    const headers = { 'cache-control': 'private, no-store' };
    let decoded: string;
    try { decoded = decodeURIComponent(valuationBindingPath[1]!); }
    catch { return Response.json({ error: 'Invalid conversation identifier.' }, { status: 400, headers }); }
    const sessionId = propertyContextId.parse(decoded);
    const requested = z.object({ receipt: z.string().min(8).max(256) }).strict().parse(await boundedJson(request, 4_096));
    const receipt = await hash(`office-launch-intent:${cookie}`);
    if (requested.receipt !== receipt) return Response.json({ error: 'This launch belongs to a different workspace session.' }, { status: 409, headers });
    const row = await env.DB.prepare('SELECT launch_intent FROM workspace_sessions WHERE token_hash=? AND workspace_id=?')
      .bind(await hash(cookie), workspaceId).first<{ launch_intent: string | null }>();
    const intent = z.object({
      intent: z.literal('valuation'), valuationId: valuationIdSchema, valuationRevision: z.number().int().positive(),
      sessionId: propertyContextId.optional(),
      propertyId: propertyContextId.optional(), propertyRevision: z.number().int().positive().optional(),
      instructionId: propertyContextId.optional(), instructionRevision: z.number().int().positive().optional(),
    }).loose().safeParse(row?.launch_intent ? storedLaunchIntent(row.launch_intent) : null);
    if (!intent.success) return Response.json({ error: 'This valuation is not part of the current launch.' }, { status: 409, headers });
    const actor = { organisationId: allowed.organisation_id, userId: allowed.user_id };
    const current = await readValuationDraftContext(env, actor, intent.data.valuationId, request.signal);
    if (current.revision !== intent.data.valuationRevision || current.data.propertyId !== (intent.data.propertyId ?? null)) {
      return Response.json({ error: 'This valuation case changed. Open it again to use the current details.' }, { status: 409, headers });
    }
    const stub = env.WORKSPACES.getByName(workspaceId);
    await stub.initialise(workspaceId);
    const subjectKey = await valuationDraftSubjectKey(current);
    if (intent.data.sessionId) {
      if (intent.data.sessionId !== sessionId || await stub.valuationDraftSession(current.id, subjectKey) !== sessionId) {
        return Response.json({ error: 'This draft is no longer linked to the valuation case.' }, { status: 409, headers });
      }
      return Response.json({ sessionId, prompt: valuationDraftPrompt(current) }, { headers });
    }
    const property = intent.data.propertyId && intent.data.propertyRevision ? {
      sessionId, propertyId: intent.data.propertyId, propertyRevision: intent.data.propertyRevision,
      ...(intent.data.instructionId ? { instructionId: intent.data.instructionId } : {}),
      ...(intent.data.instructionRevision ? { instructionRevision: intent.data.instructionRevision } : {}),
      receipt, bindingMode: 'launch' as const,
    } : undefined;
    if (property) {
      const latest = await verifyPropertyWorkContext(env, actor, property, request.signal);
      if (latest.propertyRevision !== property.propertyRevision || latest.instructionRevision !== property.instructionRevision) {
        return Response.json({ error: 'The CRM property changed. Open the case again to use the current property.' }, { status: 409, headers });
      }
    }
    const bound = await stub.bindValuationDraftSession(current.id, subjectKey, sessionId, property);
    return bound
      ? Response.json({ sessionId: bound, ...(bound === sessionId ? { prompt: valuationDraftPrompt(current) } : {}) }, { headers })
      : Response.json({ error: 'This valuation draft could not be linked. Open it again from Valuations.' }, { status: 409, headers });
  }
  if (propertyBindingPath) {
    let sessionId: string;
    try { sessionId = decodeURIComponent(propertyBindingPath[1]!); }
    catch { return Response.json({ error: 'Invalid conversation identifier.' }, { status: 400 }); }
    const stub = env.WORKSPACES.getByName(workspaceId);
    await stub.initialise(workspaceId);
    if (request.method === 'GET') {
      return Response.json(await stub.propertySessionContext(sessionId), { headers: { 'cache-control': 'private, no-store' } });
    }
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'GET, POST' } });
    const requested = z.object({
      propertyId: propertyContextId,
      instructionId: propertyContextId.optional(),
      receipt: z.string().min(8).max(256).optional(),
      bindingMode: z.enum(['launch', 'manual']),
      confirmed: z.literal(true).optional(),
    }).strict().parse(JSON.parse(new TextDecoder().decode(await boundedBody(request, 16 * 1024))));
    const tokenHash = await hash(cookie);
    let receipt: string;
    let launchContext: VerifiedPropertyWorkContext | undefined;
    if (requested.bindingMode === 'launch') {
      const expectedReceipt = await hash(`office-launch-intent:${cookie}`);
      if (requested.receipt !== expectedReceipt) {
        return Response.json({ error: 'This launch belongs to a different workspace session.' }, { status: 409 });
      }
      const row = await env.DB.prepare('SELECT launch_intent FROM workspace_sessions WHERE token_hash=? AND workspace_id=?')
        .bind(tokenHash, workspaceId).first<{ launch_intent: string | null }>();
      const intent = z.object({
        intent: z.literal('property'), propertyId: propertyContextId, instructionId: propertyContextId.optional(),
        propertyRevision: z.number().int().positive(), instructionRevision: z.number().int().positive().optional(),
      }).loose().safeParse(row?.launch_intent ? JSON.parse(row.launch_intent) : null);
      if (!intent.success || intent.data.propertyId !== requested.propertyId
        || (intent.data.instructionId ?? null) !== (requested.instructionId ?? null)) {
        return Response.json({ error: 'This property context is not part of the current launch.' }, { status: 409 });
      }
      launchContext = intent.data;
      receipt = expectedReceipt;
    } else {
      if (requested.confirmed !== true) {
        return Response.json({ error: 'Confirm before linking an existing private conversation.' }, { status: 409 });
      }
      receipt = await hash(['manual-property-binding', workspaceId, sessionId, requested.propertyId,
        requested.instructionId ?? '', tokenHash].join(':'));
    }
    // A lost binding response must remain retryable even if the CRM record is
    // edited before the browser repeats the request. The immutable stored
    // association is the authority once this exact context has been linked.
    const existing = await stub.propertySessionContext(sessionId);
    if (existing && existing.propertyId === requested.propertyId
      && existing.instructionId === (requested.instructionId ?? null) && existing.bindingMode === requested.bindingMode) {
      return Response.json(existing, { headers: { 'cache-control': 'private, no-store' } });
    }
    const verified = await verifyPropertyWorkContext(env, { organisationId: allowed.organisation_id, userId: allowed.user_id }, {
      propertyId: requested.propertyId, ...(requested.instructionId ? { instructionId: requested.instructionId } : {}),
    }, request.signal);
    if (launchContext && (verified.propertyRevision !== launchContext.propertyRevision
      || (verified.instructionRevision ?? null) !== (launchContext.instructionRevision ?? null))) {
      return Response.json({ error: 'This property changed after the private conversation was launched. Start a new property chat.' }, { status: 409 });
    }
    try {
      return Response.json(await stub.bindPropertySession({
        sessionId, ...verified, receipt, bindingMode: requested.bindingMode,
      }), { headers: { 'cache-control': 'private, no-store' } });
    } catch (error) {
      const message = error instanceof Error && [
        'Session not found', 'A property launch requires a new conversation', 'A running conversation cannot be linked',
        'A conversation with a pending message cannot be linked', 'This conversation is already linked to another property context',
        'This property launch receipt belongs to another conversation', 'This conversation is already being linked',
      ].includes(error.message) ? error.message : 'This conversation could not be linked to the property.';
      return Response.json({ error: message }, { status: error instanceof Error && error.message === 'Session not found' ? 404 : 409 });
    }
  }
  if (url.pathname === '/property-session-bindings' && request.method === 'GET') {
    const propertyId = propertyContextId.parse(url.searchParams.get('propertyId'));
    const instructionId = url.searchParams.has('instructionId') ? propertyContextId.parse(url.searchParams.get('instructionId')) : undefined;
    await verifyPropertyWorkContext(env, { organisationId: allowed.organisation_id, userId: allowed.user_id }, {
      propertyId, ...(instructionId ? { instructionId } : {}),
    }, request.signal);
    const stub = env.WORKSPACES.getByName(workspaceId);
    await stub.initialise(workspaceId);
    return Response.json({ sessions: await stub.listPropertySessions(propertyId, instructionId) }, {
      headers: { 'cache-control': 'private, no-store' },
    });
  }
  if (url.pathname === '/office-storage-guard.js' && request.method === 'GET' && env.WORKSPACE_ROUTING === 'shared') {
    const identity = JSON.stringify(workspaceId);
    const source = `(() => {
  const workspaceId = ${identity};
  const identityKey = 'dsh.office.workspace.v1';
  for (const storageName of ['localStorage', 'sessionStorage']) {
    try {
      const storage = window[storageName];
      if (storage.getItem(identityKey) === workspaceId) continue;
      for (let index = storage.length - 1; index >= 0; index -= 1) {
        const key = storage.key(index);
        if (key?.startsWith('dsh.')) storage.removeItem(key);
      }
      storage.setItem(identityKey, workspaceId);
    } catch {}
  }
})();`;
    return new Response(source, {
      headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'private, no-store' },
    });
  }
  if (url.pathname === '/office-launch-intent') {
    const headers = { 'cache-control': 'private, no-store' };
    const tokenHash = await hash(cookie);
    // A receipt belongs to this browser session even if another launch replaces its cookie.
    const receipt = await hash(`office-launch-intent:${cookie}`);
    if (request.method === 'POST') {
      const row = await env.DB.prepare('SELECT launch_intent FROM workspace_sessions WHERE token_hash=? AND workspace_id=?')
        .bind(tokenHash, workspaceId).first<{ launch_intent: string | null }>();
      if (!row?.launch_intent) return Response.json({ intent: null }, { headers });
      const stored = storedLaunchIntent(row.launch_intent);
      const intent = publicLaunchIntent(stored);
      const requestedClaim = request.headers.get('x-office-launch-claim');
      if (requestedClaim === null) return Response.json({ intent, receipt }, { headers });
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(requestedClaim)) {
        return Response.json({ error: 'Invalid workspace launch claim.' }, { status: 400, headers });
      }
      const timestamp = now();
      const activeClaim = stored[launchClaimField];
      if (activeClaim && activeClaim.id !== requestedClaim && activeClaim.expiresAt > timestamp) {
        return Response.json({
          intent, receipt, claimed: false,
          retryAfterMs: Math.min((activeClaim.expiresAt - timestamp + 1) * 1000, (launchClaimSeconds + 1) * 1000),
        }, { headers });
      }
      const claimed = JSON.stringify({ ...intent, [launchClaimField]: { id: requestedClaim, expiresAt: timestamp + launchClaimSeconds } });
      const result = await env.DB.prepare(`UPDATE workspace_sessions SET launch_intent=?
        WHERE token_hash=? AND workspace_id=? AND launch_intent=?`)
        .bind(claimed, tokenHash, workspaceId, row.launch_intent).run();
      if (result.meta.changes === 1) return Response.json({ intent, receipt, claimed: true }, { headers });
      const latest = await env.DB.prepare('SELECT launch_intent FROM workspace_sessions WHERE token_hash=? AND workspace_id=?')
        .bind(tokenHash, workspaceId).first<{ launch_intent: string | null }>();
      if (!latest?.launch_intent) return Response.json({ intent: null }, { headers });
      const latestStored = storedLaunchIntent(latest.launch_intent);
      const latestClaim = latestStored[launchClaimField];
      const ownsLatest = latestClaim?.id === requestedClaim && latestClaim.expiresAt > timestamp;
      return Response.json({
        intent: publicLaunchIntent(latestStored), receipt,
        claimed: ownsLatest,
        ...(!ownsLatest ? {
          retryAfterMs: latestClaim && latestClaim.expiresAt > timestamp
            ? Math.min((latestClaim.expiresAt - timestamp + 1) * 1000, (launchClaimSeconds + 1) * 1000)
            : 1000,
        } : {}),
      }, { headers });
    }
    if (request.method === 'DELETE') {
      if (request.headers.get('x-office-launch-receipt') !== receipt) {
        return Response.json({ error: 'This launch belongs to a different workspace session.' }, { status: 409, headers });
      }
      const row = await env.DB.prepare('SELECT launch_intent FROM workspace_sessions WHERE token_hash=? AND workspace_id=?')
        .bind(tokenHash, workspaceId).first<{ launch_intent: string | null }>();
      if (!row?.launch_intent) return new Response(null, { status: 204, headers });
      const activeClaim = storedLaunchIntent(row.launch_intent)[launchClaimField];
      const requestedClaim = request.headers.get('x-office-launch-claim');
      if (activeClaim && activeClaim.id !== requestedClaim) {
        return Response.json({ error: 'This launch is being restored in another browser tab.' }, { status: 409, headers });
      }
      const result = await env.DB.prepare(`UPDATE workspace_sessions SET launch_intent=NULL
        WHERE token_hash=? AND workspace_id=? AND launch_intent=?`)
        .bind(tokenHash, workspaceId, row.launch_intent).run();
      if (result.meta.changes !== 1) {
        return Response.json({ error: 'The workspace launch changed before it could be acknowledged.' }, { status: 409, headers });
      }
      return new Response(null, { status: 204, headers });
    }
    return new Response(null, { status: 405, headers: { ...headers, allow: 'POST, DELETE' } });
  }
  const helpMedia = /^\/office-assets\/help\/[a-z0-9][a-z0-9-]*\.(?:avif|png|webp|mp4|webm|vtt)$/u.test(url.pathname);
  if ((['/office-theme.css', '/appearance.js', '/paper-tokens.css'].includes(url.pathname)
    || /^\/office-assets\/native\/[a-f0-9]{16,64}\//u.test(url.pathname) || helpMedia) && ['GET', 'HEAD'].includes(request.method)) {
    const range = helpMedia ? request.headers.get('range') : null;
    return env.ASSETS.fetch(new Request(`${env.APP_ORIGIN}${url.pathname}`, { method: request.method, headers: range ? { range } : undefined }));
  }
  if (['GET', 'HEAD'].includes(request.method) && ['/', '/index.html'].includes(url.pathname)) {
    // This is the same pinned Harness client served by the Container, exported
    // at build time. Only its static document moves to the edge; native RPC,
    // chat, transport recovery and all mutable state retain their owners.
    const [shell, theme] = await Promise.all([
      env.ASSETS.fetch(new Request(`${env.APP_ORIGIN}/workspace-shell`)),
      userTheme(env, allowed.user_id),
    ]);
    if (!shell.ok || !shell.headers.get('content-type')?.includes('text/html')) {
      throw new HTTPException(503, { message: 'The workspace interface is unavailable. Please reload to retry.' });
    }
    const shellHeaders = new Headers(shell.headers);
    shellHeaders.delete('set-cookie');
    shellHeaders.delete('content-length');
    shellHeaders.set('cache-control', 'private, no-store');
    shellHeaders.set('referrer-policy', 'no-referrer');
    shellHeaders.set('x-content-type-options', 'nosniff');
    shellHeaders.set('content-security-policy', "frame-ancestors 'self'");
    const response = themeWorkspace(new Response(shell.body, { headers: shellHeaders }), theme.appearance,
      local ? '/workspace/office-theme.css' : '/office-theme.css',
      env.WORKSPACE_ROUTING === 'shared' ? '/office-storage-guard.js' : undefined);
    return request.method === 'HEAD' ? new Response(null, { headers: response.headers }) : response;
  }
  const headers = new Headers(request.headers); headers.delete('cookie'); headers.delete('authorization');
  for (const name of [...headers.keys()]) if (name.startsWith('x-office-') || name.startsWith('cf-access-')) headers.delete(name);
  headers.set('x-office-session-hash', allowed.session_hash);
  headers.set('x-office-workspace-grant-hash', allowed.workspace_grant_hash);
  // WebSocket upgrades must cross the Durable Object fetch transport, not RPC.
  const upstream = await env.WORKSPACES.getByName(workspaceId).fetch(new Request(request, { headers }));
  if (upstream.webSocket) return upstream;
  const outgoing = new Headers(upstream.headers); outgoing.delete('set-cookie'); outgoing.set('cache-control', 'private, no-store'); outgoing.set('referrer-policy', 'no-referrer'); outgoing.set('x-content-type-options', 'nosniff');
  if(!outgoing.has('content-security-policy'))outgoing.set('content-security-policy',"frame-ancestors 'self'");
  const response = new Response(upstream.body, { status: upstream.status, headers: outgoing });
  return response;
}
async function runMaintenancePhase(name: string, operation: () => Promise<unknown>, failures: unknown[]): Promise<void> {
  try { await operation(); }
  catch (error) { failures.push(error); console.error(JSON.stringify({ event: 'maintenance_phase_failed', phase: name, category: error instanceof Error ? error.name : 'Unknown' })); }
}

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env) {
    const failures: unknown[] = [];
    await runMaintenancePhase('expired_sessions', () => env.DB.batch([
      env.DB.prepare('DELETE FROM sessions WHERE expires_at<?').bind(now()),
      env.DB.prepare('DELETE FROM oauth_states WHERE expires_at<?').bind(now()),
      env.DB.prepare('DELETE FROM workspace_tickets WHERE expires_at<?').bind(now()),
      env.DB.prepare('DELETE FROM workspace_sessions WHERE expires_at<?').bind(now()),
    ]), failures);
    await runMaintenancePhase('estate_jobs', () => processEstateJobs(env), failures);
    await runMaintenancePhase('dsh_brochure_jobs', () => processCrmBrochureJobs(env), failures);
    await runMaintenancePhase('website_media', () => reconcileWebsiteMedia(env), failures);
    await Promise.all([
      runMaintenancePhase('valuation_learning', () => pruneValuationLearning(env), failures),
      runMaintenancePhase('drafts', () => purgeExpiredDrafts(env), failures),
      runMaintenancePhase('voice_drafts', () => purgeEstateVoiceDrafts(env), failures),
      runMaintenancePhase('draft_material', () => purgeEstateDraftMaterial(env), failures),
      runMaintenancePhase('operation_receipts', () => env.DB.prepare('DELETE FROM estate_operation_receipts WHERE created_at<?').bind(now() - 30 * 86400).run(), failures),
    ]);
    await runMaintenancePhase('workspaces', async () => {
      // Page through the complete inventory: deletion recovery is an hourly
      // retry, and a rotating single page could delay it by days at scale.
      const batchSize = 50;
      let after = '';
      while (true) {
        const workspaces = await env.DB.prepare('SELECT id FROM workspaces WHERE id>? ORDER BY id LIMIT ?')
          .bind(after, batchSize).all<{ id: string }>();
        if (!workspaces.results.length) break;
        for (const workspace of workspaces.results) {
          const stub = env.WORKSPACES.getByName(workspace.id);
          try {
            if (!await stub.resumeWorkspaceDeletion()) await stub.purgeDeleted();
          } catch (error) {
            failures.push(error);
            console.error(JSON.stringify({ event: 'workspace_maintenance_failed', workspaceId: workspace.id, category: error instanceof Error ? error.name : 'Unknown' }));
          }
        }
        after = workspaces.results[workspaces.results.length - 1]!.id;
        if (workspaces.results.length < batchSize) break;
      }
    }, failures);
    if (failures.length) throw new AggregateError(failures, 'Scheduled maintenance did not complete');
  },
} satisfies ExportedHandler<Env>;
export { app };
