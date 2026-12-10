import { z } from 'zod';
import { HTTPException } from 'hono/http-exception';
import { auditCompletedMutation, membership } from './db.js';
import { boundedBody, integerLimit, boundedJson, decodeJsonBytes } from './security.js';
import type { Env, Role } from './types.js';

/**
 * SignuDoc broker: the workspace container never holds the SignuDoc API key.
 * It posts a PDF and envelope metadata to this handler through its private
 * runtime, and this module validates, audits and forwards the request to the
 * configured install.
 */

export interface SignudocActor { readonly userId: string; readonly organisationId: string }

export interface SignudocSettings {
  readonly origin: string;
  readonly apiKey: string;
  readonly roles: readonly Role[];
  readonly maxFileBytes: number;
}

const defaultRoles: readonly Role[] = ['owner', 'admin'];
const defaultMaxFileBytes = 20 * 1024 * 1024;
const maximumResponseBytes = 512 * 1024;
const upstreamTimeoutMs = 60_000;

type SignudocConfigEnv = Pick<Env,
  'SIGNUDOC_BASE_URL' | 'SIGNUDOC_API_KEY' | 'SIGNUDOC_ALLOWED_ROLES' | 'SIGNUDOC_MAX_FILE_BYTES' | 'ENVIRONMENT'>;

function roles(value: string | undefined): readonly Role[] {
  if (value === undefined || value.trim() === '') return defaultRoles;
  const parsed = value.split(',').map(role => role.trim().toLowerCase())
    .filter((role): role is Role => role === 'owner' || role === 'admin' || role === 'member');
  return parsed.length === 0 ? defaultRoles : [...new Set(parsed)];
}

/** Configured install, or undefined when signing is deliberately unconfigured. */
export function signudocSettings(env: SignudocConfigEnv): SignudocSettings | undefined {
  const configured = env.SIGNUDOC_BASE_URL?.trim();
  const apiKey = env.SIGNUDOC_API_KEY?.trim();
  if (!configured || !apiKey) return undefined;
  let origin: URL;
  try { origin = new URL(configured); }
  catch { return undefined; }
  if (origin.protocol !== 'https:' && env.ENVIRONMENT !== 'local') return undefined;
  if (origin.username || origin.password || origin.search || origin.hash) return undefined;
  return {
    origin: `${origin.origin}${origin.pathname.replace(/\/+$/u, '')}`,
    apiKey,
    roles: roles(env.SIGNUDOC_ALLOWED_ROLES),
    maxFileBytes: integerLimit(env.SIGNUDOC_MAX_FILE_BYTES, defaultMaxFileBytes, defaultMaxFileBytes),
  };
}

/** Local error shape shared with the tool so chat messages stay stable. */
function failure(code: string, message: string, status: number, retryAfter?: string): Response {
  return Response.json({ error: { code, message } }, {
    status,
    headers: retryAfter === undefined ? { 'cache-control': 'no-store' } : { 'cache-control': 'no-store', 'retry-after': retryAfter },
  });
}

const unavailable = () => failure('signing_unavailable', 'SignuDoc is not configured on this install.', 503);

function upstreamFailure(status: number, payload: unknown): Response {
  const envelope = typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? payload as Record<string, unknown> : {};
  const error = typeof envelope.error === 'object' && envelope.error !== null && !Array.isArray(envelope.error)
    ? envelope.error as Record<string, unknown> : {};
  const code = typeof error.code === 'string' ? error.code : '';
  if (status === 401) return failure('signing_key_rejected', 'SignuDoc rejected the configured API key. Ask your DSH operator to check it.', 503);
  if (status === 403) return failure('signing_forbidden', 'SignuDoc refused this request for the configured key.', 502);
  if (status === 429) return failure('signing_busy', 'SignuDoc is busy. Try again shortly.', 429, '60');
  if (status === 413) return failure('file_too_large', 'The document is larger than SignuDoc accepts.', 413);
  if (status === 409 || code === 'wrong_state') return failure('envelope_state', 'That envelope cannot be changed in its current state.', 409);
  if (status === 404) return failure('envelope_unavailable', 'The envelope was not found in SignuDoc.', 404);
  if (status === 400 || status === 422) {
    const message = typeof error.message === 'string' && error.message.trim() !== ''
      ? error.message.slice(0, 400) : 'SignuDoc could not accept this request.';
    return failure('invalid_request', message, status === 422 ? 422 : 400);
  }
  return failure('signing_failed', 'SignuDoc could not complete this request. Try again later.', 502);
}

