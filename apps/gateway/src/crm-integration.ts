import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { localConnectionScopes } from './providers.js';
import { dshHumanConfirmationOperations } from '@khimba/dsh-crm-tools/confirmation-policy';
import { membership } from './db.js';
import { draftProperty, renderDraftPdf } from './crm-draft-pdf.js';
import { loadBrochureArtwork } from './crm-brochure-artwork.js';
import { brochureStyleUpdate, loadBrochureFonts, maxBrochureStyleBytes, validateBrochureLogo, workspaceBrochureStyle } from './crm-brochure-style.js';
import { forwardedCrmHeaders } from './crm-forwarding.js';
import type { PropertyWorkAuthorisation } from './crm-runtime-scope.js';
import { boundedBody, boundedJson, requireSameOrigin, sha256Hex } from './security.js';
import type { AppBindings, Env, Principal } from './types.js';
import { getCrmAccess, getCrmScope } from './crm-access.js';
import { nativeError, nativeOwnerResponse } from './native-errors.js';
import { safeCrmServerTiming, ServerTiming } from './server-timing.js';
import { websiteEditorAreas, websitePublicOrigin } from './website-editor-config.js';
export { CrmOfficeBridge } from './crm-bridge.js';
export { getCrmAccess, getCrmScope } from './crm-access.js';
export {
  CrmEstateBridge,
  crmBrochureAlarmWorkMilliseconds,
  processCrmBrochureJobs,
  runCrmBrochureJob,
  type CrmBrochureJobResult,
} from './crm-brochure-jobs.js';
export {
  CurrentPropertyWorkUnavailable,
  crmBrochureArtifact,
  crmDocumentContent,
  currentPropertyWorkModelContext,
  handleCrmRuntimeRequest,
  type CrmRuntimeConversation,
  type CurrentPropertyWorkModelContext,
} from './crm-runtime-integration.js';

const identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);
const websiteIdentifier = z.string().min(1).max(100).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/u);
const publicTeamIdentifier = z.string().regex(/^public-team-[a-z0-9][a-z0-9-]{0,87}$/u);
const websiteTelephone = z.string().trim().min(1).max(100).regex(/^\+?[0-9(). -]+$/u).refine(value => {
  const digits = value.replace(/\D/gu, '').length;
  return digits >= 7 && digits <= 15;
}, 'Telephone numbers must contain 7 to 15 digits.');
const websiteTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
const websiteOpeningHours = z.object({
  week: z.array(z.object({ day: z.number().int().min(0).max(6), open: websiteTime, close: websiteTime }).strict())
    .max(7).superRefine((days, context) => {
      const seen = new Set<number>();
      for (const [index, day] of days.entries()) {
        if (seen.has(day.day)) context.addIssue({ code: 'custom', path: [index, 'day'], message: 'Each day must be unique.' });
        if (day.open >= day.close) context.addIssue({ code: 'custom', path: [index, 'close'], message: 'Closing time must follow opening time.' });
        seen.add(day.day);
      }
    }),
  note: z.string().trim().min(1).max(500).optional(),
}).strict();
const websiteSocialUrl = z.string().max(2_048).refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}, 'Enter a valid HTTPS URL without credentials.');
const websiteConfiguration = z.object({
  name: z.string().trim().min(1).max(120),
  legalName: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().min(1).max(1_000).optional(),
  accent: z.string().regex(/^#[0-9a-fA-F]{6}$/u).optional(),
  socialLinks: z.array(z.object({ label: z.string().trim().min(1).max(80), url: websiteSocialUrl }).strict()).max(10).optional(),
  offices: z.array(z.object({
    id: websiteIdentifier,
    name: z.string().trim().min(1).max(120),
    address: z.string().trim().min(1).max(500),
    telephone: websiteTelephone.optional(),
    email: z.email().max(320).optional(),
    openingHours: websiteOpeningHours.optional(),
  }).strict()).min(1).max(20).superRefine((offices, context) => {
    const seen = new Set<string>();
    for (const [index, office] of offices.entries()) {
      if (seen.has(office.id)) context.addIssue({ code: 'custom', path: [index, 'id'], message: 'Office IDs must be unique.' });
      seen.add(office.id);
    }
  }),
  team: z.array(z.object({
    id: publicTeamIdentifier,
    name: z.string().trim().min(1).max(120),
    title: z.string().trim().min(1).max(160).optional(),
    officeId: websiteIdentifier.optional(),
    telephone: websiteTelephone.optional(),
    email: z.email().max(320).optional(),
  }).strict()).min(1).max(100).optional(),
}).strict().superRefine((configuration, context) => {
  const offices = new Set(configuration.offices.map(office => office.id));
  const team = new Set<string>();
  for (const [index, member] of (configuration.team ?? []).entries()) {
    if (team.has(member.id)) context.addIssue({ code: 'custom', path: ['team', index, 'id'], message: 'Team member IDs must be unique.' });
    team.add(member.id);
    if (member.officeId !== undefined && !offices.has(member.officeId)) {
      context.addIssue({ code: 'custom', path: ['team', index, 'officeId'], message: 'Team member office must be public.' });
    }
  }
});
const maximumCrmDraftPropertyResponseBytes = 2 * 1024 * 1024;
const maximumCrmErrorResponseBytes = 64 * 1024;
const trackedValuationOperations = new Set([
  'prospect.save', 'prospect.convert', 'valuation.case.create', 'valuation.version.submit',
  'valuation.version.review', 'valuation.version.issue',
]);

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

async function crmErrorMessage(response: Response): Promise<string> {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await boundedBody(response, maximumCrmErrorResponseBytes)); }
  catch { return ''; }
}
function crmRequest(request: Request, actor: { agencyId: string; userId: string }, human = false, targetPath?: string,
  workScope?: PropertyWorkAuthorisation): Request {
  const source = new URL(request.url);
  const headers = forwardedCrmHeaders(request);
  headers.set('x-crm-agency-id', identifier.parse(actor.agencyId));
  headers.set('x-crm-user-id', identifier.parse(actor.userId));
  if (human) headers.set('x-crm-human-confirmation', '1');
  if (workScope) {
    const encoded = JSON.stringify(workScope);
    if (encoded.length > 8_192) throw new HTTPException(400, { message: 'The property work scope is too large.' });
    headers.set('x-crm-property-work-scope', encoded);
  }
  return new Request(`https://crm.internal${targetPath ?? source.pathname}`, {
    method: request.method, headers, body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
    redirect: 'manual', signal: request.signal, duplex: request.body ? 'half' : undefined,
  } as RequestInit);
}


