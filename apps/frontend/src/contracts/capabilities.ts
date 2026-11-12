import type { AuthenticatedOfficeProfile } from "./account.js";

/**
 * Estate owns creation and allows every active member when its service is
 * enabled. CRM-backed accounts additionally retain the existing guided-agency
 * UI gate; Estate-only accounts do not require that presentation flag.
 */
export function canCreateProperty(
  profile: AuthenticatedOfficeProfile,
): boolean {
  if (
    profile.estateAgents?.enabled !== true ||
    !profile.organisationId ||
    (Boolean(profile.crmScope) && profile.agencyExperience !== true)
  )
    return false;
  const role = profile.organisations.find(
    (organisation) => organisation.id === profile.organisationId,
  )?.role;
  return role === "owner" || role === "admin" || role === "member";
}
