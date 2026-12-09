import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const activeBuild = new AsyncLocalStorage();
const defaultLockPath = resolve('.data/frontend-build.lock.d');

/** @param {unknown} error @param {string} code */
function hasCode(error, code) {
  return error instanceof Error && 'code' in error && error.code === code;
}

/** @param {string} path */
async function removeAbandonedLock(path) {
  try {
    const entries = await readdir(path);
    if (entries.length === 0) return true;
    if (entries.length !== 1) return false;
    const owner = /^(\d+)-[0-9a-f-]{36}$/u.exec(entries[0]);
    const pid = Number(owner?.[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647) return false;
    try {
      process.kill(pid, 0);
      // The pid is alive, but it may have been recycled after the owner died
      // (PID reuse would otherwise keep a stale lock forever). If `ps` can
      // identify the process and it is not a Node.js build, treat the lock as
      // abandoned. Inconclusive answers fail safe: keep the lock.
      try {
        const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (command && !/\b(node|bun|deno)\b/u.test(command)) {
          await unlink(join(path, entries[0]));
          return true;
        }
      } catch { /* ps unavailable or raced exit: keep the lock */ }
      return false;
    } catch (error) {
      if (!hasCode(error, 'ESRCH')) return false;
    }
    // Only remove this owner's marker. A delayed reaper cannot touch a new
    // owner's non-empty directory or marker after the directory is replaced.
    await unlink(join(path, entries[0]));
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
  const candidate = await mkdtemp(`${lockPath}.`);
  const owner = `${process.pid}-${randomUUID()}`;
  let acquired = false;
  try {
    await writeFile(join(candidate, owner), JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), { mode: 0o600 });
    // A complete, non-empty directory is published atomically. On POSIX
    // rename can replace an empty directory but cannot replace a live lock.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(candidate, lockPath);
        break;
      } catch (error) {
        if (!hasCode(error, 'EEXIST') && !hasCode(error, 'ENOTEMPTY')) throw error;
        if (attempt === 0 && await removeAbandonedLock(lockPath)) continue;
        throw new Error('Another frontend build or release is already in progress. Wait for it to finish before retrying.', { cause: error });
      }
    }
    acquired = true;
    return await activeBuild.run(lockPath, operation);
  } finally {
    if (acquired) {
      await unlink(join(lockPath, owner));
      await rmdir(lockPath).catch(error => {
        if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ENOTEMPTY') && !hasCode(error, 'EEXIST')) throw error;
      });
    } else {
      await rm(candidate, { recursive: true, force: true });
    }
  }
}