/** Same-origin account route for direct staff actions and real human confirmations. */
export const crmAccountRoutes = new Hono<AppBindings>();
crmAccountRoutes.get('/openapi.json', async c => {
  const current = actor(c.get('principal'), true);
  return accountResponse(await crmFetch(c.env, crmRequest(c.req.raw, current, false, '/crm/v1/openapi.json')), current.agencyId);
});
async function staffDirectory(c: Context<AppBindings>): Promise<Response> {
  const principal = c.get('principal');
  const agencyId = principal.organisationId;
  const unavailable = () => c.json({ error: 'The staff directory requires People access.' }, 403);
  if (!c.env.CRM || !agencyId) return unavailable();
  const access = await getCrmAccess(c.env, principal);
  if (!access.crmPeopleEnabled) return unavailable();
  // Release scope and agency enablement are decided by CRM access above (via
  // the service binding, or the legacy directory read during migration). The
  // directory itself is local account data: users and memberships.
  const db = c.env.DB.withSession('first-primary');
  const staff = await db.prepare(`SELECT u.id,u.name,u.email,m.role
    FROM memberships m JOIN users u ON u.id=m.user_id
    JOIN memberships viewer ON viewer.organisation_id=m.organisation_id AND viewer.user_id=? AND viewer.status='active'
    JOIN organisations o ON o.id=m.organisation_id AND o.deleted_at IS NULL
    WHERE m.organisation_id=? AND m.status='active'
    ORDER BY u.name COLLATE NOCASE,u.id`).bind(principal.userId, agencyId).all<{ id: string; name: string; email: string; role: string }>();
  // Account identity and access remain owned by users/memberships. No phone is
  // recorded in that directory yet; never infer a CRM contact by name or email.
  return staff.results.length ? accountResponse(json({ staff: staff.results.map(member => ({
    id: member.id, name: member.name, email: member.email, phone: null, roles: [member.role],
  })) }), agencyId) : unavailable();
}
crmAccountRoutes.get('/staff', staffDirectory);
crmAccountRoutes.get('/provider-connections', async c => {
  const principal = c.get('principal');
  await membership(c.env, principal, ['owner', 'admin']);
  if (await getCrmScope(c.env, principal) !== 'full') return c.json({ error: 'CRM provider connections are unavailable for this organisation.' }, 403);
  const { agencyId } = actor(principal);
  const rows = await c.env.DB.prepare(`SELECT con.id,con.provider,con.email,con.scopes,con.status,con.generation,
      con.user_id AS designatedOwnerId,u.name AS ownerName,m.role AS ownerRole
    FROM connections con JOIN memberships m ON m.organisation_id=con.organisation_id AND m.user_id=con.user_id AND m.status='active'
    JOIN memberships viewer ON viewer.organisation_id=con.organisation_id AND viewer.user_id=? AND viewer.status='active' AND viewer.role IN ('owner','admin')
    JOIN users u ON u.id=con.user_id
    WHERE con.organisation_id=? AND con.status='connected' AND con.provider IN ('google','microsoft')
    ORDER BY u.name,con.provider,con.id LIMIT 100`).bind(principal.userId, agencyId).all<{ scopes: string } & Record<string, unknown>>();
  const connections = rows.results.flatMap(row => {
    const scopes = localConnectionScopes(row.provider, z.array(z.string()).parse(JSON.parse(row.scopes)));
    return scopes ? [{ ...row, isCurrentUser: row.designatedOwnerId === principal.userId, scopes }] : [];
  });
  return accountResponse(json({ connections }), agencyId);
});
const propertyBrochureEnvelope = z.object({
  input: z.record(z.string(), z.unknown()),
  idempotencyKey: z.string().min(8).max(160).regex(/^[a-zA-Z0-9_.:-]+$/u),
}).strict();
const propertyWorkflowKey = z.string().min(8).max(160).regex(/^[a-zA-Z0-9_.:-]+$/u);
const propertyReviewEnvelope = z.object({
  input: z.object({
    id: identifier, expectedRevision: z.number().int().positive(),
    instructionId: identifier, expectedInstructionRevision: z.number().int().positive(),
  }).strict(),
  idempotencyKey: propertyWorkflowKey,
}).strict();
const propertyBerReviewEnvelope = z.object({
  input: z.object({
    propertyId: identifier, expectedPropertyRevision: z.number().int().positive(),
    id: identifier, expectedRevision: z.number().int().positive(),
  }).strict(),
  idempotencyKey: propertyWorkflowKey,
}).strict();
const propertyInstructionApprovalEnvelope = z.object({
  input: z.object({
    propertyId: identifier, expectedPropertyRevision: z.number().int().positive(),
    id: identifier, expectedRevision: z.number().int().positive(),
  }).strict(),
  idempotencyKey: propertyWorkflowKey,
}).strict();
const viewingPublicationEnvelope = z.object({
  input: z.discriminatedUnion('published', [
    z.object({
      id: identifier,
      expectedRevision: z.number().int().positive(),
      published: z.literal(true),
      confirmedOpenToPublic: z.literal(true),
    }).strict(),
    z.object({
      id: identifier,
      expectedRevision: z.number().int().positive(),
      published: z.literal(false),
    }).strict(),
  ]),
  idempotencyKey: propertyWorkflowKey,
}).strict();

const websiteIntakeStatus = z.enum(['new', 'assigned', 'contacted', 'qualified', 'closed', 'spam']);
const websiteIntakeCursor = z.object({ updatedAt: z.iso.datetime(), id: identifier }).strict();
const websiteIntakeListInput = z.object({
  status: websiteIntakeStatus.optional(), before: websiteIntakeCursor.optional(),
  limit: z.number().int().min(1).max(100).optional(),
}).strict();
const websiteIntakeTransitionEnvelope = z.object({
  input: z.object({ id: identifier, expectedRevision: z.number().int().positive(), status: websiteIntakeStatus }).strict(),
  idempotencyKey: propertyWorkflowKey,
}).strict();
const websiteIntakeCapabilityEnvelope = z.object({
  confirmed: z.literal(true),
  input: z.object({
    enabled: z.boolean(), expectedEnabled: z.boolean(), expectedRevision: z.number().int().nonnegative(),
    qualificationRef: z.string().trim().min(1).max(500),
  }).strict(),
  idempotencyKey: propertyWorkflowKey,
}).strict();
const websiteIntakePrivacyOperation = z.enum(['export', 'anonymise', 'delete']);
const websiteIntakePrivacyProposalEnvelope = z.object({
  input: z.object({ id: identifier, operation: websiteIntakePrivacyOperation,
    reason: z.string().trim().min(1).max(500) }).strict(),
  idempotencyKey: propertyWorkflowKey,
}).strict();
const websiteIntakePrivacyConfirmationEnvelope = z.object({
  input: z.object({ proposalId: identifier }).strict(), idempotencyKey: propertyWorkflowKey,
}).strict();
const websiteRoutingEnvelope = z.object({
  confirmed: z.literal(true),
  input: z.object({
    siteId: websiteIdentifier,
    expectedRevision: z.number().int().nonnegative(),
    assignees: z.object({ enquiry: identifier.nullable(), valuation_request: identifier.nullable(),
      viewing_request: identifier.nullable() }).strict(),
  }).strict(),
  idempotencyKey: propertyWorkflowKey,
}).strict();

