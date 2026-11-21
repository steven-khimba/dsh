const MAX_DETAILS_BYTES = 16 * 1024;

export interface EircodeCacheRecord {
  eircode: string;
  address: string;
  county: string | null;
  latitude: number | null;
  longitude: number | null;
  source: string;
  source_url: string;
  source_version: string;
  source_record_reference: string;
  source_published_at: string;
  details: Record<string, unknown>;
}

type CachedAddress = Pick<EircodeCacheRecord, 'latitude' | 'longitude'> & { details_json: string };
type AddressDatabase = Pick<D1Database, 'prepare'>;

export function readCachedEircodeAddress(db: AddressDatabase, eircode: string, source: string, version: string) {
  return db.prepare(`SELECT latitude,longitude,details_json FROM eircode_address_cache
    WHERE eircode=? AND source=? AND source_version=?`).bind(eircode, source, version).first<CachedAddress>();
}

export async function cacheEircodeAddress(db: AddressDatabase, record: EircodeCacheRecord) {
  const details = JSON.stringify(record.details);
  if (new TextEncoder().encode(details).length > MAX_DETAILS_BYTES) return;
  // An older snapshot must never replace a newer result. A single statement
  // preserves the previous revision and updates the current result together.
  await db.prepare(`
    INSERT INTO eircode_address_cache(
      eircode,address,county,latitude,longitude,source,source_url,source_version,
      source_record_reference,source_published_at,details_json,created_at,verified_at,revision,history_json
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,unixepoch(),unixepoch(),1,'[]')
    ON CONFLICT(eircode) DO UPDATE SET
      history_json=json_insert(
        CASE WHEN json_array_length(history_json)>=24 THEN json_remove(history_json,'$[0]') ELSE history_json END,
        '$[#]',json_object(
          'revision',revision,'verified_at',verified_at,'superseded_at',excluded.verified_at,
          'address',address,'county',county,'latitude',latitude,'longitude',longitude,
          'source',source,'source_url',source_url,'source_version',source_version,
          'source_record_reference',source_record_reference,'source_published_at',source_published_at,
          'details',json(details_json)
        )
      ),
      address=excluded.address,county=excluded.county,latitude=excluded.latitude,longitude=excluded.longitude,
      source=excluded.source,source_url=excluded.source_url,source_version=excluded.source_version,
      source_record_reference=excluded.source_record_reference,source_published_at=excluded.source_published_at,
      details_json=excluded.details_json,verified_at=excluded.verified_at,revision=revision+1
    WHERE excluded.source_published_at>=source_published_at
      AND (excluded.address IS NOT address OR excluded.county IS NOT county
        OR excluded.latitude IS NOT latitude OR excluded.longitude IS NOT longitude
        OR excluded.source IS NOT source OR excluded.source_url IS NOT source_url
        OR excluded.source_version IS NOT source_version OR excluded.source_record_reference IS NOT source_record_reference
        OR excluded.details_json IS NOT details_json)
  `).bind(
    record.eircode, record.address, record.county, record.latitude, record.longitude,
    record.source, record.source_url, record.source_version, record.source_record_reference, record.source_published_at, details,
  ).run();
}
