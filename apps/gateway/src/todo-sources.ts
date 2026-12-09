import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { getCrmAccess } from './crm-access.js';
import { crmPropertyGet } from './crm-property-store.js';
import { boundedJson, gatewayIdentifierPattern } from './security.js';
import type { Env } from './types.js';

export const todoSourceSchema = z.object({
  type: z.enum(['property', 'person', 'email', 'calendar', 'file', 'message', 'marketing', 'enquiry', 'crm_task']),
  id: z.string().min(1).max(1024), parentId: z.string().min(1).max(512).optional(),
}).strict();
export type TodoSource = z.infer<typeof todoSourceSchema>;
type Actor = { readonly userId: string; readonly organisationId: string };
type WorkspaceResolver = (source: TodoSource) => Promise<boolean>;
const identifier = gatewayIdentifierPattern(128);
const unavailable = () => new HTTPException(403, { message: 'The linked item is unavailable or you no longer have access.' });

async function crmRead(env: Env, actor: Actor, operation: string, input: unknown): Promise<unknown> {
  if (!env.CRM) throw new HTTPException(503, { message: 'CRM is unavailable.' });
  let response: Response;
  try {
    response = await env.CRM.fetch(new Request(`https://crm.internal/crm/v1/operations/${operation}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-crm-agency-id': actor.organisationId, 'x-crm-user-id': actor.userId },
      body: JSON.stringify({ input }), signal: AbortSignal.timeout(10_000),
    }));
  } catch { throw new HTTPException(503, { message: 'CRM is unavailable.' }); }
  if (!response.ok) throw unavailable();
  const envelope = z.object({ result: z.unknown() }).safeParse(await boundedJson(response, 2 * 1024 * 1024).catch(() => null));
  if (!envelope.success) throw new HTTPException(502, { message: 'CRM returned an invalid response.' });
  return envelope.data.result;
}

/** Read a work record only after the caller has verified the exact link through its property owner. */
export async function readValidatedTodoWork(env: Env, actor: Actor, source: TodoSource) {
  if (!source.parentId || !identifier.test(source.id) || !['crm_task', 'enquiry'].includes(source.type)) {
    throw unavailable();
  }
  const kind = source.type === 'crm_task' ? 'task' : 'enquiry';
  const result = z.object({
    id: z.literal(source.id), kind: z.literal(kind), revision: z.number().int().positive(),
    updatedAt: z.string().min(1).max(64), archivedAt: z.unknown().optional(),
    data: z.record(z.string(), z.unknown()),
  }).safeParse(await crmRead(env, actor, 'record.get', { kind, id: source.id }));
  if (!result.success || result.data.archivedAt) throw unavailable();
  const { id, revision, updatedAt, data } = result.data;
  const fields = ['title', 'subject', 'name', 'status', 'dueDate', 'dueAt', 'description', 'notes', 'message'];
  const visible = Object.fromEntries(fields.flatMap(key => typeof data[key] === 'string' ? [[key, data[key]]] : []));
  return { id, kind, revision, updatedAt, propertyId: source.parentId, data: visible };
}

/** Revalidate source identity with its owning service. A saved reference grants no access. */
export async function validateTodoSources(env: Env, actor: Actor, sources: readonly TodoSource[], workspaceResolve: WorkspaceResolver): Promise<void> {
  const input = z.array(todoSourceSchema).max(20).parse(sources);
  let access: Awaited<ReturnType<typeof getCrmAccess>> | undefined;
  for (const source of input) {
    if (source.type === 'property' || source.type === 'person' || source.type === 'crm_task' || source.type === 'enquiry' || source.type === 'file' && source.parentId?.startsWith('crm:')) {
      if (!identifier.test(source.id)) throw unavailable();
      access ??= await getCrmAccess(env, actor);
      if (source.type === 'property') {
        if (!access.crmScope) throw unavailable();
        await crmPropertyGet(env, actor, source.id);
      } else if (source.type === 'person') {
        if (!access.crmPeopleEnabled) throw unavailable();
        const result = z.object({ record: z.object({ id: z.string() }).loose() }).safeParse(await crmRead(env, actor, 'party.detail.get', { id: source.id }));
        if (!result.success || result.data.record.id !== source.id) throw unavailable();
      } else {
        const propertyId = source.type === 'file' ? source.parentId?.slice('crm:'.length) : source.parentId;
        if (access.crmScope !== 'full' || !propertyId || !identifier.test(propertyId)) throw unavailable();
        const kind = source.type === 'crm_task' ? 'task' : source.type === 'file' ? 'document' : 'enquiry';
        const result = z.object({ propertyId: z.string(), authorised: z.array(z.object({ kind: z.string(), id: z.string() })) }).safeParse(
          await crmRead(env, actor, 'property.work.authorize', { propertyId, targets: [{ kind, id: source.id }] }),
        );
        if (!result.success || result.data.propertyId !== propertyId || result.data.authorised.length !== 1
          || result.data.authorised[0]?.kind !== kind || result.data.authorised[0]?.id !== source.id) throw unavailable();
      }
    } else if (source.type === 'marketing') {
      if (!identifier.test(source.id)) throw unavailable();
      const campaign = await env.DB.prepare(`SELECT c.property_id FROM estate_campaigns c
        JOIN estate_settings s ON s.organisation_id=c.organisation_id AND s.enabled=1
        JOIN memberships m ON m.organisation_id=c.organisation_id AND m.user_id=? AND m.status='active'
        WHERE c.organisation_id=? AND c.id=?`).bind(actor.userId, actor.organisationId, source.id).first<{ property_id: string }>();
      if (!campaign || source.parentId && source.parentId !== campaign.property_id) throw unavailable();
      await crmPropertyGet(env, actor, campaign.property_id);
    } else if (!await workspaceResolve(source)) {
      throw unavailable();
    }
  }
}
