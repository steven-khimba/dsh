import { isCalendarRoute } from './features/calendar/route.js';

export type AccountSection = 'today' | 'work' | 'properties' | 'people' | 'email' | 'scheduled' | 'settings' | 'agency-brand' | 'calendar';
export interface AccountLocation { readonly section: AccountSection; readonly hash: string; readonly redirected: boolean }
export interface AccountAccess { readonly agencyExperience: boolean; readonly peopleEnabled: boolean; readonly crmScope?: 'full' | 'catalogue_demo' | null; readonly estateEnabled?: boolean }

const property = /^#properties(?:\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}(?:(?:\/(?:overview|work|documents|marketing|activity))|(?:\/instructions\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}(?:\/(?:overview|work|documents|marketing|activity))?))?)?$/u;
const person = /^#people\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const propertyAliases: Readonly<Record<string, string>> = { details: 'overview', assets: 'documents', campaign: 'marketing', history: 'activity' };

function canonicalPropertyHash(hash: string): string | undefined {
  const candidate = hash.replace(/^#(?:catalogue|legacy-properties)(?=\/|$)/u, '#properties');
  const tail = candidate.split('/').at(-1);
  const alias = tail ? propertyAliases[tail] : undefined;
  const canonical = alias ? candidate.replace(/[^/]+$/u, alias) : candidate;
  return canonical === '#properties' || canonical === '#properties/new' || property.test(canonical) ? canonical : undefined;
}

/** A saved entity URL may select only an organisation already authorised by /api/me. */
export function destinationOrganisation(pathname: string): string | undefined {
  return /^(?:#\/?|\/)?(?:properties|people|catalogue|legacy-properties)\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}(?:\/|$)/u.exec(pathname)?.[1];
}

export function resolveAccountLocation(value: string, access: AccountAccess): AccountLocation {
  const hash = (value.startsWith('#') ? value : `#${value}`).replace(/^#\//u, '#');
  const propertiesEnabled = Boolean(access.crmScope || access.estateEnabled);
  const home = access.agencyExperience ? 'today' : propertiesEnabled ? 'properties' : 'work';
  if (hash === '#' || hash === '#today') return { section: home, hash: `#${home}`, redirected: hash !== `#${home}` };
  if (hash === '#connections') return { section: 'settings', hash: '#settings', redirected: true };
  if (hash === '#chats') return { section: access.agencyExperience ? 'today' : 'work', hash: access.agencyExperience ? '#today' : '#work', redirected: true };
  if (hash === '#files') return { section: 'work', hash: '#work/files', redirected: true };
  if (hash === '#work/files') return { section: 'work', hash, redirected: false };
  if (hash === '#work' && !access.agencyExperience) return { section: 'work', hash, redirected: false };
  if (/^#(?:catalogue|legacy-properties)(?:\/|$)/u.test(hash) || Object.hasOwn(propertyAliases, hash.split('/').at(-1) ?? '')) {
    const canonical = canonicalPropertyHash(hash);
    if (canonical && canonical !== hash && (canonical === '#properties' || propertiesEnabled)) {
      return { section: 'properties', hash: canonical, redirected: true };
    }
  }
  if (hash === '#properties') return { section: 'properties', hash, redirected: false };
  if (propertiesEnabled && (hash === '#properties/new' || property.test(hash))) return { section: 'properties', hash, redirected: false };
  if (hash === '#people' || person.test(hash)) return access.peopleEnabled ? { section: 'people', hash, redirected: false } : { section: home, hash: `#${home}`, redirected: true };
  if (isCalendarRoute(hash)) return { section: 'calendar', hash, redirected: false };
  if (hash === '#email') return { section: 'email', hash, redirected: false };
  if (hash === '#scheduled') return { section: 'scheduled', hash, redirected: false };
  if (hash === '#settings') return { section: 'settings', hash, redirected: false };
  if (hash === '#agency-brand' && (access.agencyExperience || access.estateEnabled)) return { section: 'agency-brand', hash, redirected: false };
  return { section: home, hash: `#${home}`, redirected: true };
}
