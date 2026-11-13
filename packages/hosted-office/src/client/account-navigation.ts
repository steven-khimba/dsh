export interface AccountNavigationTarget {
  panel: 'dsh-email.workbench' | 'office-today' | 'estate-properties' | 'estate-people' | 'office-settings' | 'office-agency-brand' | 'schedules' | 'office-calendar';
  section: 'email' | 'today' | 'properties' | 'people' | 'settings' | 'agency-brand' | 'scheduled' | 'calendar';
  destination: string;
}

export interface AccountNavigationAccess {
  properties: boolean;
  propertiesRoot?: boolean;
  people: boolean;
  today?: boolean;
  work?: boolean;
  agencyBrand?: boolean;
}

/** Hidden redirects keep old saved panel selections from opening a blank panel. */
export const LEGACY_ACCOUNT_PANELS = [
  { id: 'office-files', section: 'today', label: 'Files', redirect: 'office-today', destination: '#work/files' },
  { id: 'office-email', section: 'email', label: 'Email', redirect: 'dsh-email.workbench' },
  { id: 'office-chats', section: 'today', label: 'Today', redirect: 'office-today', destination: '#today' },
  { id: 'estate-catalogue', section: 'properties', label: 'Properties', redirect: 'estate-properties', destination: '#properties' },
  { id: 'office-connections', section: 'settings', label: 'Settings', redirect: 'office-settings', destination: '#settings' },
] as const;

const PANELS = {
  calendar: 'office-calendar',
  email: 'dsh-email.workbench',
  today: 'office-today',
  properties: 'estate-properties',
  people: 'estate-people',
  settings: 'office-settings',
} as const;

const identifier = '[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}';
const entityPattern = new RegExp(`^${identifier}$`, 'u');
const propertyDestination = new RegExp(
  `^#properties/${identifier}/${identifier}(?:/(?:overview|work|documents|marketing|activity)|/instructions/${identifier}(?:/(?:overview|work|documents|marketing|activity))?)?$`,
  'u',
);
const peopleDestination = new RegExp(`^#people/${identifier}/${identifier}$`, 'u');
const calendarDestination = /^#calendar(?:\/(?:month|week|day)\/(\d{4}-\d{2}-\d{2}))?$/u;
const propertyAliases: Readonly<Record<string, string>> = { details: 'overview', assets: 'documents', campaign: 'marketing', history: 'activity' };

function validCalendarDestination(destination: string): boolean {
  const match = calendarDestination.exec(destination);
  if (!match) return false;
  const date = match[1];
  if (!date) return true;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === date;
}

function canonicalPropertyDestination(destination: string): string | undefined {
  const candidate = destination.replace(/^#(?:catalogue|legacy-properties)(?=\/|$)/u, '#properties');
  const tail = candidate.split('/').at(-1);
  const alias = tail ? propertyAliases[tail] : undefined;
  const canonical = alias ? candidate.replace(/[^/]+$/u, alias) : candidate;
  return canonical === '#properties' || canonical === '#properties/new' || propertyDestination.test(canonical) ? canonical : undefined;
}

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

/** Resolve a current account destination onto its single owned workspace panel. */
export function resolveAccountNavigation(
  requested: unknown,
  destination: unknown,
  access: AccountNavigationAccess,
): AccountNavigationTarget | null {
  if ((requested === 'properties' || requested === 'catalogue' || requested === 'legacy-properties') && !access.properties) {
    const root = destination === '#properties' || destination === '#catalogue' || destination === '#legacy-properties';
    if (!root || access.propertiesRoot === false) return null;
  }
  if (requested === 'people' && !access.people) return null;
  if (requested === 'today' && access.today === false) return null;
  if (requested === 'work' && access.work === false && destination !== '#work/files') return null;
  if (requested === 'chats' && access.work === false) return null;
  if (requested === 'agency-brand' && access.agencyBrand === false) return null;
  if (requested === 'agency-brand') {
    return destination === '#agency-brand'
      ? { panel: 'office-agency-brand', section: 'agency-brand', destination }
      : null;
  }
  if (requested === 'scheduled') {
    return destination === '#scheduled'
      ? { panel: 'schedules', section: 'scheduled', destination }
      : null;
  }

  const section = requested === 'work' || requested === 'files' || requested === 'chats' ? 'today'
    : requested === 'catalogue' || requested === 'legacy-properties' ? 'properties'
      : requested === 'connections' ? 'settings'
        : requested;
  if (typeof section !== 'string' || !Object.hasOwn(PANELS, section)) return null;
  const canonicalSection = section as keyof typeof PANELS;

  let canonicalDestination = requested === 'files' ? '#work/files'
    : requested === 'work' && destination === '#work/files' ? '#work/files'
      : requested === 'work' ? '#work'
        : `#${canonicalSection}`;
  if (canonicalSection === 'properties' && typeof destination === 'string') {
    canonicalDestination = canonicalPropertyDestination(destination) ?? '#properties';
  } else if (canonicalSection === 'people' && typeof destination === 'string'
    && (destination === '#people' || peopleDestination.test(destination))) {
    canonicalDestination = destination;
  } else if (canonicalSection === 'calendar' && typeof destination === 'string'
    && validCalendarDestination(destination)) {
    canonicalDestination = destination;
  }

  return { panel: PANELS[canonicalSection], section: canonicalSection, destination: canonicalDestination };
}
