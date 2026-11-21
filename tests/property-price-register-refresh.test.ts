import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { importPropertyPriceRegisterArchive, prunePropertyPriceRegisterSnapshots, refreshPropertyPriceRegisterSnapshot } from '../apps/gateway/src/property-price-register-refresh.js';
import { propertyPriceRegisterCsvHeader, propertyPriceRegisterManifestKey, propertyPriceRegisterSourceUrl } from '../apps/gateway/src/property-price-register-snapshot.js';
import { lookupEircode, searchPropertyPriceRegister } from '../apps/gateway/src/property-price-register.js';
import { cacheEircodeAddress } from '../apps/gateway/src/eircode-address-cache.js';
import { environment } from './helpers.js';

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? 0xedb88320 ^ crc >>> 1 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function uint16(value: number): Buffer { const bytes = Buffer.alloc(2); bytes.writeUInt16LE(value); return bytes; }
function uint32(value: number): Buffer { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; }

function registerZip(rows: string[], header = propertyPriceRegisterCsvHeader): Uint8Array {
  const filename = Buffer.from('PPR-ALL.csv');
  const csv = Buffer.from(`${header}\r\n${rows.join('\r\n')}\r\n`.replaceAll('€', '\x80'), 'latin1');
  const compressed = deflateRawSync(csv), checksum = crc32(csv);
  const local = Buffer.concat([
    uint32(0x04034b50), uint16(20), uint16(0), uint16(8), uint16(0), uint16(0), uint32(checksum),
    uint32(compressed.length), uint32(csv.length), uint16(filename.length), uint16(0), filename, compressed,
  ]);
  const central = Buffer.concat([
    uint32(0x02014b50), uint16(20), uint16(20), uint16(0), uint16(8), uint16(0), uint16(0), uint32(checksum),
    uint32(compressed.length), uint32(csv.length), uint16(filename.length), uint16(0), uint16(0), uint16(0), uint16(0), uint32(0), uint32(0), filename,
  ]);
  return Buffer.concat([local, central, uint32(0x06054b50), uint16(0), uint16(0), uint16(1), uint16(1), uint32(central.length), uint32(local.length), uint16(0)]);
}

const row = (date: string, address: string, county: string, price: string, eircode = '') =>
  `"${date}","${address}","${county}","${eircode}","€${price}","No","No","Second-Hand Dwelling house /Apartment",""`;

class MemoryR2 {
  readonly objects = new Map<string, { bytes: Uint8Array; etag: string; uploaded: Date; httpMetadata?: R2HTTPMetadata; customMetadata?: Record<string, string> }>();
  putCount = 0;
  failKey: RegExp | undefined;
  async get(key: string) {
    const value = this.objects.get(key);
    if (!value) return null;
    return { key, etag: value.etag, size: value.bytes.length, body: new Response(value.bytes).body!, json: async () => JSON.parse(new TextDecoder().decode(value.bytes)) } as R2ObjectBody;
  }
  async head(key: string) {
    const value = this.objects.get(key);
    return value ? { key, etag: value.etag, size: value.bytes.length } as R2Object : null;
  }
  async put(key: string, input: string | Uint8Array, options: R2PutOptions = {}) {
    this.putCount += 1;
    if (this.failKey?.test(key)) throw new Error('injected R2 failure');
    const prior = this.objects.get(key);
    const condition = options.onlyIf instanceof Headers ? undefined : options.onlyIf;
    if (condition?.etagMatches && prior?.etag !== condition.etagMatches) return null;
    if (condition?.etagDoesNotMatch === '*' && prior) return null;
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
    const etag = createHash('sha256').update(bytes).digest('hex');
    this.objects.set(key, { bytes, etag, uploaded: new Date(), httpMetadata: options.httpMetadata as R2HTTPMetadata, customMetadata: options.customMetadata });
    return { key, etag, size: bytes.length } as R2Object;
  }
  async list(options: R2ListOptions = {}) {
    const objects = [...this.objects].filter(([key]) => key.startsWith(options.prefix ?? '')).map(([key, value]) => ({
      key, etag: value.etag, size: value.bytes.length, uploaded: value.uploaded,
    } as R2Object));
    return { objects, truncated: false, delimitedPrefixes: [] } as R2Objects;
  }
  async delete(keys: string | string[]) {
    for (const key of typeof keys === 'string' ? [keys] : keys) this.objects.delete(key);
  }
}

