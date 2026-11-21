import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { importPropertyPriceRegisterArchive, prunePropertyPriceRegisterSnapshots, refreshPropertyPriceRegisterSnapshot } from '../apps/gateway/src/property-price-register-refresh.js';
import { propertyPriceRegisterCsvHeader, propertyPriceRegisterManifestKey, propertyPriceRegisterSourceUrl } from '../apps/gateway/src/property-price-register-snapshot.js';
import { lookupEircode, searchPropertyPriceRegister } from '../apps/gateway/src/property-price-register.js';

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

  it('shares exact lookup results across the new and existing tools and reads only the active snapshot cache', async () => {
    const files = new MemoryR2();
    const first = await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, registerZip([
      row('12/09/2025', '1 EXAMPLE ROAD, NAAS', 'Kildare', '656,000.00', 'W91 Y04D'),
    ]), source());
    const cacheKey = `property-price-register/snapshots/${first.manifest.snapshotId}/address-cache/v1/W91Y04D.json`;
    const get = vi.spyOn(files, 'get');
    const signal = new AbortController().signal;
    await expect(lookupEircode({ eircode: 'w91y04d' }, files, signal)).resolves.toMatchObject({
      outcome: 'matched', eircode: 'W91 Y04D', snapshot: { id: first.manifest.snapshotId },
      match: { address: '1 EXAMPLE ROAD, NAAS', sale_date: '2025-09-12', shard: '2025/Kildare', row: 1 },
    });
    expect(get.mock.calls.flat()).toContain(first.manifest.shards['2025/Kildare']!.key);
    expect(files.objects.has(cacheKey)).toBe(true);
    get.mockClear();
    await expect(searchPropertyPriceRegister({ eircode: 'W91 Y04D' }, files, signal)).resolves.toMatchObject({
      outcome: 'matched', sales: [{ address: '1 EXAMPLE ROAD, NAAS', price_eur: 656000 }],
    });
    expect(get.mock.calls.flat()).toEqual([propertyPriceRegisterManifestKey, cacheKey]);

    const second = await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, registerZip([
      row('12/09/2025', '2 EXAMPLE ROAD, NAAS', 'Kildare', '656,000.00', 'W91 Y04D'),
    ]), source('2026-11-21T07:37:00.000Z'), await files.get(propertyPriceRegisterManifestKey), first.manifest);
    get.mockClear();
    await expect(lookupEircode({ eircode: 'W91 Y04D' }, files, signal)).resolves.toMatchObject({
      outcome: 'matched', snapshot: { id: second.manifest.snapshotId }, match: { address: '2 EXAMPLE ROAD, NAAS' },
    });
    expect(get.mock.calls.flat()).not.toContain(cacheKey);
  });

  it('falls through bad caches and skips writes for unresolved addresses', async () => {
    const files = new MemoryR2();
    const { manifest } = await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, registerZip([
      row('12/09/2025', '1 EXAMPLE ROAD, NAAS', 'Kildare', '656,000.00', 'W91 Y04D'),
      row('13/09/2025', '1 MAIN STREET, NAAS', 'Kildare', '400,000.00', 'W91 C3F4'),
      row('14/09/2025', '2 MAIN STREET, NAAS', 'Kildare', '410,000.00', 'W91 C3F4'),
    ]), source());
    const cacheKey = `property-price-register/snapshots/${manifest.snapshotId}/address-cache/v1/W91Y04D.json`;
    const get = vi.spyOn(files, 'get');
    const signal = new AbortController().signal;
    await expect(lookupEircode({ eircode: '../W91 Y04D' }, files, signal)).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
    await files.put(cacheKey, 'invalid JSON');
    files.failKey = /address-cache/u;
    await expect(lookupEircode({ eircode: 'W91 Y04D' }, files, signal)).resolves.toMatchObject({ outcome: 'matched' });
    expect(get.mock.calls.flat()).toContain(manifest.shards['2025/Kildare']!.key);
    files.failKey = undefined;
    get.mockRejectedValueOnce(new Error('manifest read failed'));
    await expect(lookupEircode({ eircode: 'W91 Y04D' }, files, signal)).resolves.toMatchObject({ outcome: 'unavailable', match: null });
    const puts = files.putCount;
    await expect(lookupEircode({ eircode: 'W91 C3F4' }, files, signal)).resolves.toMatchObject({ outcome: 'ambiguous', match: null });
    await expect(lookupEircode({ eircode: 'W91 X0T2' }, files, signal)).resolves.toMatchObject({ outcome: 'no_match', match: null });
    expect(files.putCount).toBe(puts);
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
