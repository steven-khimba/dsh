import { z } from 'zod';
import { boundedBody, sha256Hex } from './security.js';
import { cacheEircodeAddress, readCachedEircodeAddress } from './eircode-address-cache.js';
import {
  parsePriceRegisterSnapshot, priceRegisterEircodeShardKey, priceRegisterShardKey, propertyPriceRegisterCounties, propertyPriceRegisterCsvHeader,
  propertyPriceRegisterEircodeIndexHeader, propertyPriceRegisterManifestKey, propertyPriceRegisterSourceUrl,
  type PriceRegisterSnapshotManifest,
} from './property-price-register-snapshot.js';

const counties = z.enum(propertyPriceRegisterCounties);
const eircodePattern = /\b([a-z]\d{2}|d6w)\s*([a-z0-9]{4})\b/iu;
const eircodeSearch = z.strictObject({ eircode: z.string().trim().regex(/^(?:[A-Za-z]\d{2}|[Dd]6[Ww]) ?[A-Za-z0-9]{4}$/u) });
const searchSchema = z.union([
  eircodeSearch,
  z.strictObject({
    locality: z.string().trim().min(2).max(80),
    county: counties,
    valuation_date: z.iso.date().refine(value => value >= '2010-01-01'),
  }),
]);
const checkSchema = z.strictObject({
  county: counties,
  valuation_date: z.iso.date(),
  candidates: z.array(z.strictObject({
    address: z.string().trim().min(5).max(250),
    eircode: z.string().trim().regex(/^(?:[A-Z]\d{2}|D6W) ?[A-Z0-9]{4}$/iu).optional(),
    sale_date: z.iso.date().refine(value => value >= '2010-01-01'),
    price_eur: z.number().positive().max(1_000_000_000),
  })).min(1).max(6),
}).refine(input => input.candidates.every(candidate => candidate.sale_date <= input.valuation_date));

type Check = z.infer<typeof checkSchema>;
type Candidate = Check['candidates'][number];
type SnapshotBucket = Pick<R2Bucket, 'get'>;
type IndexedSnapshot = Extract<PriceRegisterSnapshotManifest, { version: 2 }>;
type AddressDatabase = Pick<D1Database, 'prepare'>;
type Coordinates = { latitude: number; longitude: number; source: string };
const registerSource = 'property_price_register';

async function readManifest(files: SnapshotBucket) {
  const object = await files.get(propertyPriceRegisterManifestKey);
  return object ? parsePriceRegisterSnapshot(object.body) : null;
}

function normaliseAddress(address: string, county: Check['county']): string {
  return address
    .replace(eircodePattern, '')
    .normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/['’]/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    .replace(new RegExp(`\\s+(?:(?:co|county) )?${county.toLowerCase()}(?: ireland)?$|\\s+ireland$`, 'u'), '')
    .replace(/\brd\b/gu, 'road').replace(/\bst\b\s*$/gu, 'street');
}

function normaliseEircode(value: string): string | undefined {
  return value.match(eircodePattern)?.[0].replace(/\s/gu, '').toUpperCase();
}

function containsLocality(address: string, locality: string): boolean {
  return address === locality || address.startsWith(`${locality} `)
    || address.endsWith(` ${locality}`) || address.includes(` ${locality} `);
}

function sourceDate(date: string): string {
  const [year, month, day] = date.split('-');
  return `${day}/${month}/${year}`;
}

function yesNo(value: string): boolean | null {
  return value === 'Yes' ? true : value === 'No' ? false : null;
}

function registerRow(line: string, row: number) {
  // The PSRA download writes data as one quoted CSV record per line.
  if (!/^(?:"(?:[^"]|"")*",){8}"(?:[^"]|"")*"$/u.test(line)) throw new Error('Unexpected register row');
  const fields = [...line.matchAll(/"((?:[^"]|"")*)"/gu)].map(match => match[1]!.replaceAll('""', '"'));
  const [date, address, county, eircode, price, marketFlag, vatFlag, description, size] = fields;
  if (!date || !address || !county || !price || !/^€\d{1,3}(?:,\d{3})*\.\d{2}$/u.test(price)) throw new Error('Invalid register row');
  const [day, month, year] = date.split('/');
  return {
    row, address, county, eircode: normaliseEircode(eircode ?? '') ?? null,
    sale_date: `${year}-${month}-${day}`, price_eur: Number(price.replace(/[€,]/gu, '')),
    not_full_market_price: yesNo(marketFlag ?? ''), vat_exclusive: yesNo(vatFlag ?? ''),
    description: description || null, size_description: size || null,
  };
}

type Sale = ReturnType<typeof registerRow>;
type SearchSale = Sale & { shard: string };
const cachedSalesSchema = z.array(z.strictObject({
  row: z.number().int().positive(),
  address: z.string().min(1),
  county: counties,
  eircode: z.string(),
  sale_date: z.iso.date(),
  price_eur: z.number().nonnegative(),
  not_full_market_price: z.boolean().nullable(),
  vat_exclusive: z.boolean().nullable(),
  description: z.string().nullable(),
  size_description: z.string().nullable(),
  shard: z.string(),
})).min(1).max(6);
const storedEircodeDetails = z.object({ sales: cachedSalesSchema, coordinateSource: z.string().trim().min(1).max(500).optional() });

function snapshotProvenance(manifest: PriceRegisterSnapshotManifest) {
  return {
    id: manifest.snapshotId,
    imported_at: manifest.refreshedAt,
    checked_at: manifest.checkedAt ?? manifest.refreshedAt,
    source_updated_on: manifest.sourceLastModified ? new Date(manifest.sourceLastModified).toISOString().slice(0, 10) : null,
  };
}

async function readSalesShard(
  metadata: PriceRegisterSnapshotManifest['shards'][string],
  expectedKey: string,
  files: SnapshotBucket,
  signal: AbortSignal,
) {
  if (metadata.key !== expectedKey) throw new Error('Unexpected register shard key');
  const object = await files.get(metadata.key);
  if (!object || object.size !== metadata.bytes || signal.aborted) {
    await object?.body.cancel();
    throw new Error('Register shard unavailable');
  }
  const bytes = await boundedBody(new Response(object.body), metadata.bytes);
  if (bytes.length !== metadata.bytes || await sha256Hex(bytes) !== metadata.sha256) throw new Error('Register shard checksum mismatch');
  const lines = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes).trimEnd().split(/\r?\n/u);
  if (lines[0] !== propertyPriceRegisterCsvHeader || lines.length !== metadata.records + 1) throw new Error('Unexpected register shard format');
  return lines.slice(1).map((line, index) => registerRow(line, index + 1));
}

