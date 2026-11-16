import type { OfficeClient } from './office-client.js';

const maximumManifestBytes = 8 * 1024 * 1024;
const maximumEntryBytes = 128 * 1024;
const sha256 = /^[a-f0-9]{64}$/u;
const sourceId = /^[1-9][0-9]{0,31}$/u;
const sourceUrl = /^https:\/\/coonan\.com\/property\/[a-zA-Z0-9%._-]+\/$/u;
const isoDateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;
const recentSource = 'https://coonan.com/recent-transactions/';
const availableSources = new Set([
  'https://coonan.com/property-listings/residential/residential-for-sale/',
  'https://coonan.com/property-listings/',
]);

type JsonRecord = Record<string, unknown>;
export type CatalogueManifestAction = 'sync' | 'replace';

export interface CatalogueManifestReview {
  readonly action: CatalogueManifestAction;
  readonly filename: string;
  readonly source: string;
  readonly capturedAt: string;
  readonly snapshotSha256: string;
  readonly properties: number;
  readonly recentProfile?: 'cards' | 'details';
  readonly detailedProperties?: number;
  readonly input: JsonRecord;
  readonly expectedPreviousSnapshotSha256?: string;
  readonly expectedPreviousProperties?: number;
  readonly maximumRemovedProperties?: number;
}

export interface CatalogueManifestReceipt {
  readonly properties: number;
  readonly ber: number;
  readonly snapshotSha256: string;
  readonly reused: boolean;
}

const object = (value: unknown): JsonRecord | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as JsonRecord
    : undefined;

function hasOnlyKeys(value: JsonRecord, keys: readonly string[]): boolean {
  const expected = new Set(keys);
  return Object.keys(value).length === expected.size
    && Object.keys(value).every(key => expected.has(key));
}

function integer(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= maximum;
}

function invalid(message: string): never {
  throw new Error(message);
}

function validateEntries(entries: unknown, maximum: number, recent: boolean): asserts entries is JsonRecord[] {
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > maximum) {
    invalid(`The manifest must contain between 1 and ${String(maximum)} properties.`);
  }
  const ids = new Set<string>(), urls = new Set<string>();
  for (const value of entries) {
    const entry = object(value);
    if (!entry || !hasOnlyKeys(entry, ['sourceId', 'sourceUrl', 'property', 'ber'])
      || typeof entry['sourceId'] !== 'string' || !sourceId.test(entry['sourceId'])
      || typeof entry['sourceUrl'] !== 'string' || !sourceUrl.test(entry['sourceUrl'])
      || !object(entry['property']) || recent && entry['ber'] !== null
      || !recent && entry['ber'] !== null && !object(entry['ber'])) {
      invalid('The manifest contains an invalid property entry.');
    }
    if (ids.has(entry['sourceId']) || urls.has(entry['sourceUrl'])) {
      invalid('The manifest contains a duplicate property identifier or URL.');
    }
    if (new TextEncoder().encode(JSON.stringify(entry)).byteLength > maximumEntryBytes) {
      invalid('A property entry exceeds the 128 KB limit.');
    }
    ids.add(entry['sourceId']);
    urls.add(entry['sourceUrl']);
  }
}

