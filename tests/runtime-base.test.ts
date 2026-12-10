import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { registryCredentials, registryHasImage, runtimeBaseFiles, runtimeBaseFingerprint, runtimeBaseTag } from '../scripts/runtime-base.mjs';

describe('runtime dependency base', () => {
  it('prepares the local base before development starts Wrangler', async () => {
    const manifest = JSON.parse(await readFile('package.json', 'utf8')) as { scripts: { dev: string } };
    expect(manifest.scripts.dev.split(' && ')).toEqual([
      'npm run build:packages',
      'node scripts/runtime-base.mjs',
      'node scripts/run.mjs wrangler dev --config wrangler.jsonc',
    ]);
  });

  it('keeps dependencies in the reusable image and application code in the thin image', async () => {
    const [base, application, nodeVersion, pythonVersion] = await Promise.all([
      readFile('runtime/Dockerfile.base', 'utf8'),
      readFile('runtime/Dockerfile', 'utf8'),
      readFile('.node-version', 'utf8'),
      readFile('.python-version', 'utf8'),
    ]);
    expect(base).toContain(`FROM python:${pythonVersion.trim()}-slim-trixie AS python-runtime\n`);
    expect(base).toContain(`\nFROM node:${nodeVersion.trim()}-trixie-slim\n`);
    expect(base).toContain('RUN npm ci --omit=dev');
    expect(base).toContain('COPY scripts/patch-picomatch.mjs scripts/guard-filesystem.mjs scripts/');
    expect(runtimeBaseFiles).toContain('scripts/guard-filesystem.mjs');
    expect(base).toContain('pip install --no-cache-dir');
    expect(base).toMatch(/^# Refresh: \d{4}-\d{2}-\d{2}$/mu);
    expect(application).toMatch(/^ARG DSH_RUNTIME_BASE_IMAGE=dsh-office-runtime-base:local\nFROM \$\{DSH_RUNTIME_BASE_IMAGE\}/u);
    expect(application).not.toContain('apt-get');
    expect(application).not.toContain('pip install');
    expect(application).not.toContain('npm ci');
  });

  it('fingerprints every dependency input with stable framing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-runtime-base-'));
    try {
      for (const [index, path] of runtimeBaseFiles.entries()) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), `fixture-${String(index)}`);
      }
      const first = await runtimeBaseFingerprint(root);
      expect(first).toMatch(/^[a-f0-9]{64}$/u);
      await writeFile(join(root, runtimeBaseFiles.at(-1)!), 'changed');
      expect(await runtimeBaseFingerprint(root)).not.toBe(first);
      expect(runtimeBaseTag(first)).toBe(`dsh-office-runtime-base:${first}`);
      expect(() => runtimeBaseTag(createHash('sha256').update('short').digest('hex').slice(1))).toThrow('SHA-256');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('recognises only the exact registry repository and fingerprint tag', () => {
    const source = JSON.stringify([{ name: 'dsh-office-runtime-base', tags: ['one', 'two'] }]);
    expect(registryHasImage(source, 'dsh-office-runtime-base', 'two')).toBe(true);
    expect(registryHasImage(source, 'dsh-office-runtime-base', 'three')).toBe(false);
    expect(registryHasImage(source, 'another-repository', 'two')).toBe(false);
    expect(() => registryHasImage('{', 'dsh-office-runtime-base', 'two')).toThrow('unreadable');
    expect(() => registryHasImage('[{"name":"dsh-office-runtime-base","tags":[1]}]', 'dsh-office-runtime-base', 'two')).toThrow('invalid');
  });

  it('accepts only complete temporary registry credentials', () => {
    expect(registryCredentials('{"username":"short-lived","password":"secret"}')).toEqual({ username: 'short-lived', password: 'secret' });
    for (const source of ['{', '{}', '{"username":"user"}', '{"username":"","password":"secret"}']) {
      expect(() => registryCredentials(source)).toThrow();
    }
  });
});
