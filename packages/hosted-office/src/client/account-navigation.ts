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
const propertyDestination = new RegExp(`^#properties/${identifier}/${identifier}(?:/(?:details|assets|campaign|history))?$`, 'u');
const peopleDestination = new RegExp(`^#people/${identifier}/${identifier}$`, 'u');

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