export function parseCatalogueManifest(text: string, filename = 'manifest.json'): CatalogueManifestReview {
  if (new TextEncoder().encode(text).byteLength > maximumManifestBytes) {
    invalid('The catalogue manifest exceeds the 8 MB limit.');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text) as unknown; }
  catch { invalid('The selected file is not valid JSON.'); }
  const input = object(parsed);
  if (!input || input['version'] !== 1 || typeof input['source'] !== 'string'
    || typeof input['snapshotSha256'] !== 'string' || !sha256.test(input['snapshotSha256'])
    || typeof input['capturedAt'] !== 'string' || !isoDateTime.test(input['capturedAt'])
    || !Number.isFinite(Date.parse(input['capturedAt']))) {
    invalid('The selected file is not a recognised catalogue manifest.');
  }
  if (input['profile'] === 'recent_transactions_card_v1' || input['profile'] === 'recent_transactions_detail_v1') {
    const expectedKeys = input['profile'] === 'recent_transactions_detail_v1'
      ? ['version', 'profile', 'source', 'snapshotSha256', 'capturedAt', 'entries', 'detailEvidenceGaps']
      : ['version', 'profile', 'source', 'snapshotSha256', 'capturedAt', 'entries'];
    if (!hasOnlyKeys(input, expectedKeys)
      || input['source'] !== recentSource) {
      invalid('The selected file is not a valid recent-transactions manifest.');
    }
    validateEntries(input['entries'], 500, true);
    const detailedIds = new Set(input['entries'].flatMap(entry => {
      const claims = object(object(entry['property'])?.['materialClaims']);
      const projection = object(object(claims?.['publishedDetailProjection'])?.['value']);
      return typeof projection?.['description'] === 'string' && projection['description'].trim() !== ''
        ? [String(entry['sourceId'])] : [];
    }));
    if (input['profile'] === 'recent_transactions_detail_v1') {
      if (!Array.isArray(input['detailEvidenceGaps'])
        || input['detailEvidenceGaps'].some(value => {
          const gap = object(value);
          return !gap || !hasOnlyKeys(gap, ['sourceId', 'sourceHtmlSha256', 'reason'])
            || typeof gap['sourceId'] !== 'string' || !sourceId.test(gap['sourceId'])
            || typeof gap['sourceHtmlSha256'] !== 'string' || !sha256.test(gap['sourceHtmlSha256'])
            || typeof gap['reason'] !== 'string' || gap['reason'].length < 1 || gap['reason'].length > 500;
        })) invalid('The detailed manifest contains an invalid source evidence gap.');
      const gapIds = new Set(input['detailEvidenceGaps'].flatMap(value => {
        const source = object(value)?.['sourceId'];
        return typeof source === 'string' ? [source] : [];
      }));
      const entryIds = new Set(input['entries'].map(entry => String(entry['sourceId'])));
      if (gapIds.size !== input['detailEvidenceGaps'].length || [...gapIds].some(id => !entryIds.has(id) || detailedIds.has(id))
        || detailedIds.size + gapIds.size !== input['entries'].length) {
        invalid('Every card-only detail entry must have one exact source evidence gap.');
      }
    }
    const detailedProperties = detailedIds.size;
    return { action: 'sync', filename, source: input['source'], capturedAt: input['capturedAt'],
      snapshotSha256: input['snapshotSha256'], properties: input['entries'].length, input,
      recentProfile: input['profile'] === 'recent_transactions_detail_v1' ? 'details' : 'cards',
      detailedProperties };
  }
  if (!hasOnlyKeys(input, ['version', 'source', 'snapshotSha256', 'capturedAt', 'entries',
    'expectedPreviousSnapshotSha256', 'expectedPreviousProperties', 'maximumRemovedProperties'])
    || !availableSources.has(input['source'])
    || typeof input['expectedPreviousSnapshotSha256'] !== 'string'
    || !sha256.test(input['expectedPreviousSnapshotSha256'])
    || !integer(input['expectedPreviousProperties'], 1, 200)
    || !integer(input['maximumRemovedProperties'], 0, 10)) {
    invalid('The selected file is not a valid guarded replacement manifest.');
  }
  validateEntries(input['entries'], 200, false);
  return { action: 'replace', filename, source: input['source'], capturedAt: input['capturedAt'],
    snapshotSha256: input['snapshotSha256'], properties: input['entries'].length, input,
    expectedPreviousSnapshotSha256: input['expectedPreviousSnapshotSha256'],
    expectedPreviousProperties: input['expectedPreviousProperties'],
    maximumRemovedProperties: input['maximumRemovedProperties'] };
}

export async function reviewCatalogueManifest(file: File): Promise<CatalogueManifestReview> {
  if (file.size > maximumManifestBytes) invalid('The catalogue manifest exceeds the 8 MB limit.');
  return parseCatalogueManifest(await file.text(), file.name);
}

export async function applyCatalogueManifest(
  client: OfficeClient,
  review: CatalogueManifestReview,
): Promise<CatalogueManifestReceipt> {
  const response = object(await client.request<unknown>(
    `/api/crm/catalogue-manifests/${review.action}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: review.input }) },
  ));
  const result = object(response?.['result']);
  if (!result || !hasOnlyKeys(result, ['properties', 'ber', 'snapshotSha256', 'reused'])
    || !integer(result['properties'], 1, 500) || !integer(result['ber'], 0, 500)
    || result['snapshotSha256'] !== review.snapshotSha256 || typeof result['reused'] !== 'boolean') {
    throw new Error('The CRM returned an invalid catalogue receipt.');
  }
  return { properties: result['properties'], ber: result['ber'],
    snapshotSha256: result['snapshotSha256'], reused: result['reused'] };
}
