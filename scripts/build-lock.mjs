import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const activeBuild = new AsyncLocalStorage();
const defaultLockPath = resolve('.data/frontend-build.lock');

/** @param {unknown} error @param {string} code */
function hasCode(error, code) {
  return error instanceof Error && 'code' in error && error.code === code;
}

/** @param {string} path */
async function removeAbandonedLock(path) {
  try {
    const owner = JSON.parse(await readFile(path, 'utf8'));
    if (typeof owner.pid !== 'number' || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
    try {
      process.kill(owner.pid, 0);
      return false;
    } catch (error) {
      if (!hasCode(error, 'ESRCH')) return false;
    }
    await unlink(path);
    return true;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return true;
    return false;
  }
}

/**
 * Serialise every producer of the mutable dist/frontend tree. Deployment keeps
 * this lock from the final rebuild through Wrangler's asset upload, so another
 * local check cannot remove the native workspace shell after it was audited.
 *
 * Calls nested in the same async build are re-entrant; unrelated calls, even in
 * the same process, still contend on the filesystem lock.
 *
 * @template T
 * @param {() => Promise<T>} operation
 * @param {string} [lockPath]
 * @returns {Promise<T>}
 */
export async function withFrontendBuildLock(operation, lockPath = defaultLockPath) {
  if (activeBuild.getStore() === lockPath) return operation();
  await mkdir(dirname(lockPath), { recursive: true });
  let handle;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      handle = await open(lockPath, 'wx', 0o600);
      break;
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      if (attempt === 0 && await removeAbandonedLock(lockPath)) continue;
      throw new Error('Another frontend build or release is already in progress. Wait for it to finish before retrying.', { cause: error });
    }
  }
  if (!handle) throw new Error('Could not acquire the frontend build lock.');
  try {
    await handle.writeFile(`${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`);
    return await activeBuild.run(lockPath, operation);
  } finally {
    await handle.close();
    await unlink(lockPath).catch(error => {
      if (!hasCode(error, 'ENOENT')) throw error;
    });
  }
}
