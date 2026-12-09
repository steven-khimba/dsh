import { z } from 'zod';
import { gatewayIdentifierPattern } from './security.js';

/** Canonical account-launch destinations. Panel state only, never redirects. */
export const accountLaunchSection = z.enum(['today', 'todo', 'work', 'properties', 'people', 'email', 'scheduled', 'settings', 'agency-brand', 'calendar', 'website']);
export type AccountLaunchSection = z.infer<typeof accountLaunchSection>;
const accountEntityId = gatewayIdentifierPattern(128);
function accountEntitySegment(value: string | undefined): string | undefined {
  if (value === undefined) return;
  try {
    const decoded = decodeURIComponent(value);
    return accountEntityId.test(decoded) ? decoded : undefined;
  } catch { return; }
}
const propertyStages = new Set(['overview', 'work', 'documents', 'marketing', 'activity']);
const marketingTabs = new Set(['sources', 'facts', 'campaign', 'video']);

/** Accept only canonical account hashes. They are panel state, never redirect targets. */
export function accountLaunchDestination(section: AccountLaunchSection, destination: string): { organisationId?: string; fullCrm?: true } | null {
  if (section === 'today') return destination === '#today' ? {} : null;
  if (section === 'work') return destination === '#work' || destination === '#work/files' ? {} : null;
  if (section === 'website') {
    return ['#website', '#website/pages', '#website/news', '#website/settings', '#website/submissions'].includes(destination) ? {} : null;
  }
  if (section === 'properties') {
    if (destination === '#properties' || destination === '#properties/new') return {};
    const parts = destination.split('/');
    if (parts[0] === '#properties' && (parts[1] === 'prospects' || parts[1] === 'valuations')) {
      if (parts.length === 2 || (parts.length === 3 && parts[2] === 'new')) return { fullCrm: true };
      if (parts[1] === 'prospects' && parts[2] === 'new' && parts.length === 4) {
        return z.uuid().safeParse(parts[3]).success ? { fullCrm: true } : null;
      }
      const organisationId = accountEntitySegment(parts[2]);
      return parts.length === 4 && organisationId && accountEntitySegment(parts[3])
        ? { organisationId, fullCrm: true } : null;
    }
    const organisationId = accountEntitySegment(parts[1]);
    if (parts[0] !== '#properties' || !organisationId || !accountEntitySegment(parts[2])) return null;
    if (parts.length === 3 || parts.length === 4 && propertyStages.has(parts[3]!)) return { organisationId };
    // Deep marketing launches are canonical frontend routes (navigation.ts).
    if (parts.length === 5 && parts[3] === 'marketing' && marketingTabs.has(parts[4]!)) return { organisationId };
    if (parts[3] === 'instructions' && accountEntitySegment(parts[4])
      && (parts.length === 5 || parts.length === 6 && propertyStages.has(parts[5]!))) return { organisationId };
    return null;
  }
  if (section === 'people') {
    if (destination === '#people') return {};
    const parts = destination.split('/');
    const organisationId = accountEntitySegment(parts[1]);
    return parts[0] === '#people' && parts.length === 3 && organisationId && accountEntitySegment(parts[2])
      ? { organisationId } : null;
  }
  if (section === 'calendar') {
    if (destination === '#calendar') return {};
    if (/^#calendar\/event\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(destination)) return {};
    const match = /^#calendar\/(?:month|week|day)\/(\d{4}-\d{2}-\d{2})$/u.exec(destination);
    if (!match?.[1]) return null;
    const date = new Date(`${match[1]}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === match[1] ? {} : null;
  }
  const exact: Partial<Record<AccountLaunchSection, string>> = {
    todo: '#todo', email: '#email', scheduled: '#scheduled', settings: '#settings', 'agency-brand': '#agency-brand',
  };
  return destination === exact[section] ? {} : null;
}
