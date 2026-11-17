import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeWorkersRelease, pinQualifiedContainerImage, productionSettings, provisionRuntimeBase, qualifiedImageReference, releaseImageTag, runtimeBaseListArguments, runtimeBaseReferences } from '../scripts/workers-build.mjs';

describe('Workers Builds production settings', () => {
  it('rejects missing, malformed and non-production configuration', () => {
    for (const value of [undefined, '{', 'null', '[]', '{"environment":"staging","preserveRemoteSecrets":true}', '{"environment":"production"}']) {
      expect(() => productionSettings(value)).toThrow();
    }
  });

  it('requires preservation of existing Worker secrets', () => {
    expect(productionSettings('{"environment":"production","preserveRemoteSecrets":true}')).toEqual({
      environment: 'production', preserveRemoteSecrets: true,
    });
  });

  it('uses the exact source commit as the remote image tag', () => {
    const sha = 'a'.repeat(40);
    expect(releaseImageTag(sha)).toBe(`dsh-office:${sha}`);
    expect(() => releaseImageTag('main')).toThrow('exact commit SHA');
  });

  it('uses the dependency fingerprint as the immutable runtime base tag', () => {
    const accountId = 'a'.repeat(32);
    const fingerprint = 'b'.repeat(64);
    expect(runtimeBaseReferences(accountId, fingerprint)).toEqual({
      localTag: `dsh-office-runtime-base:${fingerprint}`,
      repository: `registry.cloudflare.com/${accountId}/dsh-office-runtime-base`,
      registryTag: `registry.cloudflare.com/${accountId}/dsh-office-runtime-base:${fingerprint}`,
    });
    expect(() => runtimeBaseReferences('invalid', fingerprint)).toThrow('valid Cloudflare account');
  });

  it('lists the registry without Wrangler server-side filtering', () => {
    const args = runtimeBaseListArguments('/tmp/release.json');
    expect(args).toEqual([
      'node_modules/wrangler/bin/wrangler.js', 'containers', 'images', 'list',
      '--json', '--config', '/tmp/release.json',
    ]);
    expect(args).not.toContain('--filter');
  });
});

describe('Workers Builds release artefacts', () => {
  it('pulls an existing base or builds only a confirmed missing base', async () => {
    for (const exists of [true, false]) {
      const events: string[] = [];
      const result = await provisionRuntimeBase(exists, {
        pull: async () => { events.push('pull'); },
        buildAndPush: async () => { events.push('build-push'); },
        inspect: async () => { events.push('inspect'); return 'digest'; },
      });
      expect(result).toBe('digest');
      expect(events).toEqual(exists ? ['pull', 'inspect'] : ['build-push', 'inspect']);
    }
  });

  it('does not rebuild when pulling a known base fails', async () => {
    let built = false;
    await expect(provisionRuntimeBase(true, {
      pull: async () => { throw new Error('registry unavailable'); },
      buildAndPush: async () => { built = true; },
      inspect: async () => 'unexpected',
    })).rejects.toThrow('registry unavailable');
    expect(built).toBe(false);
  });

  it('builds once inside deployment and uploads only after qualification', async () => {
    const events: string[] = [];
    const buildArtifacts = vi.fn(async () => { events.push('build'); });
    const qualifyArtifacts = vi.fn(async (path?: string) => { events.push(`qualify:${String(path)}`); });
    await executeWorkersRelease(false, {
      verifyChecks: async () => { events.push('checks'); }, buildArtifacts, qualifyArtifacts,
      withBuildLock: async operation => operation(),
      deployRelease: async prepareRelease => {
        events.push('deploy-start'); await prepareRelease('/tmp/release-config.json'); events.push('upload');
      },
    });
    expect(events).toEqual(['checks', 'deploy-start', 'build', 'qualify:/tmp/release-config.json', 'upload']);
    expect(buildArtifacts).toHaveBeenCalledTimes(1);
    expect(qualifyArtifacts).toHaveBeenCalledTimes(1);
  });

  it('fails closed before upload when image qualification fails', async () => {
    let uploaded = false;
    await expect(executeWorkersRelease(false, {
      verifyChecks: async () => undefined,
      buildArtifacts: async () => undefined,
      qualifyArtifacts: async () => { throw new Error('image verification failed'); },
      withBuildLock: async operation => operation(),
      deployRelease: async prepareRelease => { await prepareRelease('/tmp/release-config.json'); uploaded = true; },
    })).rejects.toThrow('image verification failed');
    expect(uploaded).toBe(false);
  });

  it('qualification-only builds once under one lock without checking or deploying', async () => {
    const events: string[] = [];
    await executeWorkersRelease(true, {
      verifyChecks: async () => { events.push('checks'); },
      buildArtifacts: async () => { events.push('build'); },
      qualifyArtifacts: async path => { events.push(`qualify:${String(path)}`); },
      withBuildLock: async operation => { events.push('lock'); return operation(); },
      deployRelease: async () => { events.push('deploy'); },
    });
    expect(events).toEqual(['lock', 'build', 'qualify:undefined']);
  });

  it('pins all containers to one qualified digest and preserves bindings', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-qualified-image-'));
    const path = join(directory, 'wrangler.json');
    const repository = `registry.cloudflare.com/${'a'.repeat(32)}/dsh-office`;
    const image = `${repository}@sha256:${'b'.repeat(64)}`;
    const config = {
      vars: { ENVIRONMENT: 'production', PRESERVED: 'yes' },
      services: [{ binding: 'CRM', service: 'estate-crm-production' }],
      containers: ['Workspace', 'EstateContainer'].map((class_name, index) => ({
        class_name, image: './runtime/Dockerfile', image_build_context: '.', max_instances: index + 1,
        image_vars: { DSH_ENABLE_BROWSER_PRODUCT_POLICY: '1' },
      })),
    };
    try {
      await writeFile(path, JSON.stringify(config));
      await pinQualifiedContainerImage(path, image);
      const pinned = JSON.parse(await readFile(path, 'utf8'));
      expect(pinned.vars).toEqual(config.vars);
      expect(pinned.services).toEqual(config.services);
      expect(pinned.containers).toEqual(config.containers.map(({ image_build_context: _context, image_vars: _vars, ...container }) => ({ ...container, image })));
      expect(qualifiedImageReference(JSON.stringify([image]), repository)).toBe(image);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects an unqualified policy or ambiguous registry digest', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-unqualified-image-'));
    const path = join(directory, 'wrangler.json');
    try {
      await writeFile(path, JSON.stringify({ containers: [{ image: './runtime/Dockerfile', image_build_context: '.', image_vars: {} }] }));
      await expect(pinQualifiedContainerImage(path, `registry.cloudflare.com/${'a'.repeat(32)}/dsh-office@sha256:${'b'.repeat(64)}`)).rejects.toThrow('qualified image policy');
      expect(() => qualifiedImageReference('[]', 'registry.cloudflare.com/example/image')).toThrow('Could not prove');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