async function websiteConfigurationResponse(
  upstream: Response,
  env: Env,
  agencyId: string,
  expectedSiteId?: string,
): Promise<Response> {
  if (!upstream.ok) return accountResponse(upstream, agencyId);
  try {
    const decoded: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await boundedBody(upstream, 64 * 1024)));
    const parsed = z.looseObject({ result: z.looseObject({ siteId: websiteIdentifier }) }).safeParse(decoded);
    if (!parsed.success) throw new Error('Invalid CRM configuration response');
    const headers = new Headers(upstream.headers);
    headers.delete('content-length');
    headers.set('content-type', 'application/json');
    headers.set('cache-control', 'private, no-store');
    headers.set('x-office-organisation', agencyId);
    const { siteId } = parsed.data.result;
    if (expectedSiteId !== undefined && siteId !== expectedSiteId) {
      return accountResponse(json({ error: 'This website belongs to another agency.' }, 403), agencyId);
    }
    const publicOrigin = websitePublicOrigin(env, siteId);
    const editorAreas = websiteEditorAreas(env, siteId);
    return new Response(JSON.stringify({ ...parsed.data, result: { ...parsed.data.result,
      ...(editorAreas.pages || editorAreas.news || editorAreas.settings ? { editorAreas } : {}),
      ...(publicOrigin === null ? {} : { publicOrigin }) } }),
    { status: upstream.status, headers });
  } catch {
    return accountResponse(json({ error: 'The CRM returned an invalid website configuration.' }, 502), agencyId);
  }
}

async function loadWebsiteConfiguration(
  c: Context<AppBindings>,
  options: { readonly requireActiveCrmMembership: boolean; readonly expectedSiteId?: string },
) {
  const principal = c.get('principal');
  const current = actor(principal, options.requireActiveCrmMembership);
  await membership(c.env, principal, ['owner', 'admin']);
  if (!await getCrmScope(c.env, principal)) {
    return accountResponse(json({ error: 'Website configuration is unavailable for this workspace.' }, 403), current.agencyId);
  }
  const request = new Request(c.req.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: c.req.raw.signal,
    body: JSON.stringify({ input: {} }),
  });
  return websiteConfigurationResponse(await crmFetch(c.env, crmRequest(request, current, false,
    '/crm/v1/operations/website.site.configuration.get')), c.env, current.agencyId, options.expectedSiteId);
}

async function saveWebsiteConfiguration(
  c: Context<AppBindings>,
  options: {
    readonly requireAccountOrigin: boolean;
    readonly requireActiveCrmMembership: boolean;
    readonly expectedSiteId?: string;
  },
) {
  if (options.requireAccountOrigin) requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const principal = c.get('principal');
  const current = actor(principal, options.requireActiveCrmMembership);
  await membership(c.env, principal, ['owner', 'admin']);
  if (!await getCrmScope(c.env, principal)) {
    return accountResponse(json({ error: 'Website configuration is unavailable for this workspace.' }, 403), current.agencyId);
  }
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, 32 * 1024))); }
  catch { return accountResponse(json({ error: 'Enter valid public website details.' }, 400), current.agencyId); }
  const parsed = z.object({
    confirmed: z.literal(true),
    input: z.object({
      siteId: websiteIdentifier,
      configuration: websiteConfiguration,
      expectedConfigurationSha256: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
    }).strict(),
  }).strict().safeParse(body);
  if (!parsed.success) {
    return accountResponse(json({ error: 'Review and explicitly confirm valid public website details.' }, 400), current.agencyId);
  }
  if (options.expectedSiteId !== undefined && parsed.data.input.siteId !== options.expectedSiteId) {
    return accountResponse(json({ error: 'This website editing session is scoped to another site.' }, 403), current.agencyId);
  }
  const canonical = JSON.stringify(parsed.data.input);
  const idempotencyKey = `website-site-configuration:${await sha256Hex(new TextEncoder().encode(canonical))}`;
  const request = new Request(c.req.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: c.req.raw.signal,
    body: JSON.stringify({ input: parsed.data.input, idempotencyKey }),
  });
  return websiteConfigurationResponse(await crmFetch(c.env, crmRequest(request, current, true,
    '/crm/v1/operations/website.site.configuration.set')), c.env, current.agencyId, options.expectedSiteId);
}

async function websiteIntakeAvailable(env: Env, principal: Principal): Promise<boolean> {
  const access = await getCrmAccess(env, principal);
  if (access.crmScope === 'full') return true;
  if (access.crmScope !== 'catalogue_demo' || !principal.organisationId) return false;
  const db = env.DB.withSession('first-primary');
  const columns = await db.prepare("SELECT name FROM pragma_table_info('crm_agencies')").all<{ name: string }>();
  const available = new Set(columns.results.map(column => column.name));
  if (!['website_intake_approved_at', 'website_intake_approved_by', 'website_intake_qualification_ref',
    'website_intake_operation_key', 'website_intake_revision']
    .every(column => available.has(column))) {
    throw new HTTPException(503, { message: 'Website submission capability has not been migrated in this environment.' });
  }
  // A non-zero revision proves this agency previously enabled the narrowly
  // scoped intake workflow. Retained submissions remain reachable after public
  // collection or People access is revoked; the CRM still exposes only its
  // website-specific projection and privacy operations.
  return await db.prepare(`SELECT 1 AS available FROM crm_agencies a
    JOIN memberships m ON m.organisation_id=a.agency_id AND m.user_id=? AND m.status='active'
    WHERE a.agency_id=? AND a.enabled=1 AND a.release_scope='catalogue_demo'
      AND a.website_intake_revision>0 LIMIT 1`)
    .bind(principal.userId, principal.organisationId).first('available') === 1;
}

const catalogueManifestSourceUrl = z.string().max(500)
  .regex(/^https:\/\/coonan\.com\/property\/[a-zA-Z0-9%._-]+\/$/u);
