import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { importPropertyPriceRegisterArchive, prunePropertyPriceRegisterSnapshots, refreshPropertyPriceRegisterSnapshot } from '../apps/gateway/src/property-price-register-refresh.js';
import { priceRegisterEircodeShardKey, propertyPriceRegisterCsvHeader, propertyPriceRegisterManifestKey, propertyPriceRegisterPrefix, propertyPriceRegisterSourceUrl } from '../apps/gateway/src/property-price-register-snapshot.js';
import { lookupEircode, searchPropertyPriceRegister } from '../apps/gateway/src/property-price-register.js';
import { cacheEircodeAddress } from '../apps/gateway/src/eircode-address-cache.js';
import { pruneCroEircodeLookupMisses } from '../apps/gateway/src/eircode-lookup-misses.js';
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
    await expect(lookupEircode({ eircode: 'w91 yo 4d' }, files, signal, env.DB)).resolves.toMatchObject({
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
    await expect(lookupEircode({ eircode: '../W91 Y04D' }, files, signal, env.DB))
      .resolves.toMatchObject({ outcome: 'invalid_eircode', match: null });
    await expect(lookupEircode({ eircode: 'W910Y04D' }, files, signal, env.DB))
      .resolves.toMatchObject({ outcome: 'invalid_eircode', match: null });
    expect(get).not.toHaveBeenCalled();
    const brokenD1 = { prepare: vi.fn(() => { throw new Error('D1 unavailable'); }) };
    await expect(lookupEircode({ eircode: 'W91 Y04D' }, files, signal, brokenD1)).resolves.toMatchObject({ outcome: 'matched' });
    await expect(lookupEircode({ eircode: 'W91 X0T2', local_only: true }, files, signal, brokenD1))
      .resolves.toMatchObject({ outcome: 'no_match' });
    expect(get.mock.calls.flat()).toContain(manifest.shards['2025/Kildare']!.key);
    await lookupEircode({ eircode: 'W91 Y04D' }, files, signal, env.DB);
    db.raw.prepare("UPDATE eircode_address_cache SET details_json='{}' WHERE eircode='W91Y04D'").run();
    get.mockClear();
    await expect(lookupEircode({ eircode: 'W91 Y04D' }, files, signal, env.DB)).resolves.toMatchObject({ outcome: 'matched' });
    expect(get.mock.calls.flat()).toContain(manifest.shards['2025/Kildare']!.key);
    get.mockRejectedValueOnce(new Error('manifest read failed'));
    await expect(lookupEircode({ eircode: 'W91 Y04D' }, files, signal, env.DB)).resolves.toMatchObject({ outcome: 'unavailable', match: null });
    await expect(lookupEircode({ eircode: 'W91 C3F4' }, files, signal, env.DB)).resolves.toMatchObject({ outcome: 'ambiguous', match: null });
    const emptyCro = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ success: true, result: { resource_id: '3fef41bc-b8f4-4b10-8434-ce51c29b1bba', total: 0, records: [] } }));
    await expect(lookupEircode({ eircode: 'W91 X0T2' }, files, signal, env.DB, emptyCro)).resolves.toMatchObject({ outcome: 'no_match', match: null });
    expect(emptyCro).toHaveBeenCalledOnce();
    expect(db.raw.prepare('SELECT eircode FROM eircode_address_cache').all()).toEqual([{ eircode: 'W91Y04D' }]);
  });

  it.each(['psra_commercial_leases', 'hiqa_nursing_homes', 'dublin_fire_brigade', 'fingal_fire_stations',
    'psi_pharmacy_register', 'psra_property_services', 'riai_practice_directory', 'law_society_firms',
    'chartered_accountants_firms', 'council_gis_address', 'revenue_auto_fuel', 'failte_accommodation',
    'failte_attractions'])(
    'resolves imported %s records locally with provenance', async (importSource) => {
      const { env } = await environment();
      const files = new MemoryR2();
      await cacheEircodeAddress(env.DB, {
        eircode: 'W91Y04D', address: 'Example House, Naas', county: 'Kildare', latitude: null, longitude: null,
        source: importSource, source_url: 'https://example.ie/source', source_version: 'snapshot',
        source_record_reference: '123', source_published_at: source().checkedAt,
        details: { recordType: 'public premises', attribution: 'Source authority' },
      });
      const fetcher = vi.fn<typeof fetch>();
      await expect(lookupEircode({ eircode: 'W91 Y04D', local_only: true }, files,
        new AbortController().signal, env.DB, fetcher)).resolves.toMatchObject({
        outcome: 'matched', source: importSource,
        match: { address: 'Example House, Naas', source_record_reference: '123', attribution: 'Source authority' },
      });
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it('reuses source-scoped Eircode misses without hiding a new address or an upstream failure', async () => {
    const { env } = await environment();
    const files = new MemoryR2();
    const { manifest } = await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, registerZip([
      row('12/09/2025', '1 EXAMPLE ROAD, NAAS', 'Kildare', '656,000.00', 'W91 Y04D'),
    ]), source());
    const get = vi.spyOn(files, 'get');
    const emptyCro = () => Response.json({ success: true, result: {
      resource_id: '3fef41bc-b8f4-4b10-8434-ce51c29b1bba', total: 0, records: [],
    } });
    const fetcher = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => new Response(null, { status: 503 }))
      .mockImplementation(async () => emptyCro());
    const signal = new AbortController().signal;
    const lookup = (eircode: string, local_only = false) => lookupEircode({ eircode, local_only }, files, signal, env.DB, fetcher);
    await expect(lookup('W91 X0T2', true)).resolves.toMatchObject({ outcome: 'no_match', cro: { outcome: 'not_checked' } });
    expect(fetcher).not.toHaveBeenCalled();
    get.mockClear();
    const digest = createHash('sha256').update('W91X0T2').digest('hex');
    await files.put(`${propertyPriceRegisterPrefix}lookup-misses/cro/${digest}.json`,
      JSON.stringify({ outcome: 'no_match', checkedAt: Date.now() }));
    await expect(lookup('w91x0t2')).resolves.toMatchObject({ outcome: 'no_match', cro: { outcome: 'unavailable' } });
    await expect(lookup('W91 X0T2')).resolves.toMatchObject({ outcome: 'no_match', cro: { outcome: 'no_match' } });
    await expect(lookup('W91X0T2')).resolves.toMatchObject({ outcome: 'no_match', cro: { outcome: 'no_match' } });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(get.mock.calls.flat()).not.toContain(priceRegisterEircodeShardKey(manifest.snapshotId, 'W91'));

    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000);
    try {
      await expect(lookup('W91X0T2')).resolves.toMatchObject({ outcome: 'no_match' });
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }

    await cacheEircodeAddress(env.DB, {
      eircode: 'W91X0T2', address: 'Example House, Naas', county: 'Kildare', latitude: null, longitude: null,
      source: 'council_gis_address', source_url: 'https://example.ie/source', source_version: 'snapshot',
      source_record_reference: '42', source_published_at: source().checkedAt, details: {},
    });
    await expect(lookup('W91X0T2')).resolves.toMatchObject({ outcome: 'matched', source: 'council_gis_address' });
    expect(fetcher).toHaveBeenCalledTimes(3);

    await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, registerZip([
      row('13/09/2025', 'Example House, Naas', 'Kildare', '656,000.00', 'W91 X0T2'),
    ]), source('2026-11-22T07:37:00.000Z'), await files.get(propertyPriceRegisterManifestKey), manifest);
    await expect(lookup('W91X0T2')).resolves.toMatchObject({ outcome: 'matched', source: 'property_price_register' });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('returns CRO conflicts and caps without writing a negative cache entry', async () => {
    const { env } = await environment();
    const files = new MemoryR2();
    await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, registerZip([
      row('12/09/2025', '1 EXAMPLE ROAD, NAAS', 'Kildare', '656,000.00', 'W91 AAA1'),
    ]), source());
    const records = [1, 2].map(company_num => ({
      company_num, eircode: 'W91 Y04D', company_address_1: `${company_num} Example Road`,
      company_address_2: 'Naas', company_address_3: null, company_address_4: null,
    }));
    const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(async () => Response.json({
      success: true, result: { resource_id: '3fef41bc-b8f4-4b10-8434-ce51c29b1bba', total: 2, records },
    })).mockImplementationOnce(async () => Response.json({
      success: true, result: { resource_id: '3fef41bc-b8f4-4b10-8434-ce51c29b1bba', total: 1601, records: [] },
    }));
    const signal = new AbortController().signal;
    const lookup = () => lookupEircode({ eircode: 'W91 Y04D' }, files, signal, env.DB, fetcher);
    await expect(lookup()).resolves.toMatchObject({ outcome: 'no_match', match: null,
      cro: { outcome: 'ambiguous', candidates: [{ company_number: 1 }, { company_number: 2 }] } });
    await expect(lookup()).resolves.toMatchObject({ outcome: 'no_match', match: null, cro: { outcome: 'too_many' } });
    expect([...files.objects.keys()].some(key => key.startsWith(`${propertyPriceRegisterPrefix}lookup-misses/cro/`))).toBe(false);
  });

  it('prunes expired CRO misses across pages and only lists the CRO prefix', async () => {
    const now = new Date('2026-11-23T12:00:00.000Z').getTime();
    const prefix = `${propertyPriceRegisterPrefix}lookup-misses/cro/`;
    const expired = { key: `${prefix}old.json`, uploaded: new Date(now - 86_400_000) } as R2Object;
    const fresh = { key: `${prefix}v2/recent.json`, uploaded: new Date(now - 86_399_999) } as R2Object;
    const otherExpired = { key: `${prefix}v2/old.json`, uploaded: expired.uploaded } as R2Object;
    const list = vi.fn<R2Bucket['list']>()
      .mockResolvedValueOnce({ objects: [expired, fresh], truncated: true, cursor: 'next', delimitedPrefixes: [] })
      .mockResolvedValueOnce({ objects: [otherExpired], truncated: false, delimitedPrefixes: [] });
    const remove = vi.fn<R2Bucket['delete']>().mockResolvedValue(undefined);
    await pruneCroEircodeLookupMisses({ list, delete: remove }, now);
    expect(list.mock.calls.map(([options]) => ({ prefix: options?.prefix, cursor: options?.cursor })))
      .toEqual([{ prefix, cursor: undefined }, { prefix, cursor: 'next' }]);
    expect(remove.mock.calls).toEqual([[[expired.key]], [[otherExpired.key]]]);
  });

  it('resolves imported addresses locally with their provenance without replacing register matches', async () => {
    const { env } = await environment();
    const files = new MemoryR2();
    await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, registerZip([
      row('12/09/2025', '1 EXAMPLE ROAD, NAAS', 'Kildare', '656,000.00', 'W91 AAA1'),
    ]), source());
    const signal = new AbortController().signal;
    await cacheEircodeAddress(env.DB, {
      eircode: 'W91Y04D', address: 'Example House, Naas', county: 'Kildare', latitude: 53.2, longitude: -6.6,
      source: 'openstreetmap', source_url: 'https://www.openstreetmap.org/copyright', source_version: 'snapshot',
      source_record_reference: 'node/123', source_published_at: source().checkedAt,
      details: { coordinateSource: 'OpenStreetMap contributors', attribution: 'OpenStreetMap contributors' },
    });
    const fetcher = vi.fn<typeof fetch>();
    await expect(lookupEircode({ eircode: 'W91 Y04D', local_only: true }, files, signal, env.DB, fetcher)).resolves.toMatchObject({
      outcome: 'matched', source: 'openstreetmap', source_url: 'https://www.openstreetmap.org/copyright',
      match: { address: 'Example House, Naas', source_record_reference: 'node/123',
        coordinates: { latitude: 53.2, longitude: -6.6, source: 'OpenStreetMap contributors' } },
    });
    expect(fetcher).not.toHaveBeenCalled();
    await cacheEircodeAddress(env.DB, {
      eircode: 'W91X0T2', address: 'Example shop, Naas', county: 'Kildare', latitude: null, longitude: null,
      source: 'tailte_valuation', source_url: 'https://tailte.ie/home/api/', source_version: 'snapshot',
      source_record_reference: '1234', source_published_at: source().checkedAt,
      details: { attribution: 'Tailte Éireann, CC BY 4.0', recordType: 'commercial rateable property',
        valuationPublicationDate: '29/06/2026' },
    });
    await expect(lookupEircode({ eircode: 'W91 X0T2', local_only: true }, files, signal, env.DB, fetcher)).resolves.toMatchObject({
      outcome: 'matched', source: 'tailte_valuation', match: { source_record_reference: '1234',
        attribution: 'Tailte Éireann, CC BY 4.0', record_type: 'commercial rateable property',
        valuation_publication_date: '29/06/2026' },
    });
    await expect(lookupEircode({ eircode: 'W91 AAA1' }, files, signal, env.DB, fetcher)).resolves.toMatchObject({
      outcome: 'matched', source: 'property_price_register', match: { address: '1 EXAMPLE ROAD, NAAS' },
    });
    vi.spyOn(files, 'get').mockRejectedValueOnce(new Error('manifest unavailable'));
    await expect(lookupEircode({ eircode: 'W91 Y04D' }, files, signal, env.DB, fetcher)).resolves.toMatchObject({
      outcome: 'matched', source: 'openstreetmap',
    });
    await cacheEircodeAddress(env.DB, {
      eircode: 'W91X0T2', address: 'Example shop, Naas', county: null, latitude: null, longitude: null,
      source: 'tailte_valuation', source_url: 'https://tailte.ie/home/api/', source_version: 'snapshot',
      source_record_reference: '1234', source_published_at: source().checkedAt,
      details: { attribution: {}, recordType: 12, valuationPublicationDate: ['29/06/2026'] },
    });
    await expect(lookupEircode({ eircode: 'W91 X0T2', local_only: true }, files, signal, env.DB, fetcher))
      .resolves.toMatchObject({ outcome: 'matched',
        match: { attribution: null, record_type: null, valuation_publication_date: null } });
  });

  it('caches a busy CRO match with the full evidence and a reference that fits D1', async () => {
    const { db, env } = await environment();
    const files = new MemoryR2();
    await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, registerZip([
      row('12/09/2025', '1 EXAMPLE ROAD, NAAS', 'Kildare', '656,000.00', 'W91 AAA1'),
    ]), source());
    const companyNumbers = Array.from({ length: 101 }, (_, index) => 100000 + index);
    const fetcher = vi.fn<typeof fetch>(async input => {
      const url = new URL(input instanceof Request ? input.url : input);
      const offset = Number(url.searchParams.get('offset'));
      return Response.json({ success: true, result: {
        resource_id: '3fef41bc-b8f4-4b10-8434-ce51c29b1bba', total: companyNumbers.length,
        records: companyNumbers.slice(offset, offset + 100).map(company_num => ({
          company_num, eircode: 'W91 Y04D', company_address_1: 'Example House',
          company_address_2: 'Naas', company_address_3: null, company_address_4: null,
        })),
      } });
    });
    const signal = new AbortController().signal;
    await expect(lookupEircode({ eircode: 'W91 Y04D' }, files, signal, env.DB, fetcher))
      .resolves.toMatchObject({ outcome: 'matched', cache_status: 'updated' });
    const record = db.raw.prepare('SELECT source_record_reference,details_json FROM eircode_address_cache WHERE eircode=?')
      .get('W91Y04D')!;
    expect(record.source_record_reference).toEqual(expect.stringContaining('(101 total)'));
    expect(JSON.parse(String(record.details_json))).toEqual({ companyNumbers });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('writes exact CRO fallback matches to D1, reuses them and audits register supersession', async () => {
    const { db, env } = await environment();
    const files = new MemoryR2();
    const first = await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, registerZip([
      row('12/09/2025', '1 EXAMPLE ROAD, NAAS', 'Kildare', '656,000.00', 'W91 AAA1'),
    ]), source());
    const signal = new AbortController().signal;
    let street = 'An Example Road';
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({
      success: true, result: { resource_id: '3fef41bc-b8f4-4b10-8434-ce51c29b1bba', total: 1, records: [{
        company_num: 111222, eircode: 'W91 Y04D', company_address_1: 'Example House',
        company_address_2: street, company_address_3: 'Naas', company_address_4: 'Kildare',
      }] },
    }));
    const lookup = () => lookupEircode({ eircode: 'W91 Y04D' }, files, signal, env.DB, fetcher);
    const query = () => db.raw.prepare('SELECT * FROM eircode_address_cache WHERE eircode=?').get('W91Y04D')!;
    await expect(lookupEircode({ eircode: 'W91 Y04D', local_only: true }, files, signal, env.DB, fetcher))
      .resolves.toMatchObject({ outcome: 'no_match' });
    expect(fetcher).not.toHaveBeenCalled();
    await expect(lookup()).resolves.toMatchObject({ outcome: 'matched', source: 'cro_registered_office', cache_status: 'updated',
      match: { address: 'Example House, An Example Road, Naas, Kildare', source_record_reference: '111222' } });
    expect(query()).toMatchObject({ source: 'cro_registered_office', source_record_reference: '111222', revision: 1 });
    await expect(lookup()).resolves.toMatchObject({ outcome: 'matched', source: 'cro_registered_office' });
    await expect(lookupEircode({ eircode: 'W91 Y04D', local_only: true }, files, signal, env.DB, fetcher))
      .resolves.toMatchObject({ outcome: 'matched', source: 'cro_registered_office', cache_status: 'hit',
        cro: { outcome: 'matched' } });
    expect(fetcher).toHaveBeenCalledTimes(1);

    db.raw.prepare('UPDATE eircode_address_cache SET created_at=1,verified_at=2').run();
    await expect(lookup()).resolves.toMatchObject({ outcome: 'matched', source: 'cro_registered_office' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(query().revision).toBe(1);
    expect(query().verified_at).toBeGreaterThan(2);

    street = 'A New Road';
    db.raw.prepare('UPDATE eircode_address_cache SET verified_at=2').run();
    await expect(lookup()).resolves.toMatchObject({
      outcome: 'matched', match: { address: 'Example House, A New Road, Naas, Kildare' },
    });
    expect(query()).toMatchObject({ source: 'cro_registered_office', revision: 2 });

    await importPropertyPriceRegisterArchive(files as unknown as R2Bucket, registerZip([
      row('12/09/2025', 'EXAMPLE HOUSE, AN EXAMPLE ROAD, NAAS', 'Kildare', '656,000.00', 'W91 Y04D'),
    ]), source('2026-11-21T07:37:00.000Z'), await files.get(propertyPriceRegisterManifestKey), first.manifest);
    await expect(lookup()).resolves.toMatchObject({ outcome: 'matched', source: 'property_price_register' });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(query()).toMatchObject({ source: 'property_price_register', revision: 3 });
    expect(JSON.parse(String(query().history_json))).toMatchObject([
      { source: 'cro_registered_office', address: 'Example House, An Example Road, Naas, Kildare', revision: 1 },
      { source: 'cro_registered_office', address: 'Example House, A New Road, Naas, Kildare', revision: 2 },
    ]);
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