async function upstream(settings: SignudocSettings, path: string, init: RequestInit): Promise<unknown> {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${settings.apiKey}`);
  let response: Response;
  try {
    response = await fetch(`${settings.origin}${path}`, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(upstreamTimeoutMs) });
  } catch {
    throw Object.assign(new Error('SignuDoc could not be reached'), { signudocResponse: failure('signing_unreachable', 'SignuDoc could not be reached. Try again shortly.', 502) });
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw Object.assign(new Error('SignuDoc redirected the request'), { signudocResponse: failure('signing_failed', 'SignuDoc returned an unexpected redirect.', 502) });
  }
  let payload: unknown;
  try { payload = await boundedJson(response, maximumResponseBytes); }
  catch { payload = undefined; }
  if (!response.ok) throw Object.assign(new Error('SignuDoc rejected the request'), { signudocResponse: upstreamFailure(response.status, payload) });
  return payload;
}

const signerSchema = z.object({
  ref: z.string().min(1).max(64).regex(/^[A-Za-z0-9._:-]+$/u),
  name: z.string().trim().min(1).max(160),
  email: z.email().max(254),
  order: z.number().int().min(1).max(100).optional(),
  accessCode: z.string().min(4).max(64).optional(),
}).strict();

const copyRecipientSchema = z.object({ name: z.string().trim().min(1).max(160), email: z.email().max(254) }).strict();

const sendSchema = z.object({
  expiresInDays: z.number().int().min(1).max(365).optional(),
  reminderIntervalDays: z.number().int().min(1).max(30).optional(),
}).strict();

const envelopeSchema = z.object({
  title: z.string().trim().min(1).max(200),
  filename: z.string().trim().min(1).max(200).refine(value => !/[/\\]/u.test(value) && ![...value].some(character => character.charCodeAt(0) <= 31), 'The filename must be a plain file name.').default('document.pdf'),
  signers: z.array(signerSchema).min(1).max(10),
  copyRecipients: z.array(copyRecipientSchema).max(10).default([]),
  send: sendSchema.optional(),
  confirmed: z.literal(true),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
}).strict().superRefine((value, context) => {
  const emails = new Set<string>();
  for (const [index, signer] of value.signers.entries()) {
    const email = signer.email.toLowerCase();
    if (emails.has(email)) context.addIssue({ code: 'custom', path: ['signers', index, 'email'], message: 'Each signer needs a different email address.' });
    emails.add(email);
  }
  const copies = new Set<string>();
  for (const [index, recipient] of value.copyRecipients.entries()) {
    const email = recipient.email.toLowerCase();
    if (emails.has(email)) context.addIssue({ code: 'custom', path: ['copyRecipients', index, 'email'], message: 'A copy recipient cannot also be a signer.' });
    if (copies.has(email)) context.addIssue({ code: 'custom', path: ['copyRecipients', index, 'email'], message: 'Each copy recipient must be different.' });
    copies.add(email);
  }
});

const envelopeId = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/u);
const voidBody = z.object({ reason: z.string().trim().min(1).max(400) }).strict();
const listQuery = z.object({
  status: z.enum(['draft', 'sent', 'completed', 'declined', 'voided']).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  cursor: z.string().max(200).optional(),
}).strict();

function isPdf(bytes: Uint8Array): boolean {
  if (bytes.length < 5) return false;
  return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}

function isEncrypted(bytes: Uint8Array): boolean {
  const decoder = new TextDecoder('latin1');
  const head = decoder.decode(bytes.subarray(0, Math.min(bytes.length, 8192)));
  // The /Encrypt entry normally sits in the trailer near the end of file.
  const tail = decoder.decode(bytes.subarray(Math.max(0, bytes.length - 16384)));
  return /\/Encrypt\s/u.test(head) || /\/Encrypt\s/u.test(tail);
}

/** Organisation stamped server-side at creation; undefined for legacy envelopes. */
function envelopeOrganisation(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const metadata = (value as Record<string, unknown>).metadata;
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return undefined;
  const organisation = (metadata as Record<string, unknown>).dshOrganisationId;
  return typeof organisation === 'string' && organisation !== '' ? organisation : undefined;
}

function envelopeIdOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const id = (value as Record<string, unknown>).id;
  const parsed = envelopeId.safeParse(id);
  return parsed.success ? parsed.data : undefined;
}

function verifiedEnvelopeView(value: unknown, expectedId?: string): Record<string, unknown> {
  const id = envelopeIdOf(value);
  if (!id || expectedId !== undefined && id !== expectedId) {
    throw Object.assign(new Error('SignuDoc returned a mismatched envelope'), {
      signudocResponse: failure('signing_failed', 'SignuDoc returned an invalid envelope response.', 502),
    });
  }
  return envelopeView(value);
}

/**
 * The upstream install is shared across organisations behind one API key, so
 * provenance must be positive: a server-side creation stamp, or the creation
 * audit record written by this gateway when the envelope was created.
 */
async function auditProvenance(env: Env, ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  const proven = new Map<string, string>();
  for (let offset = 0; offset < unique.length; offset += 100) {
    const chunk = unique.slice(offset, offset + 100);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await env.DB.prepare(
      `SELECT target_id, organisation_id FROM audit_events
       WHERE action IN ('signudoc.envelope.created', 'signudoc.envelope.sent')
         AND target_id IN (${placeholders}) ORDER BY created_at ASC, id ASC`,
    ).bind(...chunk).all<{ target_id: string | null; organisation_id: string | null }>();
    for (const row of rows.results) {
      if (row.target_id && row.organisation_id && !proven.has(row.target_id)) proven.set(row.target_id, row.organisation_id);
    }
  }
  return proven;
}

function envelopeMatchesOrganisation(value: unknown, organisationId: string, provenOrg: string | undefined): boolean {
  const stamped = envelopeOrganisation(value);
  if (stamped !== undefined) {
    return stamped === organisationId && (provenOrg === undefined || provenOrg === organisationId);
  }
  return provenOrg === organisationId;
}

async function envelopeBelongsToActor(env: Env, value: unknown, actor: SignudocActor): Promise<boolean> {
  const id = envelopeIdOf(value);
  if (!id) return false;
  const proven = (await auditProvenance(env, [id])).get(id);
  return envelopeMatchesOrganisation(value, actor.organisationId, proven);
}

/** Trim an upstream envelope to the facts the tool reports. */
function envelopeView(value: unknown): Record<string, unknown> {
  const envelope = typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const signers = Array.isArray(envelope.signers) ? envelope.signers : [];
  return {
    object: 'envelope',
    id: typeof envelope.id === 'string' ? envelope.id : '',
    title: typeof envelope.title === 'string' ? envelope.title : '',
    status: typeof envelope.status === 'string' ? envelope.status : 'unknown',
    expiresAt: typeof envelope.expiresAt === 'string' ? envelope.expiresAt : null,
    completedAt: typeof envelope.completedAt === 'string' ? envelope.completedAt : null,
    declinedAt: typeof envelope.declinedAt === 'string' ? envelope.declinedAt : null,
    pageCount: typeof envelope.pageCount === 'number' ? envelope.pageCount : null,
    files: typeof envelope.files === 'object' && envelope.files !== null && !Array.isArray(envelope.files) ? envelope.files : { signed: null, certificate: null },
    signers: signers.flatMap(row => {
      const signer = typeof row === 'object' && row !== null && !Array.isArray(row) ? row as Record<string, unknown> : {};
      if (typeof signer.id !== 'string') return [];
      return [{
        id: signer.id,
        ref: typeof signer.ref === 'string' ? signer.ref : null,
        name: typeof signer.name === 'string' ? signer.name : null,
        status: typeof signer.status === 'string' ? signer.status : 'unknown',
        order: typeof signer.order === 'number' ? signer.order : null,
        signedAt: typeof signer.signedAt === 'string' ? signer.signedAt : null,
        declinedAt: typeof signer.declinedAt === 'string' ? signer.declinedAt : null,
        declineReason: typeof signer.declineReason === 'string' ? signer.declineReason : null,
      }];
    }),
  };
}

async function permitted(env: Env, actor: SignudocActor, settings: SignudocSettings): Promise<boolean> {
  try {
    await membership(env, actor, [...settings.roles]);
    return true;
  } catch { return false; }
}

function header(request: Request, name: string): string | undefined {
  const value = request.headers.get(name)?.trim();
  return value === undefined || value === '' ? undefined : value;
}

/** Entry point used by the workspace runtime; the caller has already proven workspace ownership. */
export async function handleSignudocRequest(env: Env, actor: SignudocActor, request: Request): Promise<Response> {
  const settings = signudocSettings(env);
  const path = new URL(request.url).pathname.replace(/^\/signudoc/u, '') || '/';
  if (path === '/status' && request.method === 'GET') {
    return Response.json({
      configured: settings !== undefined,
      permitted: settings ? await permitted(env, actor, settings) : false,
      maxFileBytes: settings?.maxFileBytes ?? defaultMaxFileBytes,
      ...(settings ? { origin: new URL(settings.origin).origin } : {}),
    }, { headers: { 'cache-control': 'no-store' } });
  }
  if (!settings) return unavailable();
  if (!await permitted(env, actor, settings)) {
    return failure('not_permitted', 'Only an owner or administrator can send documents for signing.', 403);
  }
  try {
    if (path === '/envelopes' && request.method === 'POST') return await createEnvelope(env, actor, settings, request);
    if (path === '/envelopes' && request.method === 'GET') return await listEnvelopes(env, actor, settings, request);
    const match = /^\/envelopes\/([^/]+)(?:\/(void|remind))?$/u.exec(path);
    if (match) {
      const id = envelopeId.parse(decodeURIComponent(match[1]!));
      if (match[2] === undefined && request.method === 'GET') {
        const raw = await upstream(settings, `/api/v1/envelopes/${id}`, { method: 'GET' });
        if (envelopeIdOf(raw) !== id || !await envelopeBelongsToActor(env, raw, actor)) {
          return failure('envelope_unavailable', 'The envelope was not found in SignuDoc.', 404);
        }
        return Response.json(verifiedEnvelopeView(raw, id), { headers: { 'cache-control': 'no-store' } });
      }
      if (match[2] === 'void' && request.method === 'POST') {
        const body = voidBody.parse(await readJson(request));
        const current = await upstream(settings, `/api/v1/envelopes/${id}`, { method: 'GET' });
        if (envelopeIdOf(current) !== id || !await envelopeBelongsToActor(env, current, actor)) {
          return failure('envelope_unavailable', 'The envelope was not found in SignuDoc.', 404);
        }
        const envelope = verifiedEnvelopeView(await upstream(settings, `/api/v1/envelopes/${id}/void`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        }), id);
        await auditCompletedMutation(env, 'signudoc.envelope.voided', actor, id);
        return Response.json(envelope, { headers: { 'cache-control': 'no-store' } });
      }
      if (match[2] === 'remind' && request.method === 'POST') {
        const current = await upstream(settings, `/api/v1/envelopes/${id}`, { method: 'GET' });
        if (envelopeIdOf(current) !== id || !await envelopeBelongsToActor(env, current, actor)) {
          return failure('envelope_unavailable', 'The envelope was not found in SignuDoc.', 404);
        }
        await upstream(settings, `/api/v1/envelopes/${id}/remind`, { method: 'POST' });
        await auditCompletedMutation(env, 'signudoc.envelope.reminded', actor, id);
        return Response.json({ ok: true, envelopeId: id }, { headers: { 'cache-control': 'no-store' } });
      }
      return failure('invalid_request', 'That signing operation is not supported.', 400);
    }
    return failure('invalid_request', 'That signing operation is not supported.', 400);
  } catch (error) {
    const mapped = (error as { signudocResponse?: Response }).signudocResponse;
    if (mapped) return mapped;
    if (error instanceof HTTPException && error.status === 413) {
      return failure('request_too_large', 'The signing request is too large.', 413);
    }
    if (error instanceof z.ZodError) return failure('invalid_request', 'The signing request was not valid.', 400);
    if (error instanceof SyntaxError) return failure('invalid_request', 'The signing request was not readable.', 400);
    throw error;
  }
}

async function readJson(request: Request): Promise<unknown> {
  const bytes = await boundedBody(request, 64 * 1024);
  return bytes.length === 0 ? {} : decodeJsonBytes(bytes);
}

async function createEnvelope(env: Env, actor: SignudocActor, settings: SignudocSettings, request: Request): Promise<Response> {
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('multipart/form-data')) {
    return failure('invalid_request', 'Send the document as form data with a PDF and its details.', 415);
  }
  let form: FormData;
  try {
    // Bound the whole multipart body before parsing, not just the file part.
    const total = await boundedBody(request, settings.maxFileBytes + 256 * 1024);
    form = await new Request(request.url, { method: 'POST', headers: { 'content-type': request.headers.get('content-type') ?? '' }, body: total }).formData();
  }
  catch (error) {
    if (error instanceof HTTPException && error.status === 413) {
      return failure('file_too_large', 'The document and signing details exceed the signing limit.', 413);
    }
    return failure('invalid_request', 'The signing request was not readable.', 400);
  }
  const file = form.get('file');
  const details = form.get('data');
  if (typeof file !== 'object' || file === null || typeof details !== 'string') {
    return failure('invalid_request', 'The signing request needs a PDF and its details.', 400);
  }
  if (file.size > settings.maxFileBytes) {
    return failure('file_too_large', `The document is larger than the ${Math.floor(settings.maxFileBytes / (1024 * 1024))} MB signing limit.`, 413);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!isPdf(bytes)) return failure('not_a_pdf', 'That file is not a PDF.', 415);
  if (isEncrypted(bytes)) return failure('not_a_pdf', 'That PDF is password protected. Save an unprotected copy and try again.', 415);
  let parsed: z.infer<typeof envelopeSchema>;
  try { parsed = envelopeSchema.parse(JSON.parse(details)); }
  catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) return failure('invalid_request', 'The signing details were not valid.', 400);
    throw error;
  }
  const payload = {
    title: parsed.title,
    signers: parsed.signers.map(signer => ({
      ...signer, email: signer.email.toLowerCase(),
      ...(signer.order === undefined ? {} : { order: signer.order }),
    })),
    copyRecipients: parsed.copyRecipients.map(recipient => ({ ...recipient, email: recipient.email.toLowerCase() })),
    metadata: { ...(parsed.metadata ?? {}), dshOrganisationId: actor.organisationId },
    ...(parsed.send === undefined ? {} : { send: { ...parsed.send, permittedUseConfirmed: true } }),
  };
  const body = new FormData();
  body.append('file', new Blob([bytes], { type: 'application/pdf' }), parsed.filename);
  body.append('data', JSON.stringify(payload));
  const idempotencyKey = header(request, 'idempotency-key');
  const envelope = verifiedEnvelopeView(await upstream(settings, '/api/v1/envelopes', {
    method: 'POST',
    ...(idempotencyKey === undefined ? {} : { headers: { 'idempotency-key': idempotencyKey.slice(0, 200) } }),
    body,
  }));
  const id = typeof envelope.id === 'string' ? envelope.id : '';
  if (id !== '') {
    await auditCompletedMutation(env, parsed.send === undefined ? 'signudoc.envelope.created' : 'signudoc.envelope.sent', actor, id);
  }
  return Response.json(envelope, { headers: { 'cache-control': 'no-store' } });
}

async function listEnvelopes(env: Env, actor: SignudocActor, settings: SignudocSettings, request: Request): Promise<Response> {
  const query = listQuery.parse(Object.fromEntries(new URL(request.url).searchParams));
  const search = new URLSearchParams();
  if (query.status !== undefined) search.set('status', query.status);
  if (query.limit !== undefined) search.set('limit', String(query.limit));
  if (query.cursor !== undefined) search.set('cursor', query.cursor);
  const suffix = search.size === 0 ? '' : `?${search.toString()}`;
  const value = await upstream(settings, `/api/v1/envelopes${suffix}`, { method: 'GET' });
  const list = Array.isArray((value as { data?: unknown }).data) ? (value as { data: unknown[] }).data : [];
  const next = (value as { nextCursor?: unknown }).nextCursor;
  const listedIds = list.map(envelopeIdOf).filter((id): id is string => id !== undefined);
  const proven = await auditProvenance(env, listedIds);
  return Response.json({
    envelopes: list
      .filter(envelope => envelopeMatchesOrganisation(envelope, actor.organisationId, proven.get(envelopeIdOf(envelope) ?? '')))
      .map(envelopeView),
    nextCursor: typeof next === 'string' ? next : null,
  }, { headers: { 'cache-control': 'no-store' } });
}