const catalogueManifestEntry = z.object({
  sourceId: z.string().regex(/^[1-9][0-9]{0,31}$/u),
  sourceUrl: catalogueManifestSourceUrl,
  property: z.record(z.string(), z.unknown()),
  ber: z.record(z.string(), z.unknown()).nullable(),
}).strict();
const catalogueManifestBase = {
  version: z.literal(1),
  snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  capturedAt: z.iso.datetime(),
} as const;
const recentCatalogueBase = { ...catalogueManifestBase,
  source: z.literal('https://coonan.com/recent-transactions/'),
  entries: z.array(catalogueManifestEntry.extend({ ber: z.null() }).strict()).min(1).max(500) } as const;
const recentCatalogueManifest = z.union([
  z.object({ ...recentCatalogueBase, profile: z.literal('recent_transactions_card_v1') }).strict(),
  z.object({ ...recentCatalogueBase, profile: z.literal('recent_transactions_detail_v1'),
    detailEvidenceGaps: z.array(z.object({ sourceId: z.string().regex(/^[1-9][0-9]{0,31}$/u),
      sourceHtmlSha256: z.string().regex(/^[a-f0-9]{64}$/u), reason: z.string().min(1).max(500) }).strict()).max(500) }).strict(),
]);
const availableCatalogueManifest = z.object({
  ...catalogueManifestBase,
  source: z.enum([
    'https://coonan.com/property-listings/residential/residential-for-sale/',
    'https://coonan.com/property-listings/',
  ]),
  entries: z.array(catalogueManifestEntry).min(1).max(200),
  expectedPreviousSnapshotSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  expectedPreviousProperties: z.number().int().min(1).max(200),
  maximumRemovedProperties: z.number().int().min(0).max(10),
}).strict();
const maximumCatalogueManifestBytes = 8 * 1024 * 1024;

export async function crmDraftBrochure(
  env: Env,
  principal: Principal,
  propertyId: string,
  instructionId: string | undefined,
  signal: AbortSignal,
  requireRevision = true,
): Promise<{ bytes: Uint8Array; filename: string; revision: number }> {
  const current = actor(principal, true);
  const checkedPropertyId = identifier.parse(propertyId);
  const checkedInstructionId = instructionId === undefined ? undefined : identifier.parse(instructionId);
  const request = new Request('https://office.invalid/document-preview', {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: JSON.stringify({ input: { id: checkedPropertyId, includeEditor: true,
      ...(checkedInstructionId ? { instructionId: checkedInstructionId } : {}) } }),
  });
  const response = await crmFetch(env, crmRequest(request, current, false, '/crm/v1/operations/property.catalogue.get'));
  if (!response.ok) {
    const message = await crmErrorMessage(response);
    throw new HTTPException(response.status as 400, { message: message || 'The property draft is unavailable.' });
  }
  let body: { result?: { property?: unknown } };
  try { body = await boundedJson(response, maximumCrmDraftPropertyResponseBytes) as typeof body; }
  catch { throw new HTTPException(502, { message: 'The CRM returned invalid property data.' }); }
  const property = draftProperty.extend({ revision: z.number().int().positive().optional() }).safeParse(body.result?.property);
  const selected = z.object({ editor: z.object({ instruction: z.object({ id: identifier }) }) }).safeParse(body.result?.property);
  if (!property.success || property.data.id !== checkedPropertyId || requireRevision && property.data.revision === undefined
    || checkedInstructionId && (!selected.success || selected.data.editor.instruction.id !== checkedInstructionId)) {
    throw new HTTPException(502, { message: 'The property data could not be used to generate this draft.' });
  }
  const [{ style }, artwork, fonts] = await Promise.all([
    workspaceBrochureStyle(env, current.agencyId),
    loadBrochureArtwork(env.FILES, current.agencyId, checkedPropertyId).catch((error: unknown) => {
      console.warn('CRM brochure artwork unavailable', error instanceof Error ? error.name : 'UnknownError');
      return undefined;
    }),
    loadBrochureFonts(env, current.agencyId).catch(() => undefined),
  ]);
  const pdf = await renderDraftPdf(property.data, style, signal, artwork, fonts);
  if (!await getCrmScope(env, principal)) throw new HTTPException(403, { message: 'Workspace access is no longer available.' });
  const title = property.data.title.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^a-zA-Z0-9]+/gu, '-').slice(0, 80).replace(/^-|-$/gu, '');
  return { bytes: Uint8Array.from(pdf), filename: `${title || 'property'}-draft.pdf`, revision: property.data.revision ?? 1 };
}

crmAccountRoutes.get('/brochure-style', async c => {
  const principal = c.get('principal');
  const { agencyId } = actor(principal);
  await membership(c.env, principal, ['owner']);
  if (!await getCrmScope(c.env, principal)) return c.json({ error: 'Brochure style is unavailable for this workspace.' }, 403);
  return accountResponse(json(await workspaceBrochureStyle(c.env, agencyId)), agencyId);
});
crmAccountRoutes.put('/brochure-style', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const principal = c.get('principal');
  const { agencyId, userId } = actor(principal);
  await membership(c.env, principal, ['owner']);
  if (!await getCrmScope(c.env, principal)) return c.json({ error: 'Brochure style is unavailable for this workspace.' }, 403);
  const bytes = await boundedBody(c.req.raw, maxBrochureStyleBytes);
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { return c.json({ error: 'Invalid brochure style.' }, 400); }
  const parsed = brochureStyleUpdate.safeParse(body);
  if (!parsed.success) return c.json({ error: 'Check the brochure name, colour and logo.' }, 400);
  const { revision, style } = parsed.data;
  if (style.logo && !await validateBrochureLogo(style.logo)) {
    return c.json({ error: 'Use a readable PNG or JPEG logo up to 144 KB and 1.5 megapixels.' }, 400);
  }
  const saved = await c.env.DB.withSession('first-primary').prepare(`
    INSERT INTO dsh_brochure_styles(agency_id,revision,style_json)
    SELECT o.id,1,? FROM organisations o
    JOIN memberships m ON m.organisation_id=o.id AND m.user_id=? AND m.status='active' AND m.role='owner'
    WHERE o.id=? AND o.deleted_at IS NULL
      AND (?=0 OR EXISTS(SELECT 1 FROM dsh_brochure_styles WHERE agency_id=o.id AND revision=?))
    ON CONFLICT(agency_id) DO UPDATE SET revision=dsh_brochure_styles.revision+1,style_json=excluded.style_json
    WHERE dsh_brochure_styles.revision=?
    RETURNING revision
  `).bind(JSON.stringify(style), userId, agencyId, revision, revision, revision).first<{ revision: number }>();
  if (!saved) return c.json({ error: 'The brochure style or workspace access changed. Reopen the settings and try again.' }, 409);
  return accountResponse(json({ revision: saved.revision, style }), agencyId);
});
crmAccountRoutes.get('/properties/:propertyId/draft-pdf', async c => {
  const principal = c.get('principal');
  const current = actor(principal, true);
  if (c.req.query('workspace') !== current.agencyId) {
    return c.json({ error: 'Your workspace changed. Open the property again to preview its brochure.' }, 409);
  }
  const propertyId = identifier.safeParse(c.req.param('propertyId'));
  if (!propertyId.success) return c.json({ error: 'Invalid draft brochure request.' }, 400);
  const instructionId = c.req.query('instructionId');
  if (instructionId !== undefined && !identifier.safeParse(instructionId).success) {
    return c.json({ error: 'Invalid instruction for this draft.' }, 400);
  }

  const draft = await crmDraftBrochure(c.env, principal, propertyId.data, instructionId, c.req.raw.signal, false);
  return accountResponse(new Response(draft.bytes.buffer as ArrayBuffer, {
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `inline; filename="${draft.filename}"`,
      'cache-control': 'private, no-store',
    },
  }), current.agencyId);
});

