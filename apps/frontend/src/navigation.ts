import { isCalendarRoute } from './features/calendar/route.js';
import { decodeEntityRouteSegment, encodeEntityRouteSegment } from './contracts/entity-route.js';
import { propertyRegisterLocation } from './contracts/property-register-route.js';
import {
  parseConversationHandoff, type ConversationHandoff,
} from './adapters/conversation-handoff.js';

export type AccountSection = 'today' | 'todo' | 'work' | 'properties' | 'people' | 'email' | 'scheduled' | 'settings' | 'agency-brand' | 'calendar' | 'website';
export interface AccountLocation { readonly section: AccountSection; readonly hash: string; readonly redirected: boolean }
export interface AccountAccess { readonly agencyExperience: boolean; readonly peopleEnabled: boolean; readonly crmScope?: 'full' | 'catalogue_demo' | null; readonly estateEnabled?: boolean; readonly settingsElevated?: boolean }
export type { ConversationHandoff } from './adapters/conversation-handoff.js';

const propertyAliases: Readonly<Record<string, string>> = { details: 'overview', assets: 'documents', campaign: 'marketing', history: 'activity' };
const propertySections = new Set(['overview', 'work', 'documents', 'marketing', 'activity']);

export function conversationHandoff(value: string): ConversationHandoff | undefined {
  return parseConversationHandoff(value);
}

