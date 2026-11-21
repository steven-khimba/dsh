import {
  decodeEntityRouteSegment,
  encodeEntityRouteSegment,
  isEntityIdentifier,
} from './route-segment.js';

export interface AccountNavigationTarget {
  panel: 'dsh-email.workbench' | `dsh-email.shared.${string}` | 'office-today' | 'office-todo' | 'estate-properties' | 'estate-people' | 'office-settings' | 'office-agency-brand' | 'schedules' | 'office-calendar' | 'office-website';
  section: 'email' | 'today' | 'todo' | 'properties' | 'people' | 'settings' | 'agency-brand' | 'scheduled' | 'calendar' | 'website';
  destination: string;
}

export interface AccountNavigationAccess {
  properties: boolean;
  propertiesRoot?: boolean;
  people: boolean;
  today?: boolean;
  work?: boolean;
  agencyBrand?: boolean;
  website?: boolean;
  organisationId?: string;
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
  todo: 'office-todo',
  calendar: 'office-calendar',
  email: 'dsh-email.workbench',
  today: 'office-today',
  properties: 'estate-properties',
  people: 'estate-people',
  settings: 'office-settings',
  website: 'office-website',
} as const;

const calendarDestination = /^#calendar(?:\/(?:month|week|day)\/(\d{4}-\d{2}-\d{2}))?$/u;
const emailDestination = /^#email(?:\/([a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?))?$/u;
const propertyAliases: Readonly<Record<string, string>> = { details: 'overview', assets: 'documents', campaign: 'marketing', history: 'activity' };
const propertySections = new Set(['overview', 'work', 'documents', 'marketing', 'activity']);