const source = (checkedAt = '2026-11-20T07:37:00.000Z') => ({
  sourceUrl: propertyPriceRegisterSourceUrl,
  sourceLastModified: 'Wed, 18 Nov 2026 17:49:10 GMT',
  sourceEtag: 'fixture-etag', checkedAt,
});

describe('Property Price Register snapshots', () => {
  it('streams an ordered archive into verified UTF-8 county/year shards and publishes the manifest last', async () => {
    const files = new MemoryR2();
    const archive = registerZip([
      row('12/09/2025', '7 THE PADDOCKS, NAAS', 'Kildare', '656,000.00'),
      row('02/10/2025', '1 BÓTHAR ROAD', 'Dublin', '475,000.00'),
      row('27/03/2026', '28 THE PADDOCKS, NAAS', 'Kildare', '740,000.00'),
    ]);
    const result = await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, archive, source());
    expect(result.outcome).toBe('refreshed');
    expect(result.manifest.records).toBe(3);
    expect(result.manifest.version).toBe(2);
    expect(Object.keys(result.manifest.shards).sort()).toEqual(['2025/Dublin', '2025/Kildare', '2026/Kildare']);
    const kildare = files.objects.get(result.manifest.shards['2025/Kildare']!.key)!;
    expect(new TextDecoder().decode(kildare.bytes)).toContain('7 THE PADDOCKS');
    const dublin = files.objects.get(result.manifest.shards['2025/Dublin']!.key)!;
    expect(new TextDecoder().decode(dublin.bytes)).toContain('BÓTHAR');
    expect(JSON.parse(new TextDecoder().decode(files.objects.get(propertyPriceRegisterManifestKey)!.bytes))).toEqual(result.manifest);
  });

  it('searches exact Eircodes through routing shards and local recent sales through county shards', async () => {
    const files = new MemoryR2();
    const archive = registerZip([
      row('12/09/2024', 'ORIEL, 1 CHERRYGROVE, SALLINS ROAD, NAAS', 'Kildare', '656,000.00', 'W91 Y04D'),
      row('13/09/2024', '1 FIRST ROAD, NEWBRIDGE', 'Kildare', '300,000.00', 'W91 C3F4'),
      row('02/10/2025', '7 THE PADDOCKS, NAAS', 'Kildare', '475,000.00', 'W91 AAA1'),
      row('03/10/2025', '2 SECOND ROAD, NEWBRIDGE', 'Kildare', '350,000.00', 'W91 C3F4'),
      row('04/10/2025', '1 MAIN STREET, TRIM', 'Meath', '400,000.00'),
      row('05/10/2025', '2 MAIN STREET, TRIMBLESTOWN', 'Meath', '410,000.00'),
      row('27/03/2026', '28 THE PADDOCKS, NAAS', 'Kildare', '740,000.00', 'W91 BBB2'),
    ]);
    await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, archive, source());
    const signal = new AbortController().signal;

    await expect(searchPropertyPriceRegister({ eircode: 'w91 y04d' }, files, signal)).resolves.toMatchObject({
      outcome: 'matched',
      query: { eircode: 'w91 y04d' },
      sales: [{ address: 'ORIEL, 1 CHERRYGROVE, SALLINS ROAD, NAAS', eircode: 'W91Y04D', sale_date: '2024-09-12', price_eur: 656000, shard: '2024/Kildare' }],
    });
    await expect(searchPropertyPriceRegister({ locality: 'Trim', county: 'Meath', valuation_date: '2026-04-01' }, files, signal)).resolves.toMatchObject({
      outcome: 'matched', sales: [{ address: '1 MAIN STREET, TRIM' }],
    });
    await expect(searchPropertyPriceRegister({ locality: 'Naas', county: 'Kildare', valuation_date: '2026-04-01' }, files, signal)).resolves.toMatchObject({
      outcome: 'matched',
      sales: [
        { address: '28 THE PADDOCKS, NAAS', sale_date: '2026-03-27', shard: '2026/Kildare' },
        { address: '7 THE PADDOCKS, NAAS', sale_date: '2025-10-02', shard: '2025/Kildare' },
        { address: 'ORIEL, 1 CHERRYGROVE, SALLINS ROAD, NAAS', sale_date: '2024-09-12', shard: '2024/Kildare' },
      ],
    });
    await expect(searchPropertyPriceRegister({ eircode: 'W91 C3F4' }, files, signal)).resolves.toMatchObject({ outcome: 'ambiguous' });
    await expect(searchPropertyPriceRegister({ eircode: 'W91 ZZZ9' }, files, signal)).resolves.toMatchObject({ outcome: 'no_match', sales: [] });

    const legacy = JSON.parse(new TextDecoder().decode(files.objects.get(propertyPriceRegisterManifestKey)!.bytes));
    legacy.version = 1;
    delete legacy.eircodeShards;
    await files.put(propertyPriceRegisterManifestKey, JSON.stringify(legacy));
    await expect(searchPropertyPriceRegister({ eircode: 'W91 Y04D' }, files, signal)).resolves.toMatchObject({ outcome: 'unavailable', sales: [] });
    await expect(searchPropertyPriceRegister({ locality: 'Naas', county: 'Kildare', valuation_date: '2026-04-01' }, files, signal)).resolves.toMatchObject({ outcome: 'matched' });
  });

  it('keeps the last complete snapshot when a later shard write fails', async () => {
    const files = new MemoryR2();
    const first = registerZip([row('12/09/2025', '7 THE PADDOCKS', 'Kildare', '656,000.00')]);
    await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, first, source());
    const lastGood = files.objects.get(propertyPriceRegisterManifestKey)!.bytes.slice();
    files.failKey = /\/2026\//u;
    const next = registerZip([row('27/03/2026', '28 THE PADDOCKS', 'Kildare', '740,000.00')]);
    await expect(importPropertyPriceRegisterArchive(files as unknown as R2Bucket, next, source('2026-11-21T07:37:00.000Z'), await files.get(propertyPriceRegisterManifestKey))).rejects.toThrow('injected R2 failure');
    expect(files.objects.get(propertyPriceRegisterManifestKey)!.bytes).toEqual(lastGood);
  });

  it('shares D1 lookups, retains change history and bypasses stale snapshot rows', async () => {
    const { db, env } = await environment();
    const files = new MemoryR2();
    const first = await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, registerZip([
      row('12/09/2025', '1 EXAMPLE ROAD, NAAS', 'Kildare', '656,000.00', 'W91 Y04D'),
    ]), source());
    const get = vi.spyOn(files, 'get');
    const signal = new AbortController().signal;
    await expect(lookupEircode({ eircode: 'w91y04d' }, files, signal, env.DB)).resolves.toMatchObject({
      outcome: 'matched', eircode: 'W91 Y04D', snapshot: { id: first.manifest.snapshotId },
      match: { address: '1 EXAMPLE ROAD, NAAS', sale_date: '2025-09-12', shard: '2025/Kildare', row: 1, coordinates: null },
    });
    expect(get.mock.calls.flat()).toContain(first.manifest.shards['2025/Kildare']!.key);
    const current = () => db.raw.prepare('SELECT * FROM eircode_address_cache WHERE eircode=?').get('W91Y04D')!;
    expect(current()).toMatchObject({ source_version: first.manifest.snapshotId, revision: 1, history_json: '[]' });

    get.mockClear();
    await expect(searchPropertyPriceRegister({ eircode: 'W91 Y04D' }, files, signal, env.DB)).resolves.toMatchObject({
      outcome: 'matched', sales: [{ address: '1 EXAMPLE ROAD, NAAS', price_eur: 656000 }],
    });
    expect(get.mock.calls.flat()).toEqual([propertyPriceRegisterManifestKey]);
    expect(current().revision).toBe(1);

    const { details_json } = current();
    const enrichment = {
      eircode: 'W91Y04D', address: '1 EXAMPLE ROAD, NAAS', county: 'Kildare',
      latitude: 53.219, longitude: -6.663, source: 'property_price_register',
      source_url: propertyPriceRegisterSourceUrl, source_version: first.manifest.snapshotId,
      source_record_reference: '2025/Kildare:1', source_published_at: source().checkedAt,
      details: { ...JSON.parse(String(details_json)), coordinateSource: 'https://example.test/geodata' },
    };
    await cacheEircodeAddress(env.DB, enrichment);
    await expect(lookupEircode({ eircode: 'W91 Y04D' }, files, signal, env.DB)).resolves.toMatchObject({
      match: { coordinates: { latitude: 53.219, longitude: -6.663, source: 'https://example.test/geodata' } },
    });

    const second = await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, registerZip([
      row('12/09/2025', '2 EXAMPLE ROAD, NAAS', 'Kildare', '656,000.00', 'W91 Y04D'),
    ]), source('2026-11-21T07:37:00.000Z'), await files.get(propertyPriceRegisterManifestKey), first.manifest);
    await expect(lookupEircode({ eircode: 'W91 Y04D' }, files, signal, env.DB)).resolves.toMatchObject({
      outcome: 'matched', snapshot: { id: second.manifest.snapshotId }, match: { address: '2 EXAMPLE ROAD, NAAS', coordinates: null },
    });
    await cacheEircodeAddress(env.DB, enrichment);
    expect(current()).toMatchObject({ address: '2 EXAMPLE ROAD, NAAS', revision: 3, latitude: null, longitude: null });
    expect(JSON.parse(String(current().history_json))).toMatchObject([
      { revision: 1, address: '1 EXAMPLE ROAD, NAAS', latitude: null, source_record_reference: '2025/Kildare:1' },
      { revision: 2, address: '1 EXAMPLE ROAD, NAAS', latitude: 53.219, longitude: -6.663,
        details: { coordinateSource: 'https://example.test/geodata' } },
    ]);
  });

  it('uses register data during D1 failures and leaves unresolved addresses out of the cache', async () => {
    const { db, env } = await environment();
    const files = new MemoryR2();
    const { manifest } = await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, registerZip([
      row('12/09/2025', '1 EXAMPLE ROAD, NAAS', 'Kildare', '656,000.00', 'W91 Y04D'),
      row('13/09/2025', '1 MAIN STREET, NAAS', 'Kildare', '400,000.00', 'W91 C3F4'),
      row('14/09/2025', '2 MAIN STREET, NAAS', 'Kildare', '410,000.00', 'W91 C3F4'),
    ]), source());
    const get = vi.spyOn(files, 'get');
    const signal = new AbortController().signal;
    await expect(lookupEircode({ eircode: '../W91 Y04D' }, files, signal, env.DB)).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
    const brokenD1 = { prepare: vi.fn(() => { throw new Error('D1 unavailable'); }) };
    await expect(lookupEircode({ eircode: 'W91 Y04D' }, files, signal, brokenD1)).resolves.toMatchObject({ outcome: 'matched' });
    expect(get.mock.calls.flat()).toContain(manifest.shards['2025/Kildare']!.key);
    await lookupEircode({ eircode: 'W91 Y04D' }, files, signal, env.DB);
    db.raw.prepare("UPDATE eircode_address_cache SET details_json='{}' WHERE eircode='W91Y04D'").run();
    get.mockClear();
    await expect(lookupEircode({ eircode: 'W91 Y04D' }, files, signal, env.DB)).resolves.toMatchObject({ outcome: 'matched' });
    expect(get.mock.calls.flat()).toContain(manifest.shards['2025/Kildare']!.key);
    get.mockRejectedValueOnce(new Error('manifest read failed'));
    await expect(lookupEircode({ eircode: 'W91 Y04D' }, files, signal, env.DB)).resolves.toMatchObject({ outcome: 'unavailable', match: null });
    await expect(lookupEircode({ eircode: 'W91 C3F4' }, files, signal, env.DB)).resolves.toMatchObject({ outcome: 'ambiguous', match: null });
    await expect(lookupEircode({ eircode: 'W91 X0T2' }, files, signal, env.DB)).resolves.toMatchObject({ outcome: 'no_match', match: null });
    expect(db.raw.prepare('SELECT eircode FROM eircode_address_cache').all()).toEqual([{ eircode: 'W91Y04D' }]);
  });

  it('keeps the previous 24 D1 revisions and skips duplicate evidence', async () => {
    const { db, env } = await environment();
    const record = {
      eircode: 'W91Y04D', address: 'Example Road', county: 'Kildare',
      latitude: null, longitude: null, source: 'property_price_register', source_url: propertyPriceRegisterSourceUrl,
      source_record_reference: '2025/Kildare:1', source_published_at: source().checkedAt, details: {},
    };
    for (let n = 1; n <= 26; n += 1) {
      await cacheEircodeAddress(env.DB, { ...record, source_version: String(n) });
    }
    await cacheEircodeAddress(env.DB, { ...record, source_version: '26' });
    const stored = db.raw.prepare('SELECT revision, history_json FROM eircode_address_cache').get()!;
    expect(stored.revision).toBe(26);
    expect(JSON.parse(String(stored.history_json)).map((entry: { revision: number }) => entry.revision))
      .toEqual(Array.from({ length: 24 }, (_, index) => index + 2));
  });

  it('rejects reordered rows and a corrupt ZIP checksum before publishing', async () => {
    const files = new MemoryR2();
    const reordered = registerZip([
      row('27/03/2026', '28 THE PADDOCKS', 'Kildare', '740,000.00'),
      row('12/09/2025', '7 THE PADDOCKS', 'Kildare', '656,000.00'),
    ]);
    await expect(importPropertyPriceRegisterArchive(files as unknown as R2Bucket, reordered, source())).rejects.toThrow('not ordered');
    const corrupt = registerZip([row('12/09/2025', '7 THE PADDOCKS', 'Kildare', '656,000.00')]);
    corrupt[14] = corrupt[14]! ^ 1;
    await expect(importPropertyPriceRegisterArchive(files as unknown as R2Bucket, corrupt, source())).rejects.toThrow('checksum');
    const missingHeader = registerZip([], row('12/09/2025', '7 THE PADDOCKS', 'Kildare', '656,000.00'));
    await expect(importPropertyPriceRegisterArchive(files as unknown as R2Bucket, missingHeader, source())).rejects.toThrow('header');
    expect(files.objects.has(propertyPriceRegisterManifestKey)).toBe(false);
  });

  it('skips a fresh snapshot and conditionally revalidates an older one', async () => {
    const files = new MemoryR2();
    const archive = registerZip([row('12/09/2025', '7 THE PADDOCKS', 'Kildare', '656,000.00')]);
    await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, archive, source());
    const fetcher = vi.fn<typeof fetch>();
    await expect(refreshPropertyPriceRegisterSnapshot(files as unknown as R2Bucket, {
      fetcher, now: new Date('2026-11-20T08:00:00.000Z'),
    })).resolves.toMatchObject({ outcome: 'fresh' });
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce(new Response(null, { status: 304 }));
    await expect(refreshPropertyPriceRegisterSnapshot(files as unknown as R2Bucket, {
      fetcher, now: new Date('2026-11-21T08:00:00.000Z'),
    })).resolves.toMatchObject({ outcome: 'unchanged' });
    expect(fetcher).toHaveBeenCalledWith(propertyPriceRegisterSourceUrl, expect.objectContaining({
      redirect: 'manual', headers: expect.objectContaining({}),
    }));
    const headers = fetcher.mock.calls[0]![1]!.headers as Headers;
    expect(headers.get('if-none-match')).toBe('fixture-etag');
    expect(headers.get('if-modified-since')).toBe('Wed, 18 Nov 2026 17:49:10 GMT');
  });

  it('deduplicates a successful 200 response carrying the current archive', async () => {
    const files = new MemoryR2();
    const archive = registerZip([row('12/09/2025', '7 THE PADDOCKS', 'Kildare', '656,000.00')]);
    await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, archive, source());
    const objectCount = files.objects.size, priorPuts = files.putCount;
    const fetcher = vi.fn<typeof fetch>(async () => new Response(archive, {
      headers: { 'last-modified': 'Thu, 19 Nov 2026 17:49:10 GMT', etag: 'next-etag' },
    }));
    await expect(refreshPropertyPriceRegisterSnapshot(files as unknown as R2Bucket, {
      fetcher, now: new Date('2026-11-21T08:00:00.000Z'),
    })).resolves.toMatchObject({ outcome: 'unchanged', manifest: { sourceEtag: 'next-etag' } });
    expect(files.objects.size).toBe(objectCount);
    expect(files.putCount).toBe(priorPuts + 1);
  });

  it('rejects source redirects without publishing register data', async () => {
    const files = new MemoryR2();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.redirect('https://example.test/another-source.zip'));
    await expect(refreshPropertyPriceRegisterSnapshot(files as unknown as R2Bucket, { fetcher }))
      .rejects.toThrow('Property Price Register refresh returned 302.');
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(propertyPriceRegisterSourceUrl, expect.objectContaining({ redirect: 'manual' }));
    expect(files.putCount).toBe(0);
  });

  it('prunes only old unprotected snapshot shards', async () => {
    const files = new MemoryR2();
    const old = 'a'.repeat(64), protectedId = 'b'.repeat(64), recent = 'c'.repeat(64);
    for (const id of [old, protectedId, recent]) {
      await files.put(`property-price-register/snapshots/${id}/2025/Kildare.csv`, 'fixture');
    }
    files.objects.get(`property-price-register/snapshots/${old}/2025/Kildare.csv`)!.uploaded = new Date('2026-10-01T00:00:00Z');
    files.objects.get(`property-price-register/snapshots/${protectedId}/2025/Kildare.csv`)!.uploaded = new Date('2026-10-01T00:00:00Z');
    files.objects.get(`property-price-register/snapshots/${recent}/2025/Kildare.csv`)!.uploaded = new Date('2026-11-19T00:00:00Z');
    const oldCache = `property-price-register/snapshots/${old}/address-cache/v1/W91Y04D.json`;
    await files.put(oldCache, 'fixture');
    files.objects.get(oldCache)!.uploaded = new Date('2026-10-01T00:00:00Z');
    await expect(prunePropertyPriceRegisterSnapshots(files as unknown as R2Bucket, new Set([protectedId]), new Date('2026-11-20T00:00:00Z'))).resolves.toEqual({ deleted: 2 });
    expect([...files.objects.keys()]).toEqual([
      `property-price-register/snapshots/${protectedId}/2025/Kildare.csv`,
      `property-price-register/snapshots/${recent}/2025/Kildare.csv`,
    ]);
  });
});
