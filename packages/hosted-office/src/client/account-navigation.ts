export interface AccountNavigationTarget {
  panel: 'dsh-email.workbench' | 'office-today' | 'estate-properties' | 'estate-people' | 'office-settings';
  section: 'email' | 'today' | 'properties' | 'people' | 'settings';
  destination: string;
}

/** Hidden main-panel aliases keep persisted native layout selections from opening a blank panel. */
export const LEGACY_ACCOUNT_PANELS = [
  { id: 'office-email', section: 'email', label: 'Email', redirect: 'dsh-email.workbench' },
  { id: 'office-chats', section: 'today', label: 'Today' },
  { id: 'estate-catalogue', section: 'properties', label: 'Properties' },
  { id: 'office-connections', section: 'settings', label: 'Settings' },
] as const;

const PANELS = {
  email: 'dsh-email.workbench',
  today: 'office-today',
  properties: 'estate-properties',
  people: 'estate-people',
  settings: 'office-settings',
} as const;

const identifier = '[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}';
const entityPattern = new RegExp(`^${identifier}$`, 'u');
const propertyDestination = new RegExp(
  `^#properties/${identifier}/${identifier}(?:/(?:details|assets|campaign|history|overview|work|documents|marketing|activity)|/instructions/${identifier}(?:/(?:overview|work|documents|marketing|activity))?)?$`,
  'u',
);
const peopleDestination = new RegExp(`^#people/${identifier}/${identifier}$`, 'u');

export interface PropertyBridgeRequest {
  propertyId: string;
  instructionId?: string;
  requestId: string;
}

/** Validate the account iframe's narrow, replay-resistant request to open the native chat picker. */
export function parsePropertyBridgeRequest(value: unknown, consumedRequestIds: readonly string[]): PropertyBridgeRequest | null {
  if (!value || typeof value !== 'object' || Object.hasOwn(value, 'sessionId')) return null;
  const candidate = value as { propertyId?: unknown; instructionId?: unknown; requestId?: unknown };
  if (typeof candidate.propertyId !== 'string' || !entityPattern.test(candidate.propertyId)
    || candidate.instructionId !== undefined && (typeof candidate.instructionId !== 'string' || !entityPattern.test(candidate.instructionId))
    || typeof candidate.requestId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(candidate.requestId)
    || consumedRequestIds.includes(candidate.requestId)) return null;
  return {
    propertyId: candidate.propertyId,
    ...(candidate.instructionId ? { instructionId: candidate.instructionId } : {}),
    requestId: candidate.requestId,
  };
}

/** Canonical account destination for the native property companion. */
export function propertyAccountDestination(organisationId: string, propertyId: string, instructionId?: string): string {
  if (!entityPattern.test(organisationId) || !entityPattern.test(propertyId)
    || instructionId !== undefined && !entityPattern.test(instructionId)) {
    throw new Error('Invalid property account destination.');
  }
  const root = `#properties/${encodeURIComponent(organisationId)}/${encodeURIComponent(propertyId)}`;
  return instructionId
    ? `${root}/instructions/${encodeURIComponent(instructionId)}/overview`
    : `${root}/overview`;
}

/** Resolve legacy account destinations onto the consolidated workspace navigation. */
export function resolveAccountNavigation(
  requested: unknown,
  destination: unknown,
  access: { catalogue: boolean; people: boolean },
): AccountNavigationTarget | null {
  if (requested === 'files') return null;
  if (requested === 'catalogue' && !access.catalogue) return null;
  if (requested === 'people' && !access.people) return null;

  const section = requested === 'catalogue' ? 'properties'
    : requested === 'connections' ? 'settings'
      : requested === 'chats' ? 'today'
      : requested;
  if (typeof section !== 'string' || !Object.hasOwn(PANELS, section)) return null;
  const canonicalSection = section as keyof typeof PANELS;

  let canonicalDestination = `#${canonicalSection}`;
  if (canonicalSection === 'properties' && typeof destination === 'string') {
    const candidate = destination.replace(/^#catalogue(?=\/|$)/u, '#properties');
    if (candidate === '#properties' || candidate === '#properties/new' || propertyDestination.test(candidate)) {
      canonicalDestination = candidate;
    }
  } else if (canonicalSection === 'people' && typeof destination === 'string'
    && (destination === '#people' || peopleDestination.test(destination))) {
    canonicalDestination = destination;
  }

  return { panel: PANELS[canonicalSection], section: canonicalSection, destination: canonicalDestination };
}
