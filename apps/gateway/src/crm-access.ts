import { z } from 'zod';
import { boundedJson } from './security.js';
import type { Env, Principal } from './types.js';
import {
  peopleReleaseApproval,
  releaseQualificationClause,
  type FullReleaseQualificationAvailability,
} from './crm-release-policy.js';

export interface CrmAccess {
  crmScope: 'full' | 'catalogue_demo' | null;
  crmPeopleEnabled: boolean;
}

const disabled: CrmAccess = { crmScope: null, crmPeopleEnabled: false };
const agencyDirectoryTable = 'crm_agencies';
const fullApprovalTable = 'crm_full_release_approvals';
const peopleApprovalTable = 'crm_people_release_approvals';
const maximumAgencyAccessResponseBytes = 16 * 1024;
const providerModelV2Columns = new Set([
  'full_release_policy_version',
  'full_release_qualification_ref',
  'full_release_provider_evidence_ref',
  'full_release_model_evidence_ref',
  'full_release_v2_approved_at',
  'full_release_v2_approved_by',
]);

const agencyAccessEnvelope = z.object({
  result: z.object({
    releaseScope: z.enum(['full', 'catalogue_demo']).nullable(),
    peopleEnabled: z.boolean(),
  }).strict(),
}).strict();

function isMissingTable(error: unknown, tableName: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const marker = `no such table: ${tableName}`;
  const markerAt = message.indexOf(marker);
  if (markerAt < 0) return false;
  const next = message[markerAt + marker.length];
  return next === undefined || /[\s:;,)\]]/u.test(next);
}

async function tableExists(db: Pick<D1Database, 'prepare'>, tableName: string): Promise<boolean> {
  return await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=? LIMIT 1")
    .bind(tableName).first('name') === tableName;
}

async function fullReleaseQualificationAvailability(
  db: Pick<D1Database, 'prepare'>,
  environment: string | undefined,
): Promise<FullReleaseQualificationAvailability> {
  if (environment === 'local' || environment === 'staging') {
    return { legacyApproval: false, providerModelV2: false };
  }
  const legacyApproval = await tableExists(db, fullApprovalTable);
  const agencyColumns = await db.prepare("SELECT name FROM pragma_table_info('crm_agencies')").all<{ name: string }>();
  const availableColumns = new Set(agencyColumns.results.map(column => column.name));
  return {
    legacyApproval,
    providerModelV2: [...providerModelV2Columns].every(column => availableColumns.has(column)),
  };
}

async function peopleReleaseApproved(db: Pick<D1Database, 'prepare'>, agencyId: string): Promise<boolean> {
  if (!await tableExists(db, peopleApprovalTable)) return false;
  try {
    return await db.prepare(`SELECT 1 AS approved FROM ${peopleApprovalTable} WHERE agency_id=? LIMIT 1`)
      .bind(agencyId).first('approved') === 1;
  } catch (error) {
    // A deployment can observe the optional compatibility table disappearing
    // between the catalogue read and approval read. Only that exact absence is
    // equivalent to no approval; every other database failure remains visible.
    if (isMissingTable(error, peopleApprovalTable)) return false;
    throw error;
  }
}

/**
 * Ask CRM for this actor's release access over the service binding.
 * Returns undefined when CRM explicitly reports the operation is unknown,
 * so the caller may use the legacy directory read.
 * Every other failure fails closed.
 */
async function crmAgencyAccess(env: Env, principal: Pick<Principal, 'userId' | 'organisationId'>): Promise<CrmAccess | undefined> {
  let response: Response;
  try {
    response = await env.CRM!.fetch(new Request('https://crm.internal/crm/v1/operations/agency.access.get', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-crm-agency-id': principal.organisationId!,
        'x-crm-user-id': principal.userId,
      },
      body: JSON.stringify({ input: { agencyId: principal.organisationId, userId: principal.userId } }),
      signal: AbortSignal.timeout(10_000),
    }));
  } catch { return disabled; }
  if (!response || typeof response.status !== 'number') return disabled;
  if (response.status === 404) {
    try {
      const body = await boundedJson(response, maximumAgencyAccessResponseBytes);
      const missingOperation = z.looseObject({ error: z.looseObject({
        code: z.literal('not_found'), message: z.literal('CRM operation not found.'),
      }) });
      if (missingOperation.safeParse(body).success) return undefined;
    } catch { /* An unrecognised response must not grant legacy access. */ }
    return disabled;
  }
  if (!response.ok) return disabled;
  let body: unknown;
  try { body = await boundedJson(response, maximumAgencyAccessResponseBytes); } catch { return disabled; }
  const parsed = agencyAccessEnvelope.safeParse(body);
  return parsed.success
    ? { crmScope: parsed.data.result.releaseScope, crmPeopleEnabled: parsed.data.result.peopleEnabled }
    : disabled;
}

/** Legacy shared-D1 directory read. Used only until CRM deploys agency.access.get. */
async function legacyCrmAccess(env: Env, principal: Pick<Principal, 'userId' | 'organisationId'>): Promise<CrmAccess> {
  if (!principal.organisationId) return disabled;
  const db = env.DB.withSession('first-primary');
  if (!await tableExists(db, agencyDirectoryTable)) return disabled;
  const qualificationAvailability = await fullReleaseQualificationAvailability(db, env.ENVIRONMENT);
  // The legacy full-release approval table is not part of a fresh DSH schema.
  // Its absence must never grant full access, but catalogue access remains an
  // independently authorised release scope.
  const qualification = releaseQualificationClause(env.ENVIRONMENT, qualificationAvailability);
  let agency: { release_scope: string } | null;
  try {
    agency = await db.prepare(`
      SELECT a.release_scope FROM crm_agencies a
      JOIN memberships m ON m.organisation_id=a.agency_id AND m.status='active'
      JOIN organisations o ON o.id=a.agency_id AND o.deleted_at IS NULL
      WHERE a.agency_id=? AND a.enabled=1 AND m.user_id=?
      ${qualification}
    `).bind(principal.organisationId, principal.userId).first<{ release_scope: string }>();
  } catch (error) {
    // A compatibility table can disappear between the catalogue check and the
    // gated read during a deployment. Only those exact absences fail closed.
    if (isMissingTable(error, agencyDirectoryTable)
      || (qualificationAvailability.legacyApproval && isMissingTable(error, fullApprovalTable))) return disabled;
    throw error;
  }
  if (agency?.release_scope === 'full') return { crmScope: 'full', crmPeopleEnabled: true };
  if (agency?.release_scope === 'catalogue_demo') {
    return {
      crmScope: 'catalogue_demo',
      crmPeopleEnabled: await peopleReleaseApproved(db, principal.organisationId),
    };
  }
  return disabled;
}

export async function getCrmAccess(env: Env, principal: Pick<Principal, 'userId' | 'organisationId'>): Promise<CrmAccess> {
  if (!env.CRM || !principal.organisationId) return disabled;
  const viaBinding = await crmAgencyAccess(env, principal);
  if (viaBinding !== undefined) return viaBinding;
  return legacyCrmAccess(env, principal);
}

export async function getCrmScope(env: Env, principal: Pick<Principal, 'userId' | 'organisationId'>) {
  return (await getCrmAccess(env, principal)).crmScope;
}

export { peopleReleaseApproval };