async function readEircodeIndex(
  metadata: PriceRegisterSnapshotManifest['shards'][string],
  expectedKey: string,
  files: SnapshotBucket,
  signal: AbortSignal,
) {
  if (metadata.key !== expectedKey) throw new Error('Unexpected register Eircode index key');
  const object = await files.get(metadata.key);
  if (!object || object.size !== metadata.bytes || signal.aborted) {
    await object?.body.cancel();
    throw new Error('Register Eircode index unavailable');
  }
  const bytes = await boundedBody(new Response(object.body), metadata.bytes);
  if (bytes.length !== metadata.bytes || await sha256Hex(bytes) !== metadata.sha256) throw new Error('Register Eircode index checksum mismatch');
  const lines = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes).trimEnd().split('\n');
  if (lines[0] !== propertyPriceRegisterEircodeIndexHeader || lines.length !== metadata.records + 1) {
    throw new Error('Unexpected register Eircode index format');
  }
  return lines.slice(1).map(line => {
    const [eircode, year, county, record] = line.split(',');
    if (!eircode || !/^20\d{2}$/u.test(year ?? '') || !county || !/^\d+$/u.test(record ?? '')) {
      throw new Error('Invalid register Eircode index row');
    }
    return { eircode, year: year!, county: counties.parse(county), record: Number(record) };
  });
}

function searchResponse(
  manifest: PriceRegisterSnapshotManifest | null,
  query: z.infer<typeof searchSchema>,
  outcome: 'matched' | 'ambiguous' | 'no_match' | 'unavailable',
  sales: SearchSale[],
  coordinates?: Coordinates,
) {
  return {
    outcome, query, accessed_date: new Date().toISOString().slice(0, 10),
    source_url: manifest?.sourceUrl ?? propertyPriceRegisterSourceUrl,
    snapshot: manifest ? snapshotProvenance(manifest) : null,
    sales,
    ...(coordinates ? { coordinates } : {}),
  };
}

function ambiguousAddress(sales: SearchSale[]): boolean {
  return new Set(sales.map(sale => `${sale.county}/${normaliseAddress(sale.address, counties.parse(sale.county))}`)).size > 1;
}

