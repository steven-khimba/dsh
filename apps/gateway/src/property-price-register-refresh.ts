import { boundedBody, sha256Hex } from './security.js';
import {
  parsePriceRegisterSnapshot,
  priceRegisterEircodeShardKey,
  priceRegisterShardKey,
  priceRegisterSnapshotManifest,
  propertyPriceRegisterCounties,
  propertyPriceRegisterCsvHeader,
  propertyPriceRegisterEircodeIndexHeader,
  propertyPriceRegisterMaximumShardBytes,
  propertyPriceRegisterManifestKey,
  propertyPriceRegisterPrefix,
  propertyPriceRegisterSourceUrl,
  type PriceRegisterSnapshotManifest,
} from './property-price-register-snapshot.js';

const maximumArchiveBytes = 32 * 1024 * 1024;
const maximumUncompressedBytes = 160 * 1024 * 1024;
const maximumRecordBytes = 64 * 1024;
// Tolerate ordinary cron jitter while preventing an accidental second daily download.
const refreshIntervalMs = 23 * 60 * 60 * 1_000;
const counties = new Set<string>(propertyPriceRegisterCounties);
const encoder = new TextEncoder();
const cp1252 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';

interface RefreshOptions {
  fetcher?: typeof fetch;
  now?: Date;
  force?: boolean;
}

interface ArchiveSource {
  sourceUrl: string;
  sourceLastModified: string | null;
  sourceEtag: string | null;
  checkedAt: string;
}

interface CurrentSnapshot {
  object: R2ObjectBody | null;
  manifest: PriceRegisterSnapshotManifest | null;
}

function little16(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | bytes[offset + 1]! << 8;
}

function little32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | bytes[offset + 1]! << 8 | bytes[offset + 2]! << 16 | bytes[offset + 3]! << 24) >>> 0;
}

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ value >>> 1 : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function updateCrc32(crc: number, bytes: Uint8Array): number {
  let value = crc;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 0xff]! ^ value >>> 8;
  return value;
}

function decodeCp1252(bytes: Uint8Array): string {
  let result = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    result += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return result.replace(/[\x80-\x9f]/gu, character => cp1252[character.charCodeAt(0) - 0x80]!);
}

function csvFields(line: string): string[] {
  if (!/^(?:"(?:[^"]|"")*",){8}"(?:[^"]|"")*"$/u.test(line)) throw new Error('Unexpected Property Price Register CSV row.');
  return [...line.matchAll(/"((?:[^"]|"")*)"/gu)].map(match => match[1]!.replaceAll('""', '"'));
}

function concatenate(parts: Uint8Array[], length: number): Uint8Array {
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}

