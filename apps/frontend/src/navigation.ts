export type AccountSection = 'today' | 'work' | 'files' | 'properties' | 'people' | 'email' | 'scheduled' | 'settings' | 'agency-brand';
export interface AccountLocation { readonly section: AccountSection; readonly hash: string; readonly redirected: boolean }
export interface AccountAccess { readonly agencyExperience: boolean; readonly peopleEnabled: boolean; readonly crmScope?: 'full' | 'catalogue_demo' | null; readonly estateEnabled?: boolean }

const property = /^#properties(?:\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}(?:(?:\/(?:details|assets|campaign|history|overview|work|documents|marketing|activity))|(?:\/instructions\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}(?:\/(?:overview|work|documents|marketing|activity))?))?)?$/u;
const person = /^#people\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;

/** A saved entity URL may select only an organisation already authorised by /api/me. */
export function destinationOrganisation(pathname: string): string | undefined {
  return /^(?:#\/?|\/)?(?:properties|people|catalogue)\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}(?:\/|$)/u.exec(pathname)?.[1];
}

export function resolveAccountLocation(value: string, access: AccountAccess): AccountLocation {
  const hash = (value.startsWith('#') ? value : `#${value}`).replace(/^#\//u, '#');
  const home = access.agencyExperience ? 'today' : access.crmScope || access.estateEnabled ? 'properties' : 'work';
  if (hash === '#' || hash === '#today') return { section: home, hash: `#${home}`, redirected: hash !== `#${home}` };
  if (hash === '#connections') return { section: 'settings', hash: '#settings', redirected: true };
  if (hash === '#chats' || hash === '#work') return { section: access.agencyExperience ? 'today' : 'work', hash: access.agencyExperience ? '#today' : '#work', redirected: hash !== '#work' || access.agencyExperience };
  if (hash === '#files') return { section: 'files', hash, redirected: false };
  if (hash === '#catalogue' || hash === '#legacy-properties') return { section: 'properties', hash: '#properties', redirected: true };
  if (/^#catalogue\//u.test(hash) && property.test(hash.replace(/^#catalogue/u, '#properties'))) return { section: 'properties', hash: hash.replace(/^#catalogue/u, '#properties'), redirected: true };
  if (access.crmScope && property.test(hash)) {
    const aliases: Readonly<Record<string, string>> = { details: 'overview', assets: 'documents', campaign: 'marketing', history: 'activity' };
    const tail = hash.split('/').at(-1);
    const section = tail ? aliases[tail] : undefined;
    if (section) return { section: 'properties', hash: hash.replace(/[^/]+$/u, section), redirected: true };
  }
  if (hash === '#properties/new' || property.test(hash)) return { section: 'properties', hash, redirected: false };
  if (hash === '#people' || person.test(hash)) return access.peopleEnabled ? { section: 'people', hash, redirected: false } : { section: home, hash: `#${home}`, redirected: true };
  if (hash === '#email') return { section: 'email', hash, redirected: false };
  if (hash === '#scheduled') return { section: 'scheduled', hash, redirected: false };
  if (hash === '#settings') return { section: 'settings', hash, redirected: false };
  if (hash === '#agency-brand' && (access.agencyExperience || access.estateEnabled)) return { section: 'agency-brand', hash, redirected: false };
  return { section: home, hash: `#${home}`, redirected: true };
}
