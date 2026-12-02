import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { expect, it } from 'vitest';
import { resolveAdapterOptions } from '@deepseek-ai/dsh-llm-deepseek';
import { prepareProfile } from '../runtime/profile.mjs';

it('mounts the Office renderer beside skill activation', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-office-render-profile-'));
  try {
    const profile = await prepareProfile(home, process.cwd(), 'http://office.internal');
    const patch = parse(await readFile(join(profile, 'cordis.patch.yml'), 'utf8')) as Array<{
      id: string;
      config?: { fontDirectories?: string[]; plugins?: Array<{ id: string; name?: string; config?: Record<string, unknown> }> };
    }>;
    expect(patch.find(item => item.id === 'office-kit')?.config?.fontDirectories).toEqual(
      process.platform === 'darwin'
        ? ['/System/Library/Fonts/Supplemental']
        : ['/usr/share/fonts/truetype/liberation', '/usr/share/fonts/truetype/dejavu'],
    );
    const plugins = patch.find(item => item.id === 'preset-standard')?.config?.plugins ?? [];
    const ids = plugins.map(plugin => plugin.id);

    expect(ids.indexOf('tool-office')).toBeGreaterThan(ids.indexOf('skill-office'));
    expect(plugins.find(plugin => plugin.id === 'tool-office')).toMatchObject({
      name: '@deepseek-ai/dsh-tool-office',
      config: { maxImages: 20 },
    });

    const connection = resolveAdapterOptions({ baseURL: 'http://office.internal/anthropic' }, undefined);
    expect(connection.models.find(model => model.id === 'deepseek-flash')?.inputModalities)
      .toEqual(['text', 'image']);

    const rendererPackages = [
      '@deepseek-ai/dsh-office-kit',
      '@deepseek-ai/dsh-tool-office',
      '@deepseek-ai/libreoffice-kit',
      process.platform === 'linux'
        ? `@deepseek-ai/libreoffice-kit-linux-${process.arch}-glibc`
        : `@deepseek-ai/libreoffice-kit-${process.platform}-${process.arch}`,
    ];
    for (const packageName of rendererPackages) {
      expect(import.meta.resolve(`${packageName}/package.json`)).toContain('/node_modules/');
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
