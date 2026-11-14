export interface OfficeOrganisation {
  readonly id: string;
  readonly name: string;
  readonly role: 'owner' | 'admin' | 'member';
}

interface OfficeProfileBase {
  readonly authenticated: boolean;
  readonly accountURL?: string;
  readonly loginConfigured?: boolean;
}

export interface SignedOutOfficeProfile extends OfficeProfileBase {
  readonly authenticated: false;
}

export interface AuthenticatedOfficeProfile extends OfficeProfileBase {
  readonly authenticated: true;
  readonly user: { readonly id: string; readonly email: string; readonly name?: string };
  readonly organisationId: string | null;
  readonly organisations: readonly OfficeOrganisation[];
  readonly agencyExperience?: boolean;
  readonly crmScope?: 'full' | 'catalogue_demo' | null;
  readonly crmPeopleEnabled?: boolean;
  readonly modelConfigured?: boolean;
  readonly officeLogoURL?: string | null;
  readonly providers?: { readonly google: boolean; readonly microsoft: boolean };
  readonly estateAgents?: { readonly enabled: boolean; readonly voiceEnabled?: boolean };
  readonly theme?: {
    readonly appearance: 'system' | 'light' | 'dark';
  };
}

export type OfficeProfile = SignedOutOfficeProfile | AuthenticatedOfficeProfile;
export type TodaySectionId = 'attention' | 'work' | 'schedule';

export interface TodayAttentionItem {
  readonly propertyId: string;
  readonly address: string;
  readonly action: string;
  readonly stage: 'details' | 'assets' | 'campaign';
}

export interface TodayFile { readonly id: string; readonly filename: string }
export interface TodayWorkItem {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: number;
  readonly files: readonly TodayFile[];
}

export interface TodayScheduleItem {
  readonly id: string;
  readonly title: string;
  readonly scheduledAt?: string;
  readonly timezone: string;
  readonly running: boolean;
  readonly lastDelivery?: { readonly deliveredAt: string; readonly targetSessionId?: string };
}

export type TodayItem = TodayAttentionItem | TodayWorkItem | TodayScheduleItem;
export interface TodayDraftSummary {
  readonly id: string;
  readonly kind: string;
  readonly resourceId: string | null;
  readonly updatedAt: number;
}
export interface TodayResponse {
  readonly section: TodaySectionId;
  readonly items: readonly TodayItem[];
  readonly updatedAt: string;
  readonly attentionIncomplete?: boolean;
  readonly attentionScanned?: number;
  readonly drafts?: readonly TodayDraftSummary[];
  readonly propertyDraftsUnavailable?: boolean;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;

export function isOfficeProfile(value: unknown): value is OfficeProfile {
  const candidate = record(value);
  if (!candidate || typeof candidate['authenticated'] !== 'boolean') return false;
  if (!candidate['authenticated']) return true;
  const user = record(candidate['user']);
  const organisations = candidate['organisations'];
  if (!user || typeof user['id'] !== 'string' || typeof user['email'] !== 'string'
    || !Array.isArray(organisations)
    || !(candidate['organisationId'] === null || typeof candidate['organisationId'] === 'string')) return false;
  for (const key of ['agencyExperience', 'crmPeopleEnabled', 'modelConfigured']) {
    if (candidate[key] !== undefined && typeof candidate[key] !== 'boolean') return false;
  }
  if (candidate['crmScope'] !== undefined && candidate['crmScope'] !== null
    && candidate['crmScope'] !== 'full' && candidate['crmScope'] !== 'catalogue_demo') return false;
  if (candidate['officeLogoURL'] !== undefined && candidate['officeLogoURL'] !== null
    && typeof candidate['officeLogoURL'] !== 'string') return false;
  if (candidate['providers'] !== undefined) {
    const providers = record(candidate['providers']);
    if (!providers || typeof providers['google'] !== 'boolean' || typeof providers['microsoft'] !== 'boolean') return false;
  }
  if (candidate['estateAgents'] !== undefined) {
    const estate = record(candidate['estateAgents']);
    if (!estate || typeof estate['enabled'] !== 'boolean'
      || estate['voiceEnabled'] !== undefined && typeof estate['voiceEnabled'] !== 'boolean') return false;
  }
  if (candidate['theme'] !== undefined) {
    const theme = record(candidate['theme']);
    if (!theme || !['system', 'light', 'dark'].includes(String(theme['appearance']))) return false;
  }
  return organisations.every(organisation => {
    const item = record(organisation);
    return item !== undefined && typeof item['id'] === 'string' && typeof item['name'] === 'string'
      && (item['role'] === 'owner' || item['role'] === 'admin' || item['role'] === 'member');
  });
}

export function isTodayResponse(value: unknown, expected: TodaySectionId): value is TodayResponse {
  const candidate = record(value);
  if (candidate === undefined || candidate['section'] !== expected
    || typeof candidate['updatedAt'] !== 'string' || !Array.isArray(candidate['items'])
    || !(candidate['attentionIncomplete'] === undefined || typeof candidate['attentionIncomplete'] === 'boolean')
    || !(candidate['attentionScanned'] === undefined || Number.isInteger(candidate['attentionScanned']) && Number(candidate['attentionScanned']) >= 0)
    || (candidate['attentionIncomplete'] === true && candidate['attentionScanned'] === undefined)
    || !(candidate['propertyDraftsUnavailable'] === undefined || typeof candidate['propertyDraftsUnavailable'] === 'boolean')
    || !(candidate['drafts'] === undefined || Array.isArray(candidate['drafts']) && candidate['drafts'].every(value => {
      const draft = record(value);
      return draft !== undefined && typeof draft['id'] === 'string' && typeof draft['kind'] === 'string'
        && (draft['resourceId'] === null || typeof draft['resourceId'] === 'string') && typeof draft['updatedAt'] === 'number';
    }))) return false;
  return candidate['items'].every(value => {
    const item = record(value);
    if (!item) return false;
    if (expected === 'attention') return typeof item['propertyId'] === 'string'
      && typeof item['address'] === 'string' && typeof item['action'] === 'string'
      && (item['stage'] === 'details' || item['stage'] === 'assets' || item['stage'] === 'campaign');
    if (expected === 'work') return typeof item['id'] === 'string' && typeof item['title'] === 'string'
      && typeof item['updatedAt'] === 'number' && Array.isArray(item['files'])
      && item['files'].every(value => {
        const file = record(value);
        return file !== undefined && typeof file['id'] === 'string' && typeof file['filename'] === 'string';
      });
    const delivery = record(item['lastDelivery']);
    return typeof item['id'] === 'string' && typeof item['title'] === 'string'
      && typeof item['timezone'] === 'string' && typeof item['running'] === 'boolean'
      && (item['scheduledAt'] === undefined || typeof item['scheduledAt'] === 'string')
      && (item['lastDelivery'] === undefined || delivery !== undefined
        && typeof delivery['deliveredAt'] === 'string'
        && (delivery['targetSessionId'] === undefined || typeof delivery['targetSessionId'] === 'string'));
  });
}