async function cachedEircodeSales(db: AddressDatabase, eircode: string, manifest: IndexedSnapshot) {
  try {
    const record = await readCachedEircodeAddress(db, eircode, registerSource, manifest.snapshotId);
    if (!record) return null;
    const details = storedEircodeDetails.parse(JSON.parse(record.details_json));
    const { sales } = details;
    const valid = sales.every(sale => sale.eircode === eircode
      && sale.shard === `${sale.sale_date.slice(0, 4)}/${sale.county}`
      && sale.row <= (manifest.shards[sale.shard]?.records ?? 0));
    if (!valid || ambiguousAddress(sales)) return null;
    const coordinates = record.latitude !== null && record.longitude !== null && details.coordinateSource
      ? { latitude: record.latitude, longitude: record.longitude, source: details.coordinateSource }
      : undefined;
    return { sales, coordinates };
  } catch {
    return null;
  }
}

async function searchExactEircode(query: z.infer<typeof eircodeSearch>, manifest: IndexedSnapshot, files: SnapshotBucket, signal: AbortSignal, db?: AddressDatabase) {
  const eircode = normaliseEircode(query.eircode)!;
  const routingKey = eircode.slice(0, 3);
  const metadata = manifest.eircodeShards[routingKey];
  if (!metadata) return searchResponse(manifest, query, 'no_match', []);
  const cached = db && await cachedEircodeSales(db, eircode, manifest);
  signal.throwIfAborted();
  if (cached) return searchResponse(manifest, query, 'matched', cached.sales, cached.coordinates);

  const sales: SearchSale[] = [];
  const index = await readEircodeIndex(metadata, priceRegisterEircodeShardKey(manifest.snapshotId, routingKey), files, signal);
  for (const reference of index.filter(item => item.eircode === eircode)) {
    const shard = `${reference.year}/${reference.county}`;
    const shardMetadata = manifest.shards[shard];
    if (!shardMetadata) throw new Error('Register Eircode index references a missing shard');
    const rows = await readSalesShard(shardMetadata, priceRegisterShardKey(manifest.snapshotId, reference.year, reference.county), files, signal);
    const sale = rows[reference.record - 1];
    if (!sale || sale.eircode !== eircode) throw new Error('Register Eircode index references an invalid record');
    sales.push({ ...sale, shard });
  }
  signal.throwIfAborted();
  if (!sales.length) return searchResponse(manifest, query, 'no_match', []);
  sales.sort((left, right) => right.sale_date.localeCompare(left.sale_date));
  const selected = sales.slice(0, 6);
  if (ambiguousAddress(sales)) return searchResponse(manifest, query, 'ambiguous', selected);
  if (db) {
    const match = selected[0]!;
    // The register does not publish coordinates.
    await cacheEircodeAddress(db, {
      eircode, address: match.address, county: match.county, latitude: null, longitude: null,
      source: registerSource, source_url: manifest.sourceUrl, source_version: manifest.snapshotId,
      source_record_reference: `${match.shard}:${match.row}`, source_published_at: manifest.refreshedAt,
      details: { sales: selected },
    }).catch(() => undefined);
  }
  signal.throwIfAborted();
  return searchResponse(manifest, query, 'matched', selected);
}

/** Search the verified local snapshot before using public web search. */
export async function searchPropertyPriceRegister(input: unknown, files: SnapshotBucket, signal: AbortSignal, db?: AddressDatabase) {
  const query = searchSchema.parse(input);
  const manifest = await readManifest(files).catch(() => null);
  signal.throwIfAborted();
  if (!manifest) return searchResponse(null, query, 'unavailable', []);
  try {
    if ('eircode' in query) {
      if (manifest.version !== 2) return searchResponse(manifest, query, 'unavailable', []);
      return await searchExactEircode(query, manifest, files, signal, db);
    }
    const sales: SearchSale[] = [];
    const valuationYear = Number(query.valuation_date.slice(0, 4));
    const locality = normaliseAddress(query.locality, query.county);
    for (let year = valuationYear; year >= Math.max(2010, valuationYear - 4); year -= 1) {
      const shard = `${year}/${query.county}`;
      const metadata = manifest.shards[shard];
      if (!metadata) continue;
      const rows = await readSalesShard(metadata, priceRegisterShardKey(manifest.snapshotId, String(year), query.county), files, signal);
      sales.push(...rows.filter(sale => sale.sale_date <= query.valuation_date
        && containsLocality(normaliseAddress(sale.address, query.county), locality)).map(sale => ({ ...sale, shard })));
    }
    sales.sort((left, right) => right.sale_date.localeCompare(left.sale_date));
    const selected = sales.slice(0, 6);
    return searchResponse(manifest, query, selected.length ? 'matched' : 'no_match', selected);
  } catch {
    signal.throwIfAborted();
    return searchResponse(manifest, query, 'unavailable', []);
  }
}