crmAccountRoutes.post('/properties/:propertyId/brochures', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const current = actor(c.get('principal'), true);
  const propertyId = identifier.parse(c.req.param('propertyId'));
  let body: unknown;
  const bytes = await boundedBody(c.req.raw, 16 * 1024);
  try { body = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { return accountResponse(json({ error: 'Invalid property brochure request.' }, 400), current.agencyId); }
  const parsed = propertyBrochureEnvelope.safeParse(body);
  if (!parsed.success || (parsed.data.input.propertyId !== undefined && parsed.data.input.propertyId !== propertyId)) {
    return accountResponse(json({ error: 'The brochure request must match the open property.' }, 400), current.agencyId);
  }
  const request = new Request(c.req.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: c.req.raw.signal,
    body: JSON.stringify({ ...parsed.data, input: { ...parsed.data.input, propertyId } }),
  });
  return accountResponse(await crmFetch(c.env, crmRequest(request, current, true, '/crm/v1/operations/brochure.create')), current.agencyId);
});
crmAccountRoutes.post('/properties/:propertyId/marketing-review', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const current = actor(c.get('principal'), true);
  const propertyId = identifier.safeParse(c.req.param('propertyId'));
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, 16 * 1024))); }
  catch { return accountResponse(json({ error: 'Invalid property review request.' }, 400), current.agencyId); }
  const parsed = propertyReviewEnvelope.safeParse(body);
  if (!propertyId.success || !parsed.success || parsed.data.input.id !== propertyId.data) {
    return accountResponse(json({ error: 'The review request must match the open property.' }, 400), current.agencyId);
  }
  const request = new Request(c.req.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: c.req.raw.signal,
    body: JSON.stringify(parsed.data),
  });
  return accountResponse(await crmFetch(c.env, crmRequest(request, current, true, '/crm/v1/operations/property.catalogue.review')), current.agencyId);
});
crmAccountRoutes.post('/properties/:propertyId/bers/:berId/review', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const current = actor(c.get('principal'), true);
  const propertyId = identifier.safeParse(c.req.param('propertyId'));
  const berId = identifier.safeParse(c.req.param('berId'));
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, 16 * 1024))); }
  catch { return accountResponse(json({ error: 'Invalid BER review request.' }, 400), current.agencyId); }
  const parsed = propertyBerReviewEnvelope.safeParse(body);
  if (!propertyId.success || !berId.success || !parsed.success
    || parsed.data.input.propertyId !== propertyId.data || parsed.data.input.id !== berId.data) {
    return accountResponse(json({ error: 'The BER review must match the open property and current certificate.' }, 400), current.agencyId);
  }
  const request = new Request(c.req.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: c.req.raw.signal,
    body: JSON.stringify(parsed.data),
  });
  return accountResponse(await crmFetch(c.env, crmRequest(request, current, true, '/crm/v1/operations/property.catalogue.ber.review')), current.agencyId);
});
crmAccountRoutes.post('/properties/:propertyId/instructions/:instructionId/marketing-approval', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const current = actor(c.get('principal'), true);
  const propertyId = identifier.safeParse(c.req.param('propertyId'));
  const instructionId = identifier.safeParse(c.req.param('instructionId'));
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, 16 * 1024))); }
  catch { return accountResponse(json({ error: 'Invalid instruction approval request.' }, 400), current.agencyId); }
  const parsed = propertyInstructionApprovalEnvelope.safeParse(body);
  if (!propertyId.success || !instructionId.success || !parsed.success
    || parsed.data.input.propertyId !== propertyId.data || parsed.data.input.id !== instructionId.data) {
    return accountResponse(json({ error: 'The approval must match the open property and selected instruction.' }, 400), current.agencyId);
  }
  const request = new Request(c.req.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: c.req.raw.signal,
    body: JSON.stringify(parsed.data),
  });
  return accountResponse(await crmFetch(c.env, crmRequest(request, current, true, '/crm/v1/operations/property.catalogue.instruction.marketing.approve')), current.agencyId);
});
crmAccountRoutes.post('/catalogue-manifests/replace/usage', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const principal = c.get('principal');
  const current = actor(principal, true);
  await membership(c.env, principal, ['owner', 'admin']);
  if (await getCrmScope(c.env, principal) !== 'catalogue_demo') {
    return accountResponse(json({ error: 'Catalogue replacement inspection is available only in the catalogue demo workspace.' }, 403), current.agencyId);
  }
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, maximumCatalogueManifestBytes))); }
  catch { return accountResponse(json({ error: 'Select a valid catalogue manifest up to 8 MB.' }, 400), current.agencyId); }
  const envelope = z.object({ input: availableCatalogueManifest }).strict().safeParse(body);
  if (!envelope.success) {
    return accountResponse(json({ error: 'This is not a valid guarded replacement manifest.' }, 400), current.agencyId);
  }
  const request = new Request(c.req.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: c.req.raw.signal,
    body: JSON.stringify({ input: envelope.data.input }),
  });
  return accountResponse(await crmFetch(c.env, crmRequest(request, current, false,
    '/crm/v1/operations/demo.catalogue.replace.usage')), current.agencyId);
});