function canonicalPropertyHash(hash: string, removeMarketing = false): string | undefined {
  const candidate = hash.replace(/^#(?:catalogue|legacy-properties)(?=\/|$)/u, '#properties');
  if (candidate === '#properties' || candidate === '#properties/new') return candidate;
  const parts = candidate.slice(1).split('/');
  if (parts[0] !== 'properties') return undefined;
  const organisationId = parts[1] ? decodeEntityRouteSegment(parts[1]) : undefined;
  const propertyId = parts[2] ? decodeEntityRouteSegment(parts[2]) : undefined;
  if (!organisationId || !propertyId) return undefined;
  const root = `#properties/${encodeEntityRouteSegment(organisationId)}/${encodeEntityRouteSegment(propertyId)}`;
  if (parts.length === 3) return root;
  if (parts.length === 4) {
    const section = propertyAliases[parts[3] ?? ''] ?? parts[3];
    return section && propertySections.has(section) ? `${root}/${removeMarketing && section === 'marketing' ? 'overview' : section}` : undefined;
  }
  if (parts.length === 5 && parts[3] === 'marketing' && ['sources', 'facts', 'campaign', 'video'].includes(parts[4] ?? '')) {
    return removeMarketing ? `${root}/overview` : `${root}/marketing/${parts[4] ?? 'sources'}`;
  }
  if (parts.length !== 5 && parts.length !== 6 || parts[3] !== 'instructions') return undefined;
  const instructionId = parts[4] ? decodeEntityRouteSegment(parts[4]) : undefined;
  if (!instructionId) return undefined;
  const instruction = `${root}/instructions/${encodeEntityRouteSegment(instructionId)}`;
  if (parts.length === 5) return instruction;
  const section = propertyAliases[parts[5] ?? ''] ?? parts[5];
  return section && propertySections.has(section) ? `${instruction}/${removeMarketing && section === 'marketing' ? 'overview' : section}` : undefined;
}

function canonicalPeopleHash(hash: string): string | undefined {
  if (hash === '#people/staff' || hash === '#people/organisations' || hash === '#people/groups') return hash;
  const parts = hash.slice(1).split('/');
  if (parts.length !== 3 || parts[0] !== 'people') return undefined;
  const organisationId = decodeEntityRouteSegment(parts[1] ?? '');
  const recordId = decodeEntityRouteSegment(parts[2] ?? '');
  return organisationId && recordId
    ? `#people/${encodeEntityRouteSegment(organisationId)}/${encodeEntityRouteSegment(recordId)}`
    : undefined;
}

/** A saved entity URL may select only an organisation already authorised by /api/me. */
export function destinationOrganisation(pathname: string): string | undefined {
  const hash = `#${pathname.replace(/^(?:#\/?|\/)/u, '')}`;
  const handoff = conversationHandoff(hash);
  if (handoff) return handoff.organisationId;
  const register = propertyRegisterLocation(hash);
  if (register) return register.organisationId;
  const canonical = hash.startsWith('#people/') ? canonicalPeopleHash(hash) : canonicalPropertyHash(hash);
  return canonical && !['#people/staff', '#people/organisations', '#people/groups'].includes(canonical) ? decodeEntityRouteSegment(canonical.split('/')[1] ?? '') : undefined;
}

export function resolveAccountLocation(value: string, access: AccountAccess): AccountLocation {
  const hash = (value.startsWith('#') ? value : `#${value}`).replace(/^#\//u, '#');
  const propertiesEnabled = Boolean(access.crmScope || access.estateEnabled);
  const home = access.agencyExperience ? 'today' : propertiesEnabled ? 'properties' : 'work';
  if (hash === '#' || hash === '#today') return { section: home, hash: `#${home}`, redirected: hash !== `#${home}` };
  if (hash === '#connections') return { section: 'settings', hash: '#settings/connections', redirected: true };
  if (hash === '#chats') return { section: access.agencyExperience ? 'today' : 'work', hash: access.agencyExperience ? '#today' : '#work', redirected: true };
  if (hash === '#files') return { section: 'work', hash: '#work/files', redirected: true };
  if (hash === '#work/files') return { section: 'work', hash, redirected: false };
  if (conversationHandoff(hash)) return { section: 'work', hash, redirected: false };
  if (hash === '#work' && !access.agencyExperience) return { section: 'work', hash, redirected: false };
  const register = propertyRegisterLocation(hash);
  if (register) {
    const target = access.crmScope === 'full' ? register.hash : '#properties';
    return { section: 'properties', hash: target, redirected: target !== hash };
  }
  if (hash === '#website' || /^#website\/(?:pages|news|settings|submissions)$/u.test(hash)) {
    if (access.crmScope) {
      const target = !access.settingsElevated ? '#website/submissions' : hash === '#website' ? '#website/pages' : hash;
      return { section: 'website', hash: target, redirected: target !== hash };
    }
    return { section: home, hash: `#${home}`, redirected: true };
  }
  const propertyHash = canonicalPropertyHash(hash, Boolean(access.crmScope));
  if (propertyHash && (propertyHash === '#properties' || propertiesEnabled)) {
    return { section: 'properties', hash: propertyHash, redirected: propertyHash !== hash };
  }
  const peopleHash = hash === '#people' ? hash : canonicalPeopleHash(hash);
  if (peopleHash) return access.peopleEnabled
    ? { section: 'people', hash: peopleHash, redirected: peopleHash !== hash }
    : { section: home, hash: `#${home}`, redirected: true };
  if (isCalendarRoute(hash)) return { section: 'calendar', hash, redirected: false };
  if (hash === '#todo') return { section: 'todo', hash, redirected: false };
  if (hash === '#email') return { section: 'email', hash, redirected: false };
  if (hash === '#scheduled') return { section: 'scheduled', hash, redirected: false };
  if (/^#settings\/(?:account|agency|connections|team|usage|history|advanced)$/u.test(hash)) {
    const settingsSection = hash.slice('#settings/'.length);
    const allowed = settingsSection !== 'agency' || access.agencyExperience || Boolean(access.crmScope)
      || (access.estateEnabled === true && access.settingsElevated === true);
    const elevatedAllowed = settingsSection !== 'team' && settingsSection !== 'usage' || access.settingsElevated === true;
    return allowed && elevatedAllowed
      ? { section: 'settings', hash, redirected: false }
      : { section: 'settings', hash: '#settings/account', redirected: true };
  }
  if (hash === '#settings') return { section: 'settings', hash, redirected: false };
  if (hash === '#agency-brand' && (access.agencyExperience || access.estateEnabled)) return { section: 'agency-brand', hash, redirected: false };
  return { section: home, hash: `#${home}`, redirected: true };
}