function zipEntry(archive: Uint8Array) {
  if (archive.length < 52 || little32(archive, 0) !== 0x04034b50) throw new Error('Property Price Register download is not a ZIP archive.');
  const flags = little16(archive, 6), method = little16(archive, 8);
  if (flags !== 0 || method !== 8) throw new Error('Property Price Register ZIP uses an unsupported format.');
  const expectedCrc = little32(archive, 14), compressedSize = little32(archive, 18), uncompressedSize = little32(archive, 22);
  if (uncompressedSize < 1 || uncompressedSize > maximumUncompressedBytes) throw new Error('Property Price Register CSV size is outside the accepted range.');
  const nameLength = little16(archive, 26), extraLength = little16(archive, 28);
  const start = 30 + nameLength + extraLength, end = start + compressedSize;
  if (decodeCp1252(archive.subarray(30, 30 + nameLength)) !== 'PPR-ALL.csv' || end > archive.length || little32(archive, end) !== 0x02014b50) {
    throw new Error('Property Price Register ZIP has an unexpected entry layout.');
  }
  let eocd = -1;
  for (let offset = archive.length - 22; offset >= Math.max(end, archive.length - 65_557); offset -= 1) {
    if (little32(archive, offset) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0 || little16(archive, eocd + 8) !== 1 || little16(archive, eocd + 10) !== 1
      || little32(archive, eocd + 16) !== end || eocd + 22 + little16(archive, eocd + 20) !== archive.length) {
    throw new Error('Property Price Register ZIP directory is invalid.');
  }
  return { compressed: archive.subarray(start, end), expectedCrc, uncompressedSize };
}

async function currentSnapshot(files: R2Bucket): Promise<CurrentSnapshot> {
  const object = await files.get(propertyPriceRegisterManifestKey);
  if (!object) return { object: null, manifest: null };
  try {
    return { object, manifest: await parsePriceRegisterSnapshot(object.body) };
  } catch {
    return { object, manifest: null };
  }
}

async function publishManifest(files: R2Bucket, manifest: PriceRegisterSnapshotManifest, prior: R2ObjectBody | null): Promise<boolean> {
  const published = await files.put(propertyPriceRegisterManifestKey, JSON.stringify(manifest), {
    onlyIf: prior ? { etagMatches: prior.etag } : { etagDoesNotMatch: '*' },
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });
  return published !== null;
}

/** Import one official archive with a bounded one-year working set and publish its manifest last. */
export async function importPropertyPriceRegisterArchive(
  files: R2Bucket,
  archive: Uint8Array,
  source: ArchiveSource,
  prior: R2ObjectBody | null = null,
  priorManifest: PriceRegisterSnapshotManifest | null = null,
) {
  if (archive.length > maximumArchiveBytes) throw new Error('Property Price Register ZIP exceeds the accepted size.');
  const snapshotId = await sha256Hex(archive);
  if (priorManifest?.version === 2 && priorManifest.snapshotId === snapshotId) {
    const manifest = priceRegisterSnapshotManifest.parse({
      ...priorManifest, sourceLastModified: source.sourceLastModified ?? priorManifest.sourceLastModified,
      sourceEtag: source.sourceEtag ?? priorManifest.sourceEtag, checkedAt: source.checkedAt,
    });
    return await publishManifest(files, manifest, prior)
      ? { outcome: 'unchanged' as const, manifest }
      : { outcome: 'superseded' as const, manifest };
  }
  const entry = zipEntry(archive);
  const shards: PriceRegisterSnapshotManifest['shards'] = {};
  const eircodeShards: Record<string, PriceRegisterSnapshotManifest['shards'][string]> = {};
  const header = encoder.encode(`${propertyPriceRegisterCsvHeader}\n`);
  let currentYear = '', recordCount = 0, outputBytes = 0, crc = 0xffffffff, carry = new Uint8Array(), sawHeader = false;
  let yearParts = new Map<string, { parts: Uint8Array[]; bytes: number; records: number }>();
  const eircodeParts = new Map<string, { chunks: string[]; pending: string[]; records: number }>();

  async function flushYear() {
    if (!currentYear) return;
    const writes = [...yearParts].map(async ([county, value]) => {
      const body = concatenate([header, ...value.parts], header.length + value.bytes);
      if (body.length > propertyPriceRegisterMaximumShardBytes) throw new Error(`Property Price Register shard is too large for ${currentYear}/${county}.`);
      const key = priceRegisterShardKey(snapshotId, currentYear, county);
      const digest = await sha256Hex(body);
      const stored = await files.put(key, body, {
        httpMetadata: { contentType: 'text/csv; charset=utf-8' },
        customMetadata: { snapshotId, year: currentYear, county, records: String(value.records), sha256: digest },
      });
      if (!stored || stored.size !== body.length) throw new Error(`Property Price Register shard verification failed for ${currentYear}/${county}.`);
      shards[`${currentYear}/${county}`] = { key, records: value.records, bytes: body.length, sha256: digest };
    });
    await Promise.all(writes);
    yearParts = new Map();
  }

  async function flushEircodes() {
    const entries = [...eircodeParts];
    for (let offset = 0; offset < entries.length; offset += 8) {
      await Promise.all(entries.slice(offset, offset + 8).map(async ([routingKey, value]) => {
        const tail = value.pending.length ? `${value.pending.join('\n')}\n` : '';
        const body = encoder.encode(`${propertyPriceRegisterEircodeIndexHeader}\n${value.chunks.join('')}${tail}`);
        if (body.length > propertyPriceRegisterMaximumShardBytes) throw new Error(`Property Price Register Eircode shard is too large for ${routingKey}.`);
        const key = priceRegisterEircodeShardKey(snapshotId, routingKey);
        const digest = await sha256Hex(body);
        const stored = await files.put(key, body, {
          httpMetadata: { contentType: 'text/csv; charset=utf-8' },
          customMetadata: { snapshotId, routingKey, records: String(value.records), sha256: digest },
        });
        if (!stored || stored.size !== body.length) throw new Error(`Property Price Register Eircode shard verification failed for ${routingKey}.`);
        eircodeShards[routingKey] = { key, records: value.records, bytes: body.length, sha256: digest };
      }));
    }
  }

  async function row(bytes: Uint8Array) {
    if (bytes.length > maximumRecordBytes) throw new Error('Property Price Register CSV record exceeds the accepted size.');
    const text = decodeCp1252(bytes);
    if (!sawHeader) {
      if (text !== propertyPriceRegisterCsvHeader) throw new Error('Property Price Register CSV header is missing or invalid.');
      sawHeader = true;
      return;
    }
    if (text === propertyPriceRegisterCsvHeader) throw new Error('Property Price Register CSV contains a repeated header.');
    const fields = csvFields(text), date = fields[0]!, county = fields[2]!, eircode = fields[3]!.replace(/\s/gu, '').toUpperCase();
    const match = /^(?:0[1-9]|[12]\d|3[01])\/(?:0[1-9]|1[0-2])\/(20\d{2})$/u.exec(date);
    if (!match || !counties.has(county)) throw new Error('Property Price Register row contains an invalid date or county.');
    const year = match[1]!;
    if (currentYear && year < currentYear) throw new Error('Property Price Register rows are not ordered by sale year.');
    if (currentYear && year !== currentYear) await flushYear();
    currentYear = year;
    const encoded = encoder.encode(`${text}\n`);
    const group = yearParts.get(county) ?? { parts: [], bytes: 0, records: 0 };
    group.parts.push(encoded); group.bytes += encoded.length; group.records += 1;
    yearParts.set(county, group); recordCount += 1;
    const routingKey = /^([A-Z]\d{2}|D6W)[A-Z0-9]{4}$/u.exec(eircode)?.[1];
    if (routingKey) {
      const eircodeGroup = eircodeParts.get(routingKey) ?? { chunks: [], pending: [], records: 0 };
      const indexRow = `${eircode},${year},${county},${group.records}`;
      eircodeGroup.pending.push(indexRow); eircodeGroup.records += 1;
      if (eircodeGroup.pending.length === 256) {
        eircodeGroup.chunks.push(`${eircodeGroup.pending.join('\n')}\n`);
        eircodeGroup.pending = [];
      }
      eircodeParts.set(routingKey, eircodeGroup);
    }
  }

  let compressedOffset = 0;
  const compressed = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (compressedOffset === entry.compressed.length) {
        controller.close();
        return;
      }
      // Feed small chunks so one decompression step cannot inflate the entire CSV.
      const chunk = entry.compressed.subarray(compressedOffset, compressedOffset + 16 * 1024);
      compressedOffset += chunk.length;
      controller.enqueue(chunk);
    },
  });
  const reader = compressed.pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      outputBytes += value.length;
      crc = updateCrc32(crc, value);
      if (outputBytes > maximumUncompressedBytes) throw new Error('Property Price Register CSV exceeds the accepted size.');
      const input = carry.length ? concatenate([carry, value], carry.length + value.length) : value;
      let start = 0;
      for (let index = 0; index < input.length; index += 1) {
        if (input[index] !== 10) continue;
        const end = index > start && input[index - 1] === 13 ? index - 1 : index;
        if (end > start) await row(input.subarray(start, end));
        start = index + 1;
      }
      carry = input.slice(start);
      if (carry.length > maximumRecordBytes) throw new Error('Property Price Register CSV record exceeds the accepted size.');
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (carry.length) await row(carry[carry.length - 1] === 13 ? carry.subarray(0, carry.length - 1) : carry);
  await flushYear();
  await flushEircodes();
  if (!sawHeader || outputBytes !== entry.uncompressedSize || (crc ^ 0xffffffff) >>> 0 !== entry.expectedCrc || recordCount < 1) {
    throw new Error('Property Price Register ZIP failed size, checksum or record validation.');
  }
  const refreshedAt = source.checkedAt;
  const manifest = priceRegisterSnapshotManifest.parse({
    version: 2, snapshotId, sourceUrl: source.sourceUrl, sourceLastModified: source.sourceLastModified,
    sourceEtag: source.sourceEtag, refreshedAt, checkedAt: source.checkedAt, records: recordCount, shards, eircodeShards,
  });
  if (!await publishManifest(files, manifest, prior)) return { outcome: 'superseded' as const, manifest };
  return { outcome: 'refreshed' as const, manifest };
}