crmAccountRoutes.post('/catalogue-manifests/:action', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const principal = c.get('principal');
  const current = actor(principal, true);
  await membership(c.env, principal, ['owner', 'admin']);
  const action = c.req.param('action');
  const scope = await getCrmScope(c.env, principal);
  if (action !== 'sync' && action !== 'replace') return c.notFound();
  if (!scope || action === 'replace' && scope !== 'catalogue_demo') {
    return accountResponse(json({ error: action === 'replace'
      ? 'Catalogue replacement is available only in the catalogue demo workspace.'
      : 'Catalogue synchronisation is unavailable for this workspace.' }, 403), current.agencyId);
  }
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, maximumCatalogueManifestBytes))); }
  catch { return accountResponse(json({ error: 'Select a valid catalogue manifest up to 8 MB.' }, 400), current.agencyId); }
  const envelope = z.object({ input: action === 'sync' ? recentCatalogueManifest : availableCatalogueManifest }).strict().safeParse(body);
  if (!envelope.success) {
    return accountResponse(json({ error: action === 'sync'
      ? 'This is not a valid recent-transactions manifest.'
      : 'This is not a valid guarded replacement manifest.' }, 400), current.agencyId);
  }
  const operation = action === 'sync' ? 'demo.catalogue.sync' : 'demo.catalogue.replace';
  const request = new Request(c.req.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: c.req.raw.signal,
    body: JSON.stringify({ input: envelope.data.input,
      idempotencyKey: `dsh.catalogue.${action}.${envelope.data.input.snapshotSha256}` }),
  });
  return accountResponse(await crmFetch(c.env, crmRequest(request, current, true, `/crm/v1/operations/${operation}`)), current.agencyId);
});
crmAccountRoutes.get('/website-public-configuration', c => loadWebsiteConfiguration(c, {
  requireActiveCrmMembership: true,
}));
crmAccountRoutes.put('/website-public-configuration', c => saveWebsiteConfiguration(c, {
  requireAccountOrigin: true, requireActiveCrmMembership: true,
}));

/** Website-owned staff surface. Authentication middleware binds the live Reagent session to one exact site and area. */
export const staffWebsiteSettings = new Hono<AppBindings>();
staffWebsiteSettings.get('/settings', c => {
  if (new URL(c.req.url).pathname !== '/website/v1/staff/editor/settings') return c.notFound();
  const editor = c.get('websiteEditor');
  if (!editor || editor.area !== 'settings') throw new HTTPException(403, { message: 'This website editing session is out of scope.' });
  return loadWebsiteConfiguration(c, { requireActiveCrmMembership: false, expectedSiteId: editor.siteId });
});
staffWebsiteSettings.put('/settings', c => {
  if (new URL(c.req.url).pathname !== '/website/v1/staff/editor/settings') return c.notFound();
  const editor = c.get('websiteEditor');
  if (!editor || editor.area !== 'settings') throw new HTTPException(403, { message: 'This website editing session is out of scope.' });
  return saveWebsiteConfiguration(c, {
    requireAccountOrigin: false, requireActiveCrmMembership: false, expectedSiteId: editor.siteId,
  });
});
crmAccountRoutes.get('/website-routing', async c => {
  const principal = c.get('principal');
  const current = actor(principal, true);
  await membership(c.env, principal, ['owner', 'admin']);
  if (!await getCrmScope(c.env, principal)) {
    return accountResponse(json({ error: 'Website routing is unavailable for this workspace.' }, 403), current.agencyId);
  }
  const request = new Request(c.req.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: c.req.raw.signal,
    body: JSON.stringify({ input: {} }),
  });
  return accountResponse(await crmFetch(c.env, crmRequest(request, current, false,
    '/crm/v1/operations/website.site.routing.get')), current.agencyId);
});
crmAccountRoutes.put('/website-routing', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const principal = c.get('principal');
  const current = actor(principal, true);
  await membership(c.env, principal, ['owner', 'admin']);
  if (!await getCrmScope(c.env, principal)) {
    return accountResponse(json({ error: 'Website routing is unavailable for this workspace.' }, 403), current.agencyId);
  }
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, 8 * 1024))); }
  catch { return accountResponse(json({ error: 'Enter valid website routing settings.' }, 400), current.agencyId); }
  const parsed = websiteRoutingEnvelope.safeParse(body);
  if (!parsed.success) return accountResponse(json({ error: 'Confirm valid website routing settings.' }, 400), current.agencyId);
  const request = new Request(c.req.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: c.req.raw.signal,
    body: JSON.stringify({ input: parsed.data.input, idempotencyKey: parsed.data.idempotencyKey }),
  });
  return accountResponse(await crmFetch(c.env, crmRequest(request, current, true,
    '/crm/v1/operations/website.site.routing.set')), current.agencyId);
});

crmAccountRoutes.post('/viewings/:viewingId/publication', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const principal = c.get('principal');
  const current = actor(principal, true);
  await membership(c.env, principal, ['owner', 'admin']);
  if (await getCrmScope(c.env, principal) !== 'full') {
    return accountResponse(json({ error: 'Open-viewing publication is unavailable for this workspace.' }, 403), current.agencyId);
  }
  const viewingId = identifier.safeParse(c.req.param('viewingId'));
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, 16 * 1024))); }
  catch { return accountResponse(json({ error: 'Invalid open-viewing publication request.' }, 400), current.agencyId); }
  const envelope = viewingPublicationEnvelope.safeParse(body);
  if (!viewingId.success || !envelope.success || envelope.data.input.id !== viewingId.data) {
    return accountResponse(json({ error: 'The publication request must match the selected viewing.' }, 400), current.agencyId);
  }
  const request = new Request(c.req.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: c.req.raw.signal,
    body: JSON.stringify(envelope.data),
  });
  return accountResponse(await crmFetch(c.env, crmRequest(request, current, true,
    '/crm/v1/operations/viewing.publication.set')), current.agencyId);
});
crmAccountRoutes.get('/website-intake-availability', async c => {
  const principal = c.get('principal');
  const current = actor(principal, true);
  return accountResponse(json({ enabled: await websiteIntakeAvailable(c.env, principal) }), current.agencyId);
});
crmAccountRoutes.get('/website-intake-capability', async c => {
  const principal = c.get('principal');
  const current = actor(principal, true);
  await membership(c.env, principal, ['owner', 'admin']);
  const request = new Request(c.req.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: c.req.raw.signal,
    body: JSON.stringify({ input: {} }),
  });
  return accountResponse(await crmFetch(c.env, crmRequest(request, current, false,
    '/crm/v1/operations/website.intake.capability.get')), current.agencyId);
});
crmAccountRoutes.put('/website-intake-capability', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const principal = c.get('principal');
  const current = actor(principal, true);
  await membership(c.env, principal, ['owner', 'admin']);
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, 8 * 1024))); }
  catch { return accountResponse(json({ error: 'Enter a valid website submission approval.' }, 400), current.agencyId); }
  const parsed = websiteIntakeCapabilityEnvelope.safeParse(body);
  if (!parsed.success) {
    return accountResponse(json({ error: 'Confirm the change and provide an approval or revocation reference.' }, 400), current.agencyId);
  }
  if (parsed.data.input.enabled && !(await getCrmAccess(c.env, principal)).crmPeopleEnabled) {
    return accountResponse(json({ error: 'People access is required before online submissions can be enabled.' }, 403), current.agencyId);
  }
  const request = new Request(c.req.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: c.req.raw.signal,
    body: JSON.stringify({ input: parsed.data.input, idempotencyKey: parsed.data.idempotencyKey }),
  });
  return accountResponse(await crmFetch(c.env, crmRequest(request, current, true,
    '/crm/v1/operations/website.intake.capability.set')), current.agencyId);
});

