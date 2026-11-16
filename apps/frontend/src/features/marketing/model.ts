import type { CampaignContent, CreateMarketingPropertyInput, EstateCampaign, FactSuggestion, MarketingProperty } from '../../adapters/marketing-client.js';
import { decodeEntityRouteSegment } from '../../contracts/entity-route.js';

export type FactInputType = 'text' | 'date' | 'boolean';
export interface FactRow extends FactSuggestion {
  readonly key: string;
  readonly label: string;
  readonly inputType: FactInputType;
  readonly value: unknown;
  readonly alternatives: readonly FactSuggestion[];
  readonly required: boolean;
}

const labels: Readonly<Record<string, string>> = {
  address: 'Address', eircode: 'Eircode', propertyType: 'Property type', bedrooms: 'Bedrooms', bathrooms: 'Bathrooms',
  floorArea: 'Floor area', price: 'Price', priceQualifier: 'Price qualifier', rentPeriod: 'Rent period', furnishing: 'Furnishing',
  availability: 'Availability', berRating: 'BER rating', berNumber: 'BER number', berEpi: 'Energy performance', berIssueDate: 'BER issue date',
  berExempt: 'BER exempt', berExemptionReason: 'BER exemption reason',
};
const base: readonly [string, FactInputType][] = [
  ['propertyType', 'text'], ['floorArea', 'text'], ['berRating', 'text'], ['berNumber', 'text'], ['berIssueDate', 'date'],
  ['berEpi', 'text'], ['berExempt', 'boolean'], ['berExemptionReason', 'text'],
];
const letting: readonly [string, FactInputType][] = [['rentPeriod', 'text'], ['furnishing', 'text'], ['availability', 'date']];
const record = (value: unknown): Record<string, unknown> | undefined => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const title = (key: string) => labels[key] ?? key.replace(/([a-z])([A-Z])/gu, '$1 $2').replace(/^./u, character => character.toUpperCase());
export const factValuePresent = (value: unknown): boolean => value !== '' && value !== null && value !== undefined;
export type MarketingGenerationPrerequisite = 'facts' | 'brand';
export function marketingGenerationPrerequisite(factsStatus: MarketingProperty['factsStatus'], brandActive: boolean): MarketingGenerationPrerequisite | undefined {
  if (factsStatus !== 'confirmed') return 'facts';
  return brandActive ? undefined : 'brand';
}
export function booleanFactInputValue(value: unknown): '' | 'true' | 'false' {
  if (value === true || typeof value === 'string' && value.trim().toLowerCase() === 'true') return 'true';
  if (value === false || typeof value === 'string' && value.trim().toLowerCase() === 'false') return 'false';
  return '';
}

const propertyRoute = /^#properties\/([^/]+)\/([^/]+)(?:(?:\/(overview|work|documents|marketing|activity)(?:\/(sources|facts|campaign|video))?)|(?:\/instructions\/([^/]+)(?:\/(overview|work|documents|marketing|activity))?))?$/u;

function marketingRoute(hash: string): { readonly propertyId: string; readonly stage?: string; readonly tab?: MarketingTab } | undefined {
  const match = propertyRoute.exec(hash);
  if (!match) return undefined;
  const organisationId = decodeEntityRouteSegment(match[1] ?? '');
  const propertyId = decodeEntityRouteSegment(match[2] ?? '');
  const instructionId = match[5] === undefined ? undefined : decodeEntityRouteSegment(match[5]);
  if (!organisationId || !propertyId || match[5] !== undefined && !instructionId) return undefined;
  const stage = match[3] ?? match[6];
  const tab = match[4] as MarketingTab | undefined;
  return { propertyId, ...(stage ? { stage } : {}), ...(tab ? { tab } : {}) };
}

export function marketingPropertyId(hash: string): string | undefined {
  return marketingRoute(hash)?.propertyId;
}

export type MarketingTab = 'sources' | 'facts' | 'campaign' | 'video';
export function marketingPropertyTab(hash: string): MarketingTab {
  const route = marketingRoute(hash);
  if (route?.tab) return route.tab;
  const stage = route?.stage;
  if (stage === 'overview') return 'facts';
  if (stage === 'marketing' || stage === 'activity') return 'campaign';
  return 'sources';
}