export async function lookupEircode(input: unknown, files: SnapshotBucket, signal: AbortSignal, db?: AddressDatabase) {
  const query = eircodeSearch.parse(input);
  const eircode = normaliseEircode(query.eircode)!;
  const { outcome, accessed_date, source_url, snapshot, sales, coordinates } = await searchPropertyPriceRegister(query, files, signal, db);
  const sale = outcome === 'matched' ? sales[0] : undefined;
  return {
    outcome, eircode: `${eircode.slice(0, 3)} ${eircode.slice(3)}`, accessed_date, source_url, snapshot,
    match: sale ? {
      address: sale.address, county: sale.county, sale_date: sale.sale_date, shard: sale.shard, row: sale.row,
      coordinates: coordinates ?? null,
    } : null,
  };
}

function compareCandidate(candidate: Candidate, sales: Sale[], county: Check['county']) {
  const address = normaliseAddress(candidate.address, county);
  const eircode = normaliseEircode(candidate.eircode ?? candidate.address);
  const onDate = sales.filter(sale => sale.sale_date === candidate.sale_date && (!eircode || !sale.eircode || eircode === sale.eircode));
  const byEircode = onDate.filter(sale => eircode && sale.eircode === eircode);
  const exact = byEircode.length ? byEircode : onDate.filter(sale => normaliseAddress(sale.address, county) === address);
  if (exact.length === 1) {
    const sale = exact[0]!;
    return { status: sale.price_eur === candidate.price_eur ? 'matched' : 'price_differs', matched_by: byEircode.length ? 'eircode_and_date' : 'address_and_date', sale };
  }
  const possibilities = exact.length ? exact : onDate.filter(sale => sale.price_eur === candidate.price_eur);
  return possibilities.length
    ? { status: 'needs_review', possible_count: possibilities.length, possible_sales: possibilities.slice(0, 3) }
    : { status: 'no_match' };
}

async function countySales(county: Check['county'], candidates: Candidate[], manifest: PriceRegisterSnapshotManifest, files: SnapshotBucket, signal: AbortSignal) {
  const year = candidates[0]!.sale_date.slice(0, 4);
  const shard = `${year}/${county}`;
  const metadata = manifest.shards[shard];
  if (!metadata) return candidates.map(candidate => ({ candidate, shard, status: 'outside_snapshot' }));
  try {
    if (metadata.key !== priceRegisterShardKey(manifest.snapshotId, year, county)) {
      throw new Error('Unexpected register shard key');
    }
    const object = await files.get(metadata.key);
    if (!object || object.size !== metadata.bytes || signal.aborted) {
      await object?.body.cancel();
      throw new Error('Register shard unavailable');
    }
    const bytes = await boundedBody(new Response(object.body), metadata.bytes);
    if (bytes.length !== metadata.bytes || await sha256Hex(bytes) !== metadata.sha256) {
      throw new Error('Register shard checksum mismatch');
    }
    const csv = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    const lines = csv.trimEnd().split(/\r?\n/u);
    if (lines[0] !== propertyPriceRegisterCsvHeader || lines.length !== metadata.records + 1) {
      throw new Error('Unexpected register shard format');
    }
    const dates = new Set(candidates.map(candidate => sourceDate(candidate.sale_date)));
    const sales = lines.flatMap((line, index) =>
      dates.has(line.slice(1, 11)) ? [registerRow(line, index + 1)] : []);
    return candidates.map(candidate => ({ candidate, shard, ...compareCandidate(candidate, sales, county) }));
  } catch {
    return candidates.map(candidate => ({ candidate, shard, status: 'unavailable' }));
  }
}

export async function checkPropertyPriceRegister(input: unknown, files: SnapshotBucket, signal: AbortSignal) {
  const { county, candidates } = checkSchema.parse(input);
  const accessed_date = new Date().toISOString().slice(0, 10);
  const manifest = await readManifest(files).catch(() => null);
  signal.throwIfAborted();
  if (!manifest) {
    return { county, accessed_date, source_url: propertyPriceRegisterSourceUrl, snapshot: null,
      checks: candidates.map(candidate => ({ candidate, status: 'unavailable' })) };
  }
  const byYear = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const year = candidate.sale_date.slice(0, 4);
    const group = byYear.get(year);
    if (group) group.push(candidate);
    else byYear.set(year, [candidate]);
  }
  const groups = await Promise.all([...byYear.values()].map(group => countySales(county, group, manifest, files, signal)));
  const results = new Map(groups.flat().map(result => [result.candidate, result]));
  return {
    county, accessed_date, source_url: manifest.sourceUrl,
    snapshot: snapshotProvenance(manifest),
    checks: candidates.map(candidate => results.get(candidate)!),
  };
}