// Resolve only assignees on submissions which the CRM has already authorised.
// The membership join prevents an ID from another agency becoming a directory lookup.
async function websiteIntakeResponse(upstream: Response, env: Env, agencyId: string, list: boolean): Promise<Response> {
  if (!upstream.ok) return accountResponse(upstream, agencyId);
  try {
    const decoded: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })
      .decode(await boundedBody(upstream, 8 * 1024 * 1024)));
    const item = z.looseObject({ assignedAgentId: identifier.nullable().optional() });
    const schema = list
      ? z.looseObject({ result: z.looseObject({ items: z.array(item).max(100) }) })
      : z.looseObject({ result: item });
    const parsed = schema.safeParse(decoded);
    if (!parsed.success) throw new Error('Invalid website submission response');
    const result = parsed.data.result;
    const items = list ? (result as { items: z.infer<typeof item>[] }).items : [result as z.infer<typeof item>];
    const ids = [...new Set(items.flatMap(value => value.assignedAgentId ? [value.assignedAgentId] : []))];
    const names = new Map<string, string>();
    if (ids.length) {
      try {
        const rows = await env.DB.withSession('first-primary').prepare(`SELECT u.id,u.name FROM memberships m
          JOIN users u ON u.id=m.user_id WHERE m.organisation_id=? AND u.id IN (SELECT value FROM json_each(?))`)
          .bind(agencyId, JSON.stringify(ids)).all<{ id: string; name: string }>();
        for (const row of rows.results) {
          if (typeof row.name === 'string' && row.name.trim() && row.name.length <= 500) names.set(row.id, row.name);
        }
      } catch {
        // The enquiry remains usable if a display name cannot be looked up.
      }
    }
    const project = (value: z.infer<typeof item>) => ({ ...value,
      assignedAgentName: value.assignedAgentId ? names.get(value.assignedAgentId) ?? null : null });
    const projected = list ? { ...result, items: items.map(project) } : project(items[0]!);
    const headers = new Headers(upstream.headers);
    headers.delete('content-length');
    headers.set('content-type', 'application/json');
    headers.set('cache-control', 'private, no-store');
    headers.set('x-office-organisation', agencyId);
    return new Response(JSON.stringify({ ...parsed.data, result: projected }), { status: upstream.status, headers });
  } catch {
    return accountResponse(json({ error: 'The CRM returned an invalid website submission response.' }, 502), agencyId);
  }
}

crmAccountRoutes.post('/website-intake-submissions/list', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const current = actor(c.get('principal'), true);
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, 8 * 1024))); }
  catch { return accountResponse(json({ error: 'Invalid website submission list request.' }, 400), current.agencyId); }
  const parsed = z.object({ input: websiteIntakeListInput }).strict().safeParse(body);
  if (!parsed.success) return accountResponse(json({ error: 'Invalid website submission list request.' }, 400), current.agencyId);
  const request = new Request(c.req.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: c.req.raw.signal,
    body: JSON.stringify(parsed.data),
  });
  return websiteIntakeResponse(await crmFetch(c.env, crmRequest(request, current, false,
    '/crm/v1/operations/website.intake.list')), c.env, current.agencyId, true);
});
crmAccountRoutes.post('/website-intake-submissions/:submissionId/status', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const current = actor(c.get('principal'), true);
  const submissionId = identifier.safeParse(c.req.param('submissionId'));
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, 8 * 1024))); }
  catch { return accountResponse(json({ error: 'Invalid website submission status request.' }, 400), current.agencyId); }
  const parsed = websiteIntakeTransitionEnvelope.safeParse(body);
  if (!submissionId.success || !parsed.success || parsed.data.input.id !== submissionId.data) {
    return accountResponse(json({ error: 'The status request must match the selected website submission.' }, 400), current.agencyId);
  }
  const request = new Request(c.req.url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: c.req.raw.signal,
    body: JSON.stringify(parsed.data),
  });
  return websiteIntakeResponse(await crmFetch(c.env, crmRequest(request, current, true,
    '/crm/v1/operations/website.intake.transition')), c.env, current.agencyId, false);
});
crmAccountRoutes.post('/website-intake-submissions/:submissionId/privacy-proposals', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const principal = c.get('principal');
  const current = actor(principal, true);
  await membership(c.env, principal, ['owner', 'admin']);
  const submissionId = identifier.safeParse(c.req.param('submissionId'));
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, 8 * 1024))); }
  catch { return accountResponse(json({ error: 'Invalid website privacy proposal.' }, 400), current.agencyId); }
  const parsed = websiteIntakePrivacyProposalEnvelope.safeParse(body);
  if (!submissionId.success || !parsed.success || parsed.data.input.id !== submissionId.data) {
    return accountResponse(json({ error: 'The privacy proposal must match the selected website submission.' }, 400), current.agencyId);
  }
  const request = new Request(c.req.url, { method: 'POST', headers: { 'content-type': 'application/json' },
    signal: c.req.raw.signal, body: JSON.stringify(parsed.data) });
  return accountResponse(await crmFetch(c.env, crmRequest(request, current, true,
    '/crm/v1/operations/website.intake.privacy.propose')), current.agencyId);
});
crmAccountRoutes.post('/website-intake-privacy/:proposalId/confirm', async c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  const principal = c.get('principal');
  const current = actor(principal, true);
  await membership(c.env, principal, ['owner', 'admin']);
  const proposalId = identifier.safeParse(c.req.param('proposalId'));
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(await boundedBody(c.req.raw, 8 * 1024))); }
  catch { return accountResponse(json({ error: 'Invalid website privacy confirmation.' }, 400), current.agencyId); }
  const parsed = websiteIntakePrivacyConfirmationEnvelope.safeParse(body);
  if (!proposalId.success || !parsed.success || parsed.data.input.proposalId !== proposalId.data) {
    return accountResponse(json({ error: 'The privacy confirmation must match the reviewed proposal.' }, 400), current.agencyId);
  }
  const request = new Request(c.req.url, { method: 'POST', headers: { 'content-type': 'application/json' },
    signal: c.req.raw.signal, body: JSON.stringify(parsed.data) });
  return accountResponse(await crmFetch(c.env, crmRequest(request, current, true,
    '/crm/v1/operations/website.intake.privacy.confirm')), current.agencyId);
});
crmAccountRoutes.get('/website-intake-privacy/:operationId/status', async c => {
  const principal = c.get('principal');
  const current = actor(principal, true);
  await membership(c.env, principal, ['owner', 'admin']);
  const operationId = identifier.safeParse(c.req.param('operationId'));
  if (!operationId.success) return accountResponse(json({ error: 'Invalid website privacy operation.' }, 400), current.agencyId);
  const request = new Request(c.req.url, { method: 'POST', headers: { 'content-type': 'application/json' },
    signal: c.req.raw.signal, body: JSON.stringify({ input: { operationId: operationId.data } }) });
  return accountResponse(await crmFetch(c.env, crmRequest(request, current, true,
    '/crm/v1/operations/website.intake.privacy.status')), current.agencyId);
});
crmAccountRoutes.get('/website-intake-privacy/:operationId/documents/:documentId', async c => {
  const principal = c.get('principal');
  const current = actor(principal, true);
  await membership(c.env, principal, ['owner', 'admin']);
  const operationId = identifier.safeParse(c.req.param('operationId'));
  const documentId = identifier.safeParse(c.req.param('documentId'));
  if (!operationId.success || !documentId.success) {
    return accountResponse(json({ error: 'Invalid website privacy document.' }, 400), current.agencyId);
  }
  const request = new Request(c.req.url, { method: 'POST', headers: { 'content-type': 'application/json' },
    signal: c.req.raw.signal, body: JSON.stringify({ input: { operationId: operationId.data, documentId: documentId.data } }) });
  return accountResponse(await crmFetch(c.env, crmRequest(request, current, true,
    '/crm/v1/operations/website.intake.privacy.content')), current.agencyId);
});

