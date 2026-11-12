import { now } from './security.js';
import type { Env } from './types.js';

export async function deleteEstateStorageObject(
  env: Pick<Env, 'DB' | 'FILES'>,
  organisationId: string,
  storageKey: string,
  bytes: number,
): Promise<void> {
  try {
    await env.FILES.delete(storageKey);
  } catch {
    await env.DB.prepare(
      'INSERT OR IGNORE INTO estate_storage_deletions(storage_key,organisation_id,bytes,created_at) VALUES(?,?,?,?)',
    ).bind(storageKey, organisationId, bytes, now()).run();
  }
}
