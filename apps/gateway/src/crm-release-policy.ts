export interface FullReleaseQualificationAvailability {
  legacyApproval: boolean;
  providerModelV2: boolean;
}

/** Shared directory filter. Both callers use `a` for the CRM agency row. */
export function releaseQualificationClause(
  environment: string | undefined,
  availability: FullReleaseQualificationAvailability,
): string {
  // Local and staging skip the approval-row requirement. That exemption is
  // safe only while staging holds synthetic data; never point staging at
  // live agency data without removing this exemption first.
  if (environment === 'local' || environment === 'staging') return '';
  const legacyApproval = availability.legacyApproval ? `EXISTS (
    SELECT 1 FROM crm_full_release_approvals approval
    WHERE approval.agency_id = a.agency_id
      AND approval.approved_at = a.release_approved_at AND approval.approved_by = a.release_approved_by
  )` : '';
  const providerModelV2 = availability.providerModelV2 ? `(a.full_release_policy_version = 'provider_model_v2'
    AND length(trim(a.full_release_qualification_ref)) > 0
    AND length(trim(a.full_release_provider_evidence_ref)) > 0
    AND length(trim(a.full_release_model_evidence_ref)) > 0
    AND length(trim(a.full_release_v2_approved_at)) > 0
    AND length(trim(a.full_release_v2_approved_by)) > 0
    AND julianday(a.full_release_v2_approved_at) IS NOT NULL
    AND a.full_release_v2_approved_at = a.release_approved_at
    AND a.full_release_v2_approved_by = a.release_approved_by)` : '';
  const fullApproval = [legacyApproval, providerModelV2].filter(Boolean).join(' OR ');
  return fullApproval
    ? `AND (a.release_scope = 'catalogue_demo' OR (a.release_scope = 'full' AND (${fullApproval})))`
    : "AND a.release_scope = 'catalogue_demo'";
}

/** Independent People approval predicate. Both callers alias the agency row as a. */
export const peopleReleaseApproval = `EXISTS (
  SELECT 1 FROM crm_people_release_approvals people_approval
  WHERE people_approval.agency_id = a.agency_id
)`;
