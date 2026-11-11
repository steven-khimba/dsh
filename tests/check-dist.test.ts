import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auditDist } from '../scripts/check-dist.mjs';

const roots: string[] = [];
const PACKAGES: Record<string, string[]> = {
  'estate-agents': ['dist/index.js', 'dist/contracts.js', 'dist/client.js'],
  'crm-tools': ['dist/index.js', 'dist/manifest.js'],
  'hosted-office': ['dist/index.js', 'dist/client/index.js'],
};

async function fixture(mutator?: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-dist-'));
  roots.push(root);
  const past = new Date(Date.now() - 60_000);
  for (const [name, outputs] of Object.entries(PACKAGES)) {
    await mkdir(join(root, 'packages', name, 'src'), { recursive: true });
    await mkdir(join(root, 'packages', name, 'dist', 'client'), { recursive: true });
    const source = join(root, 'packages', name, 'src', 'index.ts');
    await writeFile(source, 'export {};\n');
    await utimes(source, past, past);
    for (const output of outputs) {
      const banner = output === 'dist/client/index.js' && name === 'hosted-office'
        ? '/*! dsh-email — MIT licensed native client factory */\n' : '';
      await writeFile(join(root, 'packages', name, output), `${banner}export {};\n`);
    }
  }
  await mutator?.(root);
  return root;
}

describe('dist freshness gate', () => {
  afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

  it('accepts present, fresh, importable outputs', async () => {
    await expect(auditDist(await fixture())).resolves.toEqual([]);
  });

  it('rejects a missing shipped output', async () => {
    const root = await fixture(async base => { await rm(join(base, 'packages/estate-agents/dist/contracts.js')); });
    const errors = await auditDist(root);
    expect(errors.some(error => error.includes('Missing build output packages/estate-agents/dist/contracts.js'))).toBe(true);
  });

  it('rejects outputs older than their sources', async () => {
    const future = new Date(Date.now() + 60_000);
    const root = await fixture(async base => { await utimes(join(base, 'packages/crm-tools/src/index.ts'), future, future); });
    const errors = await auditDist(root);
    expect(errors.some(error => error.includes('Stale build output for crm-tools'))).toBe(true);
  });

  it('rejects an output that does not load', async () => {
    const root = await fixture(async base => { await writeFile(join(base, 'packages/hosted-office/dist/index.js'), 'throw new Error("boom");\n'); });
    const errors = await auditDist(root);
    expect(errors.some(error => error.includes('packages/hosted-office/dist/index.js does not load'))).toBe(true);
  });
});
