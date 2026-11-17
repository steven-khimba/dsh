import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkPicomatch } from '../scripts/patch-picomatch.mjs';

const require = createRequire(import.meta.url);
const picomatch = require('picomatch') as (pattern: string, options?: { maxExtglobRecursion?: boolean }) => (value: string) => boolean;

describe('local picomatch security patch', () => {
  it('verifies all installed copies and reapplies without changes', async () => {
    await expect(checkPicomatch()).resolves.toBeUndefined();
    await expect(checkPicomatch({ verify: false })).resolves.toBeUndefined();
    await expect(checkPicomatch()).resolves.toBeUndefined();
  });

  it('interprets repeating extglobs as literals even with unlimited nesting configured', () => {
    for (const pattern of ['+(release)', '*(draft)']) {
      const matches = picomatch(pattern, { maxExtglobRecursion: false });
      expect(matches(pattern)).toBe(true);
      expect(matches('releasedraft')).toBe(false);
    }
  });

  it('preserves conventional globs and non-repeating extglobs', () => {
    expect(picomatch('docs/**/*.{md,txt}')('docs/guide/start.md')).toBe(true);
    expect(picomatch('docs/**/*.{md,txt}')('docs/guide/start.js')).toBe(false);
    expect(picomatch('docs/@(draft|release).md')('docs/release.md')).toBe(true);
    expect(picomatch('docs/@(draft|release).md')('docs/archive.md')).toBe(false);
  });

  it('omits only an uninstalled development copy and fails on parser drift', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-picomatch-'));
    const paths = [
      'node_modules/picomatch/lib/parse.js',
      'node_modules/@deepseek-ai/dsh-client-ui-sidebar-right/lib/client.js',
    ];
    try {
      await copyFile('package-lock.json', join(root, 'package-lock.json'));
      for (const path of paths) {
        const target = join(root, path);
        await mkdir(dirname(target), { recursive: true });
        await copyFile(path, target);
      }
      await expect(checkPicomatch({ root, omitDevelopment: true })).resolves.toBeUndefined();
      await expect(checkPicomatch({ root })).rejects.toThrow('playwright');
      await appendFile(join(root, paths[0]!), '\n');
      await expect(checkPicomatch({ root, verify: false, omitDevelopment: true })).rejects.toThrow('Unrecognised picomatch parser');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects additional standalone resolutions before applying the patch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-picomatch-lock-'));
    try {
      const lock = JSON.parse(await readFile('package-lock.json', 'utf8')) as {
        packages: Record<string, { name?: string; version?: string }>;
      };
      for (const [path, entry] of [
        ['node_modules/another-dependency/node_modules/picomatch', { version: '4.0.7' }],
        ['node_modules/picomatch-alias', { name: 'picomatch', version: '4.0.7' }],
      ] as const) {
        await writeFile(join(root, 'package-lock.json'), JSON.stringify({ packages: { ...lock.packages, [path]: entry } }));
        await expect(checkPicomatch({ root, verify: false })).rejects.toThrow('Unexpected standalone picomatch resolutions');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