function validCalendarDestination(destination: string): boolean {
  if (/^#calendar\/event\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(destination)) return true;
  const match = calendarDestination.exec(destination);
  if (!match) return false;
  const date = match[1];
  if (!date) return true;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === date;
}

function canonicalPropertyDestination(destination: string): string | undefined {
  const candidate = destination.replace(/^#(?:catalogue|legacy-properties)(?=\/|$)/u, '#properties');
  if (candidate === '#properties' || candidate === '#properties/new') return candidate;
  if (/^#properties\/(prospects|valuations)(?:\/new)?$/u.test(candidate)) return candidate;
  if (/^#properties\/prospects\/new\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(candidate)) return candidate;
  const parts = candidate.slice(1).split('/');
  if (parts[0] !== 'properties') return undefined;
  if ((parts[1] === 'prospects' || parts[1] === 'valuations') && parts.length === 4) {
    if (parts[1] === 'prospects' && parts[2] === 'new') return undefined;
    const organisationId = decodeEntityRouteSegment(parts[2] ?? '');
    const recordId = decodeEntityRouteSegment(parts[3] ?? '');
    return organisationId && recordId
      ? `#properties/${parts[1]}/${encodeEntityRouteSegment(organisationId)}/${encodeEntityRouteSegment(recordId)}`
      : undefined;
  }
  const organisationId = decodeEntityRouteSegment(parts[1] ?? '');
  const propertyId = decodeEntityRouteSegment(parts[2] ?? '');
  if (!organisationId || !propertyId) return undefined;
  const root = `#properties/${encodeEntityRouteSegment(organisationId)}/${encodeEntityRouteSegment(propertyId)}`;
  if (parts.length === 3) return root;
  if (parts.length === 4) {
    const section = propertyAliases[parts[3] ?? ''] ?? parts[3];
    return section && propertySections.has(section) ? `${root}/${section}` : undefined;
  }
  if (parts.length !== 5 && parts.length !== 6 || parts[3] !== 'instructions') return undefined;
  const instructionId = decodeEntityRouteSegment(parts[4] ?? '');
  if (!instructionId) return undefined;
  const instruction = `${root}/instructions/${encodeEntityRouteSegment(instructionId)}`;
  if (parts.length === 5) return instruction;
  const section = propertyAliases[parts[5] ?? ''] ?? parts[5];
  return section && propertySections.has(section) ? `${instruction}/${section}` : undefined;
}

function canonicalPeopleDestination(destination: string): string | undefined {
  if (destination === '#people/staff') return destination;
  const parts = destination.slice(1).split('/');
  if (parts.length !== 3 || parts[0] !== 'people') return undefined;
  const organisationId = decodeEntityRouteSegment(parts[1] ?? '');
  const recordId = decodeEntityRouteSegment(parts[2] ?? '');
  return organisationId && recordId
    ? `#people/${encodeEntityRouteSegment(organisationId)}/${encodeEntityRouteSegment(recordId)}`
    : undefined;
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
  if (typeof candidate.propertyId !== 'string' || !isEntityIdentifier(candidate.propertyId)
    || candidate.instructionId !== undefined && (typeof candidate.instructionId !== 'string' || !isEntityIdentifier(candidate.instructionId))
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
  if (!isEntityIdentifier(organisationId) || !isEntityIdentifier(propertyId)
    || instructionId !== undefined && !isEntityIdentifier(instructionId)) {
    throw new Error('Invalid property account destination.');
  }
  const root = `#properties/${encodeEntityRouteSegment(organisationId)}/${encodeEntityRouteSegment(propertyId)}`;
  return instructionId
    ? `${root}/instructions/${encodeEntityRouteSegment(instructionId)}/overview`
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
  if (requested === 'website' && access.website !== true) return null;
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
  if (requested === 'email') {
    if (typeof destination !== 'string') return { panel: 'dsh-email.workbench', section: 'email', destination: '#email' };
    const match = emailDestination.exec(destination);
    if (!match) return { panel: 'dsh-email.workbench', section: 'email', destination: '#email' };
    const mailboxId = match[1];
    return mailboxId
      ? { panel: `dsh-email.shared.${mailboxId}`, section: 'email', destination }
      : { panel: 'dsh-email.workbench', section: 'email', destination: '#email' };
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
  } else if (canonicalSection === 'people' && typeof destination === 'string') {
    canonicalDestination = destination === '#people'
      ? destination
      : canonicalPeopleDestination(destination) ?? '#people';
  } else if (canonicalSection === 'calendar' && typeof destination === 'string'
    && validCalendarDestination(destination)) {
    canonicalDestination = destination;
  } else if (canonicalSection === 'settings' && destination === '#settings/connections') {
    canonicalDestination = destination;
  } else if (canonicalSection === 'website') {
    canonicalDestination = typeof destination === 'string' && /^#website\/(?:pages|news|settings|submissions)$/u.test(destination)
      ? destination : '#website';
  }

  return { panel: PANELS[canonicalSection], section: canonicalSection, destination: canonicalDestination };
}

function canonicalCompatibilityDestination(requested: unknown, destination: string): string | undefined {
  if (requested === 'properties' || requested === 'catalogue' || requested === 'legacy-properties') {
    return canonicalPropertyDestination(destination);
  }
  if (requested === 'people') {
    return destination === '#people' ? destination : canonicalPeopleDestination(destination);
  }
  if (requested === 'calendar') return validCalendarDestination(destination) ? destination : undefined;
  if (requested === 'email') return emailDestination.test(destination) ? destination : undefined;
  if (requested === 'website' && destination === '#website') return '#website';
  const legacy: Readonly<Record<string, string>> = {
    chats: '#today', connections: '#settings', files: '#work/files',
  };
  return typeof requested === 'string' && destination === `#${requested}` ? legacy[requested] : undefined;
}

/**
 * Resolve a persisted or external destination without silently degrading an
 * invalid deep link to its section root. Recognised compatibility links are
 * canonicalised, and entity links are fenced to the active organisation.
 */
export function resolveExactAccountNavigation(
  requested: unknown,
  destination: unknown,
  access: AccountNavigationAccess,
): AccountNavigationTarget | null {
  if (typeof destination !== 'string') return null;
  const target = resolveAccountNavigation(requested, destination, access);
  if (!target) return null;
  if (target.destination !== destination
    && canonicalCompatibilityDestination(requested, destination) !== target.destination) return null;
  const destinationParts = target.destination.split('/');
  if (target.section === 'properties' && destinationParts[1] === 'prospects' && destinationParts[2] === 'new') return target;
  const register = target.section === 'properties'
    && (destinationParts[1] === 'prospects' || destinationParts[1] === 'valuations')
    && (destinationParts.length === 4 || destinationParts[2] === 'new');
  const organisationId = (target.section === 'properties' || target.section === 'people')
    && destinationParts.length >= (register ? 4 : 3)
    ? decodeEntityRouteSegment(destinationParts[register ? 2 : 1] ?? '')
    : undefined;
  if (organisationId !== undefined && organisationId !== access.organisationId) return null;
  return target;
}
