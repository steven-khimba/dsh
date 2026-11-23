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
export const croRegisteredOfficeSource = 'cro_registered_office';
export const importedEircodeSources = [
  'cro_company_register_bulk', 'department_education_schools', 'fingal_garda_stations',
  'national_planning_register', 'nbco_applications', 'nbco_commencement',
  'openstreetmap', 'benefacts_nonprofits_2023', 'daft_listings', 'tailte_valuation',
  'psra_commercial_leases', 'hiqa_nursing_homes', 'dublin_fire_brigade', 'fingal_fire_stations',
  'psi_pharmacy_register', 'psra_property_services', 'riai_practice_directory', 'law_society_firms',
  'chartered_accountants_firms', 'council_gis_address', 'revenue_auto_fuel',
  'failte_accommodation', 'failte_attractions',
] as const;

export function readCachedEircodeAddress(db: AddressDatabase, eircode: string, source: string, version: string) {
  return db.prepare(`SELECT latitude,longitude,details_json FROM eircode_address_cache
    WHERE eircode=? AND source=? AND source_version=?`).bind(eircode, source, version).first<CachedAddress>();
}

export async function readFreshCroAddress(db: AddressDatabase, eircode: string) {
  return db.prepare(`SELECT address,source_url,source_record_reference,verified_at FROM eircode_address_cache
    WHERE eircode=? AND source=? AND verified_at>=unixepoch()-86400`)
    .bind(eircode, croRegisteredOfficeSource)
    .first<Pick<EircodeCacheRecord, 'address' | 'source_url' | 'source_record_reference'> & { verified_at: number }>();
}

export async function readImportedEircodeAddress(db: AddressDatabase, eircode: string) {
  return db.prepare(`SELECT address,county,latitude,longitude,source,source_url,source_version,
    source_record_reference,source_published_at,verified_at,details_json FROM eircode_address_cache
    WHERE eircode=? AND source IN (${importedEircodeSources.map(() => '?').join(',')})`)
    .bind(eircode, ...importedEircodeSources)
    .first<Omit<EircodeCacheRecord, 'details'> & { verified_at: number; details_json: string }>();
}

export async function cacheEircodeAddress(db: AddressDatabase, record: EircodeCacheRecord) {
  const details = JSON.stringify(record.details);
  if (new TextEncoder().encode(details).length > MAX_DETAILS_BYTES) return false;
  // An older snapshot must never replace a newer result. A single statement
  // preserves the previous revision and updates the current result together.
  const result = await db.prepare(`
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
    WHERE (excluded.source_published_at>source_published_at
      OR (excluded.source_published_at=source_published_at
        AND (excluded.source=source OR excluded.source='property_price_register')))
      AND (excluded.address IS NOT address OR excluded.county IS NOT county
        OR excluded.latitude IS NOT latitude OR excluded.longitude IS NOT longitude
        OR excluded.source IS NOT source OR excluded.source_url IS NOT source_url
        OR excluded.source_version IS NOT source_version OR excluded.source_record_reference IS NOT source_record_reference
        OR excluded.details_json IS NOT details_json)
  `).bind(
    record.eircode, record.address, record.county, record.latitude, record.longitude,
    record.source, record.source_url, record.source_version, record.source_record_reference, record.source_published_at, details,
  ).run();
  if (record.source === croRegisteredOfficeSource && result.meta.changes === 0) {
    const reverified = await db.prepare(`UPDATE eircode_address_cache SET verified_at=max(verified_at,unixepoch()),
      source_published_at=max(source_published_at,?)
      WHERE eircode=? AND source=? AND source_version=? AND source_published_at<=?`)
      .bind(record.source_published_at, record.eircode, record.source, record.source_version, record.source_published_at).run();
    return reverified.meta.changes > 0;
  }
  return result.meta.changes > 0;
}
