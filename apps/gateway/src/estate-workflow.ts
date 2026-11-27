import { crmPropertyPageMaximum, crmPropertyWorkflowList, type CrmPropertyWorkflowRow } from './crm-property-store.js';
import { socialVideoFamilySql } from './social-video.js';
import type { Env } from './types.js';
import type { ServerTiming } from './server-timing.js';

type LocalCampaign = {
  id: string; property_id: string; brand_version_id: string; property_revision: number;
  status: string; issues_json: string;
};
type LocalJob = { id: string; type: string; target_id: string; status: string; snapshot_json: string; };

export interface EstateWorkflowRow {
  status: string;
  facts_status: string;
  revision: number;
  fact_suggestions_job_id: string | null;
  workflow_campaign_id: string | null;
  workflow_campaign_status: string | null;
  workflow_campaign_property_revision: number | null;
  workflow_campaign_brand_version_id: string | null;
  workflow_active_brand_id: string | null;
  workflow_marketing_job_id: string | null;
  workflow_marketing_job_status: string | null;
  workflow_extraction_job_id: string | null;
  workflow_extraction_job_status: string | null;
  workflow_issues: string | null;
  workflow_has_assets: boolean;
}

const actions = {
  archived: ['details', 'details', 'View archived property', null],
  marketing_failed: ['marketing', 'campaign', 'Retry marketing pack', 0],
  extraction_failed: ['details', 'assets', 'Retry checking documents', 0],
  rendering: ['marketing', 'campaign', 'View preview progress', null],
  extracting: ['details', 'assets', 'View document progress', null],
  conflicts: ['details', 'details', 'Resolve conflicting details', 1],
  outdated: ['marketing', 'campaign', 'Review outdated marketing', 1],
  details: ['details', 'details', 'Check property details', 3],
  materials: ['materials', 'assets', 'Add material', 3],
  brand: ['marketing', 'campaign', 'Set up agency brand', 1],
  review: ['marketing', 'campaign', 'Review marketing pack', 2],
  approved: ['download', 'campaign', 'Download approved pack', null],
  marketing_blocked: ['marketing', 'campaign', 'Resolve marketing issues', 1],
  regenerate: ['marketing', 'campaign', 'Create a new preview', 1],
  generate: ['marketing', 'campaign', 'Create marketing pack', 3],
} as const;

export type EstateWorkflowState = keyof typeof actions;

