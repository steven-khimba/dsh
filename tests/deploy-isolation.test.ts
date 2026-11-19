import { readFile, writeFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { command } from '../scripts/config.mjs';
import { deploy } from '../scripts/deploy.mjs';

const { preflight } = vi.hoisted(() => ({ preflight: vi.fn<(environment: string, outputPath?: string) => Promise<unknown>>() }));
vi.mock('../scripts/config.mjs', () => ({ command: vi.fn() }));
vi.mock('../scripts/preflight.mjs', () => ({ preflight }));
vi.mock('../scripts/database-schema.mjs', () => ({ verifyDatabaseSchema: async () => undefined }));
vi.mock('../scripts/check-dist.mjs', () => ({ auditDist: async () => [], auditFrontend: async () => [] }));
vi.mock('../scripts/build-lock.mjs', () => ({ withFrontendBuildLock: async (operation: () => Promise<void>) => operation() }));

afterEach(() => vi.unstubAllGlobals());

it('keeps the qualified deployment config isolated from another preflight', async () => {
  const paths: string[] = [];
  preflight.mockImplementation(async (_environment, path = '.wrangler.production.json') => {
    paths.push(path);
    await writeFile(path, 'unqualified');
    if (paths.length === 2) throw new Error('Second preflight failed');
    return {
      path,
      settings: { appOrigin: 'https://office.example.test', setupOnly: false },
      secret: { values: {} },
    };
  });
  vi.stubGlobal('fetch', async () => Response.json({ service: 'dsh-office', setupRequired: false }));

  await deploy('production', false, false, async path => {
    await writeFile(path, 'qualified');
    await expect(deploy('production', false, false)).rejects.toThrow('Second preflight failed');
    await expect(readFile(path, 'utf8')).resolves.toBe('qualified');
  });

  expect(new Set(paths).size).toBe(2);
  expect(command).toHaveBeenCalledWith(expect.arrayContaining(['--config', paths[0]]));
  for (const path of paths) await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
});
