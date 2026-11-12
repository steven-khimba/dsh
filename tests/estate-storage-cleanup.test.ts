import { afterEach, describe, expect, it, vi } from 'vitest';
import { deleteEstateStorageObject } from '../apps/gateway/src/estate-storage-cleanup.js';
import type { Env } from '../apps/gateway/src/types.js';

function fixture() {
  const run = vi.fn().mockResolvedValue(undefined);
  const bind = vi.fn(() => ({ run }));
  const prepare = vi.fn(() => ({ bind }));
  const deleteObject = vi.fn().mockResolvedValue(undefined);
  const env = { DB: { prepare }, FILES: { delete: deleteObject } } as unknown as Pick<Env, 'DB' | 'FILES'>;
  return { env, deleteObject, prepare, bind, run };
}

afterEach(() => vi.restoreAllMocks());

describe('estate storage cleanup', () => {
  it('deletes the object without creating a retry record when R2 succeeds', async () => {
    const { env, deleteObject, prepare } = fixture();

    await deleteEstateStorageObject(env, 'org-a', 'estate/private/object', 42);

    expect(deleteObject).toHaveBeenCalledWith('estate/private/object');
    expect(prepare).not.toHaveBeenCalled();
  });

  it('records a retry with the same object metadata when R2 fails', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_234_000);
    const { env, deleteObject, prepare, bind, run } = fixture();
    deleteObject.mockRejectedValueOnce(new Error('R2 unavailable'));

    await deleteEstateStorageObject(env, 'org-a', 'estate/private/object', 42);

    expect(prepare).toHaveBeenCalledWith(
      'INSERT OR IGNORE INTO estate_storage_deletions(storage_key,organisation_id,bytes,created_at) VALUES(?,?,?,?)',
    );
    expect(bind).toHaveBeenCalledWith('estate/private/object', 'org-a', 42, 1234);
    expect(run).toHaveBeenCalledOnce();
  });

  it('propagates a retry-record failure after R2 deletion fails', async () => {
    const { env, deleteObject, run } = fixture();
    const databaseError = new Error('D1 unavailable');
    deleteObject.mockRejectedValueOnce(new Error('R2 unavailable'));
    run.mockRejectedValueOnce(databaseError);

    await expect(deleteEstateStorageObject(env, 'org-a', 'estate/private/object', 42)).rejects.toBe(databaseError);
  });
});