function parse<T>(value: string, fallback: T): T {
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function workflowState(row: EstateWorkflowRow): EstateWorkflowState {
  if (row.status === 'archived') return 'archived';
  if (row.facts_status !== 'confirmed' && row.workflow_extraction_job_status === 'failed') return 'extraction_failed';
  if (row.facts_status !== 'confirmed' && ['queued', 'running', 'retry'].includes(row.workflow_extraction_job_status ?? '')) return 'extracting';
  if (row.facts_status === 'conflicted') return 'conflicts';
  if (row.workflow_campaign_id && (
    row.revision !== row.workflow_campaign_property_revision
    || row.workflow_active_brand_id !== row.workflow_campaign_brand_version_id
    || row.facts_status !== 'confirmed'
  )) return 'outdated';
  if (row.workflow_campaign_status === 'failed' && row.workflow_marketing_job_status === 'failed') return 'marketing_failed';
  if (row.workflow_campaign_status === 'generating') return 'rendering';
  if (row.facts_status !== 'confirmed' && (row.revision > 1 || row.fact_suggestions_job_id || row.workflow_has_assets)) return 'details';
  if (row.facts_status !== 'confirmed') return 'materials';
  if (!row.workflow_active_brand_id) return 'brand';
  if (row.workflow_campaign_status === 'ready') return 'review';
  if (row.workflow_campaign_status === 'approved') return 'approved';
  if (row.workflow_campaign_status === 'draft') return 'marketing_blocked';
  if (row.workflow_campaign_status === 'failed') return 'regenerate';
  return 'generate';
}

export function estateWorkflow(row: EstateWorkflowRow) {
  const state = workflowState(row);
  const [step, stage, action, priority] = actions[state];
  const blockers: string[] = [];
  if (state === 'brand') blockers.push('An agency administrator must activate the agency brand.');
  if (state === 'conflicts') blockers.push('Resolve the conflicting source details before confirming the property.');
  if (state === 'outdated') blockers.push('Review the current property details and agency brand before updating the preview.');
  if (state === 'marketing_blocked' && row.workflow_issues) {
    const issues = parse<Array<{ blocking?: boolean; message?: string }>>(row.workflow_issues, []);
    for (const issue of issues) if (issue.blocking && issue.message) blockers.push(issue.message);
  }
  const jobId = state === 'extracting' || state === 'extraction_failed'
    ? row.workflow_extraction_job_id
    : state === 'rendering' || state === 'marketing_failed'
      ? row.workflow_marketing_job_id
      : null;
  return { step, stage, action, priority, blockers, state,
    ...(jobId ? { jobId } : {}),
    ...(row.workflow_campaign_id ? { campaignId: row.workflow_campaign_id } : {}) };
}

export const estateWorkflowFilters = new Set(['attention', 'preparation', 'review', 'approved']);

export function estateWorkflowMatches(filter: string | undefined, row: EstateWorkflowRow): boolean {
  if (!filter) return true;
  const state = workflowState(row);
  if (filter === 'attention') return actions[state][3] !== null;
  if (filter === 'preparation') return !['review', 'approved', 'archived'].includes(state);
  return state === filter;
}

export async function estateWorkflowRows(env: Env, organisationId: string, properties: readonly CrmPropertyWorkflowRow[]) {
  const result = new Map<string, EstateWorkflowRow>();
  if (!properties.length) return result;
  const ids = JSON.stringify(properties.map(property => property.id));
  const campaigns = await env.DB.prepare(`SELECT campaign.* FROM estate_campaigns campaign
    WHERE campaign.organisation_id=? AND campaign.property_id IN (SELECT value FROM json_each(?))
      AND ${socialVideoFamilySql('campaign', 'marketing_pack')}
      AND NOT EXISTS(SELECT 1 FROM estate_campaigns newer
        WHERE newer.organisation_id=campaign.organisation_id AND newer.property_id=campaign.property_id
          AND ${socialVideoFamilySql('newer', 'marketing_pack')}
          AND newer.version>campaign.version)`)
    .bind(organisationId, ids).all<LocalCampaign>();
  const latest = new Map(campaigns.results.map(campaign => [campaign.property_id, campaign]));
  const campaignIds = [...latest.values()].map(campaign => campaign.id);
  const extractionTargets = JSON.stringify(properties.map(property => ({ id: property.id, revision: property.revision })));
  const jobsQuery = env.DB.prepare(`
    SELECT job.id,job.type,job.target_id,job.status,job.snapshot_json FROM json_each(?) target
    JOIN estate_jobs job ON job.target_id=json_extract(target.value,'$.id')
    WHERE job.organisation_id=? AND job.type='property_extraction'
      AND CAST(json_extract(job.snapshot_json,'$.property.revision') AS INTEGER)=CAST(json_extract(target.value,'$.revision') AS INTEGER)
      AND job.rowid=(SELECT newer.rowid FROM estate_jobs newer
        WHERE newer.organisation_id=job.organisation_id AND newer.type=job.type AND newer.target_id=job.target_id
          AND CAST(json_extract(newer.snapshot_json,'$.property.revision') AS INTEGER)=CAST(json_extract(target.value,'$.revision') AS INTEGER)
        ORDER BY newer.created_at DESC,newer.rowid DESC LIMIT 1)
    UNION ALL
    SELECT job.id,job.type,job.target_id,job.status,job.snapshot_json FROM estate_jobs job
    WHERE job.organisation_id=? AND job.type='campaign_render' AND job.target_id IN (SELECT value FROM json_each(?))
      AND job.rowid=(SELECT newer.rowid FROM estate_jobs newer
        WHERE newer.organisation_id=job.organisation_id AND newer.type=job.type AND newer.target_id=job.target_id
        ORDER BY newer.created_at DESC,newer.rowid DESC LIMIT 1)
  `).bind(extractionTargets, organisationId, organisationId, JSON.stringify(campaignIds));
  const activeBrandQuery = env.DB.prepare("SELECT id FROM estate_brand_versions WHERE organisation_id=? AND status='active'")
    .bind(organisationId);
  const assetsQuery = env.DB.prepare(`SELECT property_id FROM estate_assets
    WHERE organisation_id=? AND property_id IN (SELECT value FROM json_each(?))
      AND deleted_at IS NULL AND delete_requested_at IS NULL GROUP BY property_id`)
    .bind(organisationId, ids);
  const [jobs, activeBrand, assets] = await Promise.all([
    jobsQuery.all<LocalJob>(),
    activeBrandQuery.first<{ id: string }>(),
    assetsQuery.all<{ property_id: string }>(),
  ]);
  const withAssets = new Set(assets.results.map(asset => asset.property_id));
  const marketingByCampaign = new Map(jobs.results.filter(job => job.type === 'campaign_render').map(job => [job.target_id, job]));
  const extractionByProperty = new Map(jobs.results.filter(job => job.type === 'property_extraction').map(job => [job.target_id, job]));
  for (const property of properties) {
    const campaign = latest.get(property.id);
    const marketing = campaign ? marketingByCampaign.get(campaign.id) : undefined;
    const extraction = extractionByProperty.get(property.id);
    result.set(property.id, {
      status: property.status, facts_status: property.facts_status, revision: property.revision,
      fact_suggestions_job_id: property.fact_suggestions_job_id,
      workflow_campaign_id: campaign?.id ?? null,
      workflow_campaign_status: campaign?.status ?? null,
      workflow_campaign_property_revision: campaign?.property_revision ?? null,
      workflow_campaign_brand_version_id: campaign?.brand_version_id ?? null,
      workflow_active_brand_id: activeBrand?.id ?? null,
      workflow_marketing_job_id: marketing?.id ?? null,
      workflow_marketing_job_status: marketing?.status ?? null,
      workflow_extraction_job_id: extraction?.id ?? null,
      workflow_extraction_job_status: extraction?.status ?? null,
      workflow_issues: campaign?.issues_json ?? null,
      workflow_has_assets: withAssets.has(property.id),
    });
  }
  return result;
}

export const estateTodayAttentionCatalogueLimit = crmPropertyPageMaximum;

export async function estateTodayAttention(env: Env, organisationId: string, userId: string, timing?: ServerTiming) {
  // The exact priority is a join between CRM-owned property facts and Marketing-owned
  // workflow state. Until that join has an owning server-side projection, one bounded
  // catalogue page is an explicitly partial preview rather than a falsely global rank.
  const measure = <T>(name: string, operation: () => Promise<T>) => timing?.measure(name, operation) ?? operation();
  const page = await measure('today_crm', () => crmPropertyWorkflowList(
    env, { organisationId, userId }, { limit: estateTodayAttentionCatalogueLimit },
  ));
  const properties = page.properties;
  const rows = await measure('today_workflow', () => estateWorkflowRows(env, organisationId, properties));
  const items = properties.flatMap(property => {
    const workflow = estateWorkflow(rows.get(property.id)!);
    return workflow.priority === null ? [] : [{
      propertyId: property.id, address: property.address, updatedAt: property.updated_at,
      action: workflow.action, stage: workflow.stage, priority: workflow.priority,
    }];
  }).sort((left, right) => left.priority - right.priority || right.updatedAt - left.updatedAt || left.propertyId.localeCompare(right.propertyId))
    .slice(0, 6).map(({ updatedAt: _updatedAt, priority: _priority, ...item }) => item);
  return { items, incomplete: page.next !== null, scanned: properties.length };
}
