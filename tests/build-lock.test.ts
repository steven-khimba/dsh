import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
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
    expect((await readdir(path))[0]).toMatch(new RegExp(`^${process.pid}-`));
    await expect(withFrontendBuildLock(async () => undefined, path)).rejects.toThrow('Another frontend build or release is already in progress.');
    release?.();
    await owner;
    await expect(readdir(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('recovers a lock whose owner process no longer exists', async () => {
    const path = await lockFixture();
    await mkdir(path);
    await writeFile(join(path, '2147483647-00000000-0000-0000-0000-000000000000'), '');
    await expect(withFrontendBuildLock(async () => 'built', path)).resolves.toBe('built');
  });

  it('keeps ownership exclusive when several contenders recover a dead build', async () => {
    const path = await lockFixture();
    await mkdir(path);
    await writeFile(join(path, '2147483647-00000000-0000-0000-0000-000000000000'), '');
    let active = 0;
    let peak = 0;
    const results = await Promise.allSettled(Array.from({ length: 24 }, () => withFrontendBuildLock(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await setTimeout(25);
      active -= 1;
    }, path)));
    expect(results.some(result => result.status === 'fulfilled')).toBe(true);
    expect(peak).toBe(1);
  });
});