async function crmAccountOperation(c: Context<AppBindings>, name: string): Promise<Response> {
  const current = actor(c.get('principal'), true);
  if (!/^[A-Za-z][A-Za-z0-9._]{1,127}$/u.test(name)) return c.notFound();
  if (name.startsWith('property.marketing.') || name === 'property.catalogue.review'
    || name === 'property.catalogue.ber.review' || name === 'property.catalogue.instruction.marketing.approve'
    || name === 'ber.review' || name === 'instruction.marketing.approve') {
    return accountResponse(json({ error: 'Use the property workflow for this operation.' }, 403), current.agencyId);
  }
  if (name === 'website.site.configuration.get' || name === 'website.site.configuration.set') {
    return accountResponse(json({ error: 'Use the website details workflow for this operation.' }, 403), current.agencyId);
  }
  if (name.startsWith('website.intake.')) {
    return accountResponse(json({ error: 'Use the website submissions workflow for this operation.' }, 403), current.agencyId);
  }
  if (name === 'brochure.create') return accountResponse(json({ error: 'Open the property in Properties to create its brochure.' }, 403), current.agencyId);
  // The CRM checks current membership and release scope against its primary directory.
  const human = ['property.catalogue.edit', 'property.catalogue.assist', 'property.catalogue.photos.save', 'record.history', 'audit.search'].includes(name)
    || dshHumanConfirmationOperations.has(name);
  const timing = c.get('serverTiming') ?? new ServerTiming();
  const startedAt = performance.now();
  const upstream = await timing.measure('crm_binding', () => crmFetch(
    c.env, crmRequest(c.req.raw, current, human, `/crm/v1/operations/${name}`),
  ));
  if (trackedValuationOperations.has(name)) {
    console.info(JSON.stringify({
      event: 'valuation_crm_operation', operation: name, status: upstream.status,
      durationMs: Math.round(performance.now() - startedAt),
    }));
  }
  const response = accountResponse(upstream, current.agencyId);
  const crmTiming = safeCrmServerTiming(upstream.headers.get('server-timing'));
  response.headers.set('server-timing', [timing.header(), crmTiming].filter(Boolean).join(', '));
  return response;
}
crmAccountRoutes.post('/operations/:operation', c => {
  requireSameOrigin(c.req.raw, c.env.APP_ORIGIN);
  return crmAccountOperation(c, c.req.param('operation'));
});

const nativeCrmReadOperations = new Set([
  'property.catalogue.list', 'property.catalogue.get', 'property.work.get', 'property.work.list', 'instruction.get',
  'person.directory.list', 'party.directory.list', 'party.detail.get', 'party.search', 'person.search',
  'person.consentEvidence.list', 'party.activity.list', 'relationship.listFor', 'role.badges', 'record.history',
  'managed_tenancy.inspections.mine',
  'managed_tenancy.inspections.photo.list', 'managed_tenancy.inspections.photo.content',
]);
const nativeCrmWriteOperations = new Set([
  'managed_tenancy.inspections.submit', 'managed_tenancy.inspections.photo.upload',
]);

export const nativeCrm = new Hono<AppBindings>();
nativeCrm.get('/staff', async c => nativeOwnerResponse(await staffDirectory(c)));
nativeCrm.post('/operations/:operation', async c => {
  const operation = c.req.param('operation');
  if (!nativeCrmReadOperations.has(operation) && !nativeCrmWriteOperations.has(operation)) {
    return nativeError(404, 'This operation is unavailable in the native API');
  }
  return nativeOwnerResponse(await crmAccountOperation(c, operation));
});
function actor(principal: Principal, requireActiveMembership = false) {
  if (!principal.organisationId) throw new HTTPException(409, { message: 'Choose an organisation first' });
  if (requireActiveMembership && principal.activeCrmMembership !== 1) {
    throw new HTTPException(403, { message: 'Organisation access is not permitted' });
  }
  return { agencyId: principal.organisationId, userId: principal.userId };
}
function accountResponse(upstream: Response, agencyId: string): Response {
  // Allowlist only safe representation headers. In particular never forward
  // Set-Cookie or cache directives from CRM onto the Office origin.
  const headers = new Headers();
  const contentType = upstream.headers.get('content-type');
  const retryAfter = upstream.headers.get('retry-after');
  const contentDisposition = upstream.headers.get('content-disposition');
  if (contentType) headers.set('content-type', contentType);
  if (contentDisposition) headers.set('content-disposition', contentDisposition);
  if (retryAfter) headers.set('retry-after', retryAfter);
  headers.set('cache-control', 'no-store');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'no-referrer');
  headers.set('x-office-organisation', agencyId);
  return new Response(upstream.body, { status: upstream.status, headers });
}
async function crmFetch(env: Env, request: Request): Promise<Response> {
  try {
    if (!env.CRM) throw new Error('CRM binding unavailable');
    return await env.CRM.fetch(request);
  }
  catch { return json({ error: 'The CRM is not available in this Office environment.' }, 503); }
}