/** Refresh at most daily. A failed import leaves the prior manifest fully usable. */
export async function refreshPropertyPriceRegisterSnapshot(files: R2Bucket, options: RefreshOptions = {}) {
  const checkedAt = (options.now ?? new Date()).toISOString();
  const current = await currentSnapshot(files);
  const lastCheck = current.manifest?.checkedAt ?? current.manifest?.refreshedAt;
  if (!options.force && current.manifest?.version === 2 && lastCheck && Date.parse(checkedAt) - Date.parse(lastCheck) < refreshIntervalMs) {
    return { outcome: 'fresh' as const, manifest: current.manifest };
  }
  const headers = new Headers();
  if (current.manifest?.version === 2 && current.manifest.sourceEtag) headers.set('if-none-match', current.manifest.sourceEtag);
  if (current.manifest?.version === 2 && current.manifest.sourceLastModified) headers.set('if-modified-since', current.manifest.sourceLastModified);
  const response = await (options.fetcher ?? fetch)(propertyPriceRegisterSourceUrl, {
    headers, redirect: 'manual', signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 304 && current.manifest?.version === 2) {
    await response.body?.cancel();
    const manifest = priceRegisterSnapshotManifest.parse({ ...current.manifest, checkedAt });
    return await publishManifest(files, manifest, current.object)
      ? { outcome: 'unchanged' as const, manifest }
      : { outcome: 'superseded' as const, manifest };
  }
  if (response.status === 304) throw new Error('Property Price Register search index requires a complete source response.');
  if (!response.ok) { await response.body?.cancel(); throw new Error(`Property Price Register refresh returned ${response.status}.`); }
  const archive = await boundedBody(response, maximumArchiveBytes);
  const result = await importPropertyPriceRegisterArchive(files, archive, {
    sourceUrl: propertyPriceRegisterSourceUrl,
    sourceLastModified: response.headers.get('last-modified'),
    sourceEtag: response.headers.get('etag'),
    checkedAt,
  }, current.object, current.manifest);
  return result.outcome === 'refreshed' ? { ...result, previousSnapshotId: current.manifest?.snapshotId } : result;
}

/** Delete stale orphaned/retired shards while retaining every explicitly protected snapshot. */
export async function prunePropertyPriceRegisterSnapshots(
  files: Pick<R2Bucket, 'list' | 'delete'>,
  protectedSnapshotIds: ReadonlySet<string>,
  now = new Date(),
  retentionDays = 14,
) {
  const prefix = `${propertyPriceRegisterPrefix}snapshots/`;
  const cutoff = now.getTime() - retentionDays * 86_400_000;
  let cursor: string | undefined;
  const stale: string[] = [];
  do {
    const page = await files.list({ prefix, cursor, limit: 1_000 });
    stale.push(...page.objects.filter(object => {
      const snapshotId = object.key.slice(prefix.length).split('/', 1)[0];
      return snapshotId && /^[a-f0-9]{64}$/u.test(snapshotId) && !protectedSnapshotIds.has(snapshotId) && object.uploaded.getTime() < cutoff;
    }).map(object => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  for (let offset = 0; offset < stale.length; offset += 1_000) await files.delete(stale.slice(offset, offset + 1_000));
  return { deleted: stale.length };
}
