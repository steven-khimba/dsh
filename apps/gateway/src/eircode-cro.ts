import { boundedJson, sha256Hex } from './security.js';

const croSearchEndpoint = 'https://opendata.cro.ie/api/3/action/datastore_search';
const croResourceId = '3fef41bc-b8f4-4b10-8434-ce51c29b1bba';
const croDatasetUrl = `https://data.gov.ie/dataset/companies/resource/${croResourceId}`;
const croFields = [
  'company_num',
  'company_address_1',
  'company_address_2',
  'company_address_3',
  'company_address_4',
  'eircode',
] as const;
const pageSize = 100;
const maximumRecords = 1_600;
const maximumResponseBytes = 128 * 1024;
const upstreamTimeoutMs = 8_000;

type MatchedCroEircode = {
  outcome: 'matched';
  address: string;
  companyNumbers: number[];
  sourceUrl: string;
  version: string;
};

export type CroEircodeResult = MatchedCroEircode
  | { outcome: 'ambiguous'; sourceUrl: string; candidates: { address: string; company_number: number }[] }
  | { outcome: 'no_match' | 'unavailable' | 'too_many' };

type CroRecord = {
  companyNumber: number;
  address: string;
  components: string[];
};

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function compactEircode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const compact = value.replace(/\s/gu, '').toUpperCase();
  return /^(?:[A-Z]\d{2}|D6W)[A-Z0-9]{4}$/u.test(compact) ? compact : undefined;
}