export function buildFactRows(property: MarketingProperty): readonly FactRow[] {
  const required = new Set(property.workflow?.requiredFactKeys ?? []), definitions = [...base, ...(property.marketingType === 'letting' ? letting : [])];
  const rows = new Map<string, { source: FactSuggestion; inputType: FactInputType }>();
  for (const [key, raw] of Object.entries(property.facts)) {
    const item = record(raw);
    rows.set(key, { source: { field: key, value: item?.['value'] ?? raw, ...(typeof item?.['status'] === 'string' ? { status: item['status'] } : {}), ...(typeof item?.['sourceAssetId'] === 'string' ? { sourceAssetId: item['sourceAssetId'] } : {}), ...(typeof item?.['sourceText'] === 'string' ? { sourceText: item['sourceText'] } : {}), ...(typeof item?.['page'] === 'number' ? { page: item['page'] } : {}) }, inputType: definitions.find(([name]) => name === key)?.[1] ?? 'text' });
  }
  for (const proposal of property.factSuggestions) {
    const current = rows.get(proposal.field);
    if (!current || !factValuePresent(current.source.value)) rows.set(proposal.field, { source: proposal, inputType: definitions.find(([name]) => name === proposal.field)?.[1] ?? 'text' });
  }
  for (const [key, inputType] of definitions) if (!rows.has(key)) rows.set(key, { source: { field: key, value: '' }, inputType });
  return [...rows.entries()].map(([key, entry]) => ({ ...entry.source, key, field: key, label: title(key), inputType: entry.inputType, alternatives: property.factSuggestions.filter(proposal => proposal.field === key && String(proposal.value) !== String(entry.source.value)), required: required.has(key) }));
}

export function confirmedFacts(rows: readonly FactRow[], values: Readonly<Record<string, unknown>>, reviewed: ReadonlySet<string>): Readonly<Record<string, unknown>> {
  const supplied = rows.flatMap(row => {
    const raw = values[row.key];
    if (row.inputType !== 'boolean') return factValuePresent(raw) ? [{ row, value: raw }] : [];
    const normalised = booleanFactInputValue(raw);
    return normalised === '' ? [] : [{ row, value: normalised === 'true' }];
  });
  if (supplied.some(({ row }) => !reviewed.has(row.key))) throw new Error('Review and confirm every supplied detail before saving.');
  return Object.fromEntries(supplied.map(({ row, value }) => {
    const matching = [row, ...row.alternatives].filter(candidate => row.inputType === 'boolean'
      ? booleanFactInputValue(candidate.value) === (value ? 'true' : 'false')
      : String(candidate.value) === String(value));
    const source = matching.length === 1 ? matching[0] : undefined;
    const metadata: Record<string, unknown> = { value, status: 'confirmed' };
    if (source?.sourceAssetId) metadata['sourceAssetId'] = source.sourceAssetId;
    if (source?.sourceText) metadata['sourceText'] = source.sourceText;
    if (source?.page !== undefined) metadata['page'] = source.page;
    if (source?.voiceSource) metadata['voiceSource'] = source.voiceSource;
    return [row.key, metadata];
  }));
}

export function reconcilePhotoOrder(photoIds: readonly string[], saved: readonly string[]): readonly string[] {
  const available = new Set(photoIds), result = saved.filter((id, index) => available.has(id) && saved.indexOf(id) === index);
  for (const id of photoIds) if (!result.includes(id)) result.push(id);
  return result;
}

export const isActiveJob = (status: string): boolean => status === 'queued' || status === 'retry' || status === 'running';

const sameOrdered = <T>(left: readonly T[], right: readonly T[]): boolean => left.length === right.length && left.every((value, index) => value === right[index]);
const sameContent = (left: CampaignContent, right: CampaignContent): boolean => left.headline === right.headline
  && left.description === right.description && left.approvalEmail === right.approvalEmail
  && sameOrdered(left.features, right.features) && sameOrdered(left.socialCaptions, right.socialCaptions);

export function campaignEditorMatchesSaved(campaign: EstateCampaign, editor: {
  readonly assetIds: ReadonlySet<string>;
  readonly content: CampaignContent;
  readonly photoOrder: readonly string[];
  readonly crops: Readonly<Record<string, 'centre' | 'top' | 'bottom' | 'left' | 'right'>>;
}): boolean {
  if (editor.assetIds.size !== campaign.assetIds.length || campaign.assetIds.some(id => !editor.assetIds.has(id))) return false;
  if (!sameContent(editor.content, campaign.content) || !sameOrdered(editor.photoOrder, campaign.photoOrder)) return false;
  const cropIds = new Set([...Object.keys(campaign.crops), ...Object.keys(editor.crops), ...campaign.photoOrder, ...editor.photoOrder]);
  return [...cropIds].every(id => (campaign.crops[id] ?? 'centre') === (editor.crops[id] ?? 'centre'));
}

export function propertyCreateSubmissionFingerprint(input: CreateMarketingPropertyInput, assetIds: readonly string[], voiceDraftId?: string): string {
  return JSON.stringify({ input, assetIds: [...assetIds].sort(), voiceDraftId: voiceDraftId ?? null });
}
