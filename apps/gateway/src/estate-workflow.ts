import type { Env } from './types.js';

/** The same current-state projection drives Today, property filters and property details. */
export const estateWorkflowJoins = `
  LEFT JOIN estate_brand_versions active_brand ON active_brand.organisation_id=property.organisation_id AND active_brand.status='active'
  LEFT JOIN estate_campaigns latest ON latest.id=(
    SELECT campaign.id FROM estate_campaigns campaign
    WHERE campaign.property_id=property.id AND campaign.organisation_id=property.organisation_id
    ORDER BY campaign.version DESC LIMIT 1
  )
  LEFT JOIN estate_jobs marketing_job ON marketing_job.id=(
    SELECT job.id FROM estate_jobs job WHERE job.organisation_id=property.organisation_id
    AND job.type='campaign_render' AND job.target_id=latest.id
    ORDER BY job.created_at DESC,job.rowid DESC LIMIT 1
  )
  LEFT JOIN estate_jobs extraction_job ON extraction_job.id=(
    SELECT job.id FROM estate_jobs job WHERE job.organisation_id=property.organisation_id
    AND job.type='property_extraction' AND job.target_id=property.id
    AND json_extract(job.snapshot_json,'$.property.revision')=property.revision
    ORDER BY job.created_at DESC,job.rowid DESC LIMIT 1
  )
`;

export const estateWorkflowColumns = `
  latest.id AS workflow_campaign_id,
  CASE WHEN marketing_job.status IN ('queued','running','retry','failed') THEN marketing_job.id
       WHEN extraction_job.status IN ('queued','running','retry','failed') THEN extraction_job.id END AS workflow_job_id,
  latest.issues_json AS workflow_issues,
  CASE
    WHEN property.status='archived' THEN 'archived'
    WHEN property.facts_status<>'confirmed' AND extraction_job.status='failed' THEN 'extraction_failed'
    WHEN property.facts_status<>'confirmed' AND extraction_job.status IN ('queued','running','retry') THEN 'extracting'
    WHEN property.facts_status='conflicted' THEN 'conflicts'
    WHEN latest.id IS NOT NULL AND (property.revision<>latest.property_revision OR active_brand.id IS NOT latest.brand_version_id OR property.facts_status<>'confirmed') THEN 'outdated'
    WHEN latest.status='failed' AND marketing_job.status='failed' THEN 'marketing_failed'
    WHEN latest.status='generating' THEN 'rendering'
    WHEN property.facts_status<>'confirmed' AND (
      property.revision>1 OR property.fact_suggestions_job_id IS NOT NULL OR EXISTS(
        SELECT 1 FROM estate_assets asset WHERE asset.property_id=property.id AND asset.organisation_id=property.organisation_id
        AND asset.deleted_at IS NULL AND asset.delete_requested_at IS NULL
      )
    ) THEN 'details'
    WHEN property.facts_status<>'confirmed' THEN 'materials'
    WHEN active_brand.id IS NULL THEN 'brand'
    WHEN latest.status='ready' THEN 'review'
    WHEN latest.status='approved' THEN 'approved'
    WHEN latest.status='draft' THEN 'marketing_blocked'
    WHEN latest.status='failed' THEN 'regenerate'
    ELSE 'generate'
  END AS workflow_state
`;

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

export interface EstateWorkflowRow {
  workflow_state: keyof typeof actions;
  workflow_campaign_id: string | null;
  workflow_job_id: string | null;
  workflow_issues: string | null;
}

export function estateWorkflow(row: EstateWorkflowRow) {
  const [step, stage, action, priority] = actions[row.workflow_state];
  const blockers: string[] = [];
  if (row.workflow_state === 'brand') blockers.push('An agency administrator must activate the agency brand.');
  if (row.workflow_state === 'conflicts') blockers.push('Resolve the conflicting source details before confirming the property.');
  if (row.workflow_state === 'outdated') blockers.push('Review the current property details and agency brand before updating the preview.');
  if (row.workflow_state === 'marketing_blocked' && row.workflow_issues) {
    const issues = JSON.parse(row.workflow_issues) as Array<{ blocking?: boolean; message?: string }>;
    for (const issue of issues) if (issue.blocking && issue.message) blockers.push(issue.message);
  }
  return { step, stage, action, priority, blockers, state: row.workflow_state,
    ...(row.workflow_job_id ? { jobId: row.workflow_job_id } : {}),
    ...(row.workflow_campaign_id ? { campaignId: row.workflow_campaign_id } : {}) };
}

const attentionGroups = [
  "'marketing_failed','extraction_failed'",
  "'conflicts','outdated','brand','marketing_blocked','regenerate'",
  "'review'",
  "'details','materials','generate'",
];
export const estateAttentionStates = attentionGroups.join(',');
export const estateWorkflowFilters = new Map([
  ['attention', `workflow_state IN (${estateAttentionStates})`],
  ['preparation', "workflow_state NOT IN ('review','approved','archived')"],
  ['review', "workflow_state='review'"],
  ['approved', "workflow_state='approved'"],
]);

export async function estateTodayAttention(env: Env, organisationId: string) {
  const priority = attentionGroups.map((group, index) => `WHEN workflow_state IN (${group}) THEN ${index}`).join(' ');
  const rows = await env.DB.prepare(`
    SELECT * FROM (
      SELECT property.id,property.address,property.updated_at,${estateWorkflowColumns}
      FROM estate_properties property ${estateWorkflowJoins}
      WHERE property.organisation_id=?
    ) WHERE workflow_state IN (${estateAttentionStates})
    ORDER BY CASE ${priority} END,updated_at DESC,id LIMIT 6
  `).bind(organisationId).all<EstateWorkflowRow & { id: string; address: string }>();
  return rows.results.map(row => {
    const workflow = estateWorkflow(row);
    return { propertyId: row.id, address: row.address, action: workflow.action, stage: workflow.stage };
  });
}