function canonicalComponent(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toUpperCase()
    .replace(/[.'’]/gu, '')
    .replace(/&/gu, ' AND ')
    .replace(/[^A-Z0-9 -]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function addressComponents(values: string[]): { display: string; canonical: string[] } | undefined {
  const display: string[] = [];
  const canonical: string[] = [];
  for (const value of values) {
    if (value.length > 500 || [...value].some(character => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })) return undefined;
    for (const rawPart of value.split(',')) {
      const part = rawPart.replace(/\s+/gu, ' ').trim();
      if (!part) continue;
      const county = /^(.+?)\s+CO(?:UNTY)?\.?\s+(.+)$/iu.exec(part);
      const expanded = county ? [county[1]!, county[2]!] : [part];
      for (const item of expanded) {
        const shown = item.replace(/\s+/gu, ' ').trim();
        const normalised = canonicalComponent(shown);
        if (!normalised || canonical.includes(normalised)) continue;
        display.push(shown);
        canonical.push(normalised);
      }
    }
  }
  return canonical.length > 0 && canonical.length <= 20
    ? { display: display.join(', '), canonical }
    : undefined;
}

function parseCompanyNumber(value: unknown): number | undefined {
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : Number.NaN;
  return Number.isSafeInteger(numeric) && numeric > 0 && numeric <= 99_999_999 ? numeric : undefined;
}

function parseRow(value: unknown, expectedEircode: string): CroRecord | undefined {
  const row = recordOf(value);
  if (!row || Object.keys(row).length !== croFields.length
    || Object.keys(row).some(key => !(croFields as readonly string[]).includes(key))) return undefined;
  const eircode = compactEircode(row.eircode);
  const companyNumber = parseCompanyNumber(row.company_num);
  if (eircode !== expectedEircode || companyNumber === undefined) return undefined;
  const addressValues: string[] = [];
  for (const field of croFields.slice(1, 5)) {
    const value = row[field];
    if (value === null) continue;
    if (typeof value !== 'string') return undefined;
    addressValues.push(value);
  }
  const address = addressComponents(addressValues);
  return address ? { companyNumber, address: address.display, components: address.canonical } : undefined;
}

function isSubsequence(shorter: string[], longer: string[]): boolean {
  let offset = 0;
  for (const component of longer) {
    if (component === shorter[offset]) offset += 1;
  }
  return offset === shorter.length;
}

function orderByAddressDetail(records: CroRecord[]): CroRecord[] {
  return records.sort((left, right) =>
    right.components.length - left.components.length
    || right.components.join(' ').length - left.components.join(' ').length
    || left.components.join('\u0000').localeCompare(right.components.join('\u0000'))
    || left.address.localeCompare(right.address)
    || left.companyNumber - right.companyNumber);
}

function eircodeVariants(eircode: string): string[] {
  const compact = [...eircode].reduce((prefixes, character) => {
    const lower = character.toLowerCase();
    return prefixes.flatMap(prefix => lower === character
      ? [prefix + character] : [prefix + character, prefix + lower]);
  }, ['']);
  return compact.flatMap(value => [value, `${value.slice(0, 3)} ${value.slice(3)}`]);
}

function croUrl(eircode: string): URL {
  const url = new URL(croSearchEndpoint);
  url.searchParams.set('resource_id', croResourceId);
  url.searchParams.set('filters', JSON.stringify({ eircode: eircodeVariants(eircode) }));
  url.searchParams.set('fields', croFields.join(','));
  url.searchParams.set('sort', 'company_num asc');
  url.searchParams.set('limit', String(pageSize));
  return url;
}

async function readCroPage(url: URL, signal: AbortSignal, fetcher: typeof fetch) {
  const response = await fetcher(url, {
    headers: { accept: 'application/json' }, redirect: 'manual', signal,
  });
  if (!response.ok || response.redirected) {
    await response.body?.cancel();
    throw new Error('CRO request failed');
  }
  const envelope = recordOf(await boundedJson(response, maximumResponseBytes));
  const result = recordOf(envelope?.result);
  if (envelope?.success !== true || !result || result.resource_id !== croResourceId
    || !Array.isArray(result.records) || typeof result.total !== 'number'
    || !Number.isSafeInteger(result.total) || result.total < 0 || result.total_was_estimated === true) {
    throw new Error('Invalid CRO page');
  }
  return { total: result.total, rows: result.records as unknown[] };
}

export async function searchCroEircode(
  eircode: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<CroEircodeResult> {
  const expectedEircode = compactEircode(eircode);
  if (!expectedEircode || expectedEircode !== eircode) return { outcome: 'unavailable' };
  const url = croUrl(expectedEircode);
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(upstreamTimeoutMs)]);
  try {
    const records: CroRecord[] = [];
    const companyIds = new Set<number>();
    let total: number | undefined;
    do {
      requestSignal.throwIfAborted();
      const pageUrl = new URL(url);
      pageUrl.searchParams.set('offset', String(records.length));
      const page = await readCroPage(pageUrl, requestSignal, fetcher);
      requestSignal.throwIfAborted();
      total ??= page.total;
      if (total > maximumRecords) return { outcome: 'too_many' };
      if (page.total !== total || page.rows.length !== Math.min(pageSize, total - records.length)) {
        return { outcome: 'unavailable' };
      }
      for (const row of page.rows) {
        const record = parseRow(row, expectedEircode);
        if (!record || companyIds.has(record.companyNumber)) return { outcome: 'unavailable' };
        companyIds.add(record.companyNumber);
        records.push(record);
      }
    } while (records.length < total);

    if (!records.length) return { outcome: 'no_match' };
    const sourceUrl = url.href.length <= 2_000 ? url.href : croDatasetUrl;
    const ordered = orderByAddressDetail(records);
    // In descending length order, adjacent subsequences imply compatibility across the entire chain.
    for (let index = 1; index < ordered.length; index += 1) {
      const previous = ordered[index - 1]!;
      const current = ordered[index]!;
      if (!isSubsequence(current.components, previous.components)) {
        return { outcome: 'ambiguous', sourceUrl, candidates: [previous, current].map(record => ({
          address: record.address, company_number: record.companyNumber,
        })) };
      }
    }
    const companyNumbers = [...companyIds].sort((a, b) => a - b);
    const evidence = records.map(record => `${record.companyNumber}:${record.components.join('|')}`).sort();
    const version = await sha256Hex(new TextEncoder().encode(JSON.stringify({ eircode: expectedEircode, evidence })));
    requestSignal.throwIfAborted();
    return { outcome: 'matched', address: ordered[0]!.address, companyNumbers, sourceUrl, version };
  } catch {
    signal.throwIfAborted();
    return { outcome: 'unavailable' };
  }
}
