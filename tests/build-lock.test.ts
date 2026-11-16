import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { withFrontendBuildLock } from '../scripts/build-lock.mjs';

const roots: string[] = [];

async function lockFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-build-lock-'));
  roots.push(root);
  return join(root, 'frontend.lock');
}

describe('frontend build lock', () => {
  afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

  it('is re-entrant for one build and rejects an unrelated concurrent producer', async () => {
    const path = await lockFixture();
    let release: (() => void) | undefined;
    let entered: (() => void) | undefined;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const owner = withFrontendBuildLock(async () => {
      entered?.();
      await expect(withFrontendBuildLock(async () => 'nested', path)).resolves.toBe('nested');
      await blocked;
    }, path);
    await ready;
    await expect(readFile(path, 'utf8')).resolves.toContain(`"pid":${process.pid}`);
    await expect(withFrontendBuildLock(async () => undefined, path)).rejects.toThrow('Another frontend build or release is already in progress.');
    release?.();
    await owner;
    await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('recovers a lock whose owner process no longer exists', async () => {
    const path = await lockFixture();
    await writeFile(path, JSON.stringify({ pid: 2_147_483_647 }));
    await expect(withFrontendBuildLock(async () => 'built', path)).resolves.toBe('built');
  });
});
