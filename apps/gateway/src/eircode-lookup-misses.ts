import { sha256Hex } from './security.js';
import { propertyPriceRegisterPrefix } from './property-price-register-snapshot.js';

export type EircodeMissStore = Pick<R2Bucket, 'get'> & {
  put?(key: string, value: string): Promise<unknown>;
};
const croMissPrefix = `${propertyPriceRegisterPrefix}lookup-misses/cro/`;
const croMissLifetimeMs = 24 * 60 * 60 * 1000;

async function missKey(eircode: string, snapshotId?: string) {
  const digest = await sha256Hex(new TextEncoder().encode(eircode));
  // Earlier CRO queries omitted mixed-case values and could cache false misses.
  const prefix = snapshotId ? `${propertyPriceRegisterPrefix}snapshots/${snapshotId}/lookup-misses/` : `${croMissPrefix}v2/`;
  return `${prefix}${digest}.json`;
}

export async function hasEircodeLookupMiss(files: EircodeMissStore, eircode: string, snapshotId?: string) {
  try {
    const object = await files.get(await missKey(eircode, snapshotId));
    if (!object || object.size > 128) return false;
    const record = await object.json<{ outcome?: string; checkedAt?: number }>();
    const now = Date.now();
    return record?.outcome === 'no_match' && typeof record.checkedAt === 'number'
      && record.checkedAt <= now && (snapshotId !== undefined || now - record.checkedAt < croMissLifetimeMs);
  } catch {
    return false;
  }
}

export async function recordEircodeLookupMiss(files: EircodeMissStore, eircode: string, snapshotId?: string) {
  try {
    await files.put?.(await missKey(eircode, snapshotId), JSON.stringify({ outcome: 'no_match', checkedAt: Date.now() }));
  } catch {
    // Cache writes must not change the lookup outcome.
  }
}

export async function pruneCroEircodeLookupMisses(files: Pick<R2Bucket, 'list' | 'delete'>, now = Date.now()) {
  let cursor: string | undefined;
  do {
    const page = await files.list({ prefix: croMissPrefix, cursor, limit: 1_000 });
    const expired = page.objects.filter(object => now - object.uploaded.getTime() >= croMissLifetimeMs);
    if (expired.length) await files.delete(expired.map(object => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}
