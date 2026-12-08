import { readFile, writeFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { command } from '../scripts/config.mjs';
import { assertDeploymentHealth, deploy } from '../scripts/deploy.mjs';
import upstreamVersion from '../upstream.lock.json';

const { preflight } = vi.hoisted(() => ({
  preflight: vi.fn<(environment: string, outputPath?: string, releaseId?: string) => Promise<unknown>>(),
}));
vi.mock('../scripts/config.mjs', () => ({ command: vi.fn() }));
vi.mock('../scripts/preflight.mjs', () => ({ preflight }));
vi.mock('../scripts/database-schema.mjs', () => ({ verifyDatabaseSchema: async () => undefined }));
vi.mock('../scripts/check-dist.mjs', () => ({ auditDist: async () => [], auditFrontend: async () => [] }));
vi.mock('../scripts/build-lock.mjs', () => ({ withFrontendBuildLock: async (operation: () => Promise<void>) => operation() }));

const health = { status: 'ok', service: 'dsh-office', harness: upstreamVersion.npmVersion, setupRequired: false };

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('keeps the qualified deployment config isolated from another preflight', async () => {
  const paths: string[] = [];
  const releaseIds: string[] = [];
  preflight.mockImplementation(async (_environment, path = '.wrangler.production.json', releaseId?: string) => {
    paths.push(path);
    releaseIds.push(releaseId ?? 'missing');
    await writeFile(path, 'unqualified');
    if (paths.length === 2) throw new Error('Second preflight failed');
    return {
      path,
      settings: { appOrigin: 'https://office.example.test', setupOnly: false },
      secret: { values: {} },
    };
  });
  const request = vi.fn(async () => Response.json({ ...health, releaseId: releaseIds[0] }));
  vi.stubGlobal('fetch', request);

  await deploy('production', false, false, async path => {
    await writeFile(path, 'qualified');
    await expect(deploy('production', false, false)).rejects.toThrow('Second preflight failed');
    await expect(readFile(path, 'utf8')).resolves.toBe('qualified');
  });

  expect(new Set(paths).size).toBe(2);
  expect(command).toHaveBeenCalledWith(expect.arrayContaining(['--config', paths[0]]));
  expect(request).toHaveBeenCalledOnce();
  expect(releaseIds[0]).toMatch(/^deploy-production-\d+-[0-9a-f-]{36}$/u);
  for (const path of paths) await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects a healthy response from a previous release', () => {
  expect(() => assertDeploymentHealth({ ...health, releaseId: 'previous' }, false, 'current'))
    .toThrow('release identity');
  expect(() => assertDeploymentHealth({ ...health, releaseId: 'current' }, false, 'current'))
    .not.toThrow();
});

it.each([{}, { harness: '0.0.0' }])('rejects the current release if its Harness pin is missing or different (%j)', version => {
  expect(() => assertDeploymentHealth({ status: 'ok', service: health.service, setupRequired: false, releaseId: 'current', ...version }, false, 'current'))
    .toThrow('pinned Harness version');
});

it('rejects an unhealthy response even when the version and release match', () => {
  expect(() => assertDeploymentHealth({ ...health, status: 'unavailable', releaseId: 'current' }, false, 'current'))
    .toThrow('healthy DSH Office service');
});

function prepareWorkerOnlyFixture() {
  let releaseId: string | undefined;
  preflight.mockImplementation(async (_environment, path, id) => {
    releaseId = id;
    return { path, settings: { appOrigin: 'https://office.example.test', setupOnly: false }, secret: { values: {} } };
  });
  return () => releaseId;
}

it.each([
  ['different pin', () => Response.json({ ...health, harness: '0.0.0' })],
  ['HTTP failure', () => new Response(null, { status: 503 })],
  ['non-JSON response', () => new Response('unavailable')],
] as const)('blocks a Worker-only upload when the active pin cannot be verified (%s)', async (_scenario, response) => {
  prepareWorkerOnlyFixture();
  vi.stubGlobal('fetch', async () => response());

  await expect(deploy('production', true, false, async () => undefined)).rejects.toThrow('Cannot verify the current Harness pin');
  expect(command).not.toHaveBeenCalled();
});

it('checks the existing pin before a Worker-only upload and the new release after it', async () => {
  const releaseId = prepareWorkerOnlyFixture();
  const request = vi.fn(async () => Response.json({ ...health, releaseId: 'previous' }))
    .mockImplementationOnce(async () => {
      expect(command).not.toHaveBeenCalled();
      return Response.json({ ...health, releaseId: 'previous' });
    })
    .mockImplementationOnce(async () => {
      expect(command).toHaveBeenCalledOnce();
      return Response.json({ ...health, releaseId: releaseId() });
    });
  vi.stubGlobal('fetch', request);

  await deploy('production', true, false, async () => undefined);

  expect(command).toHaveBeenCalledWith(expect.arrayContaining(['--containers-rollout', 'none']));
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledWith('https://office.example.test/health', expect.objectContaining({ cache: 'no-store', redirect: 'error' }));
});

it('allows a Worker-only repair using an independently verified matching container pin', async () => {
  const releaseId = prepareWorkerOnlyFixture();
  const request = vi.fn(async () => {
    expect(command).toHaveBeenCalledOnce();
    return Response.json({ ...health, releaseId: releaseId() });
  });
  vi.stubGlobal('fetch', request);

  await deploy('production', true, false, async () => undefined, upstreamVersion.npmVersion);

  expect(command).toHaveBeenCalledWith(expect.arrayContaining(['--containers-rollout', 'none']));
  expect(request).toHaveBeenCalledOnce();
});

it('blocks a Worker-only repair when the supplied container pin differs from the checkout', async () => {
  await expect(deploy('production', true, false, async () => undefined, '0.0.0')).rejects.toThrow('supplied live container version');
  expect(preflight).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it('reserves the operator-supplied pin for Worker-only repairs', async () => {
  await expect(deploy('production', false, false, async () => undefined, upstreamVersion.npmVersion)).rejects.toThrow('only for Worker-only');
  expect(preflight).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});
