import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol';
import { parse } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { ReadOnlySettingsController } from '../packages/hosted-office/src/read-only-settings.js';
import { prepareProfile } from '../runtime/profile.mjs';

const temporary: string[] = [];
afterEach(async () => Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))));

describe('hosted read-only settings', () => {
  it('registers only settings.describe and returns a read-only empty snapshot', () => {
    const controller = new ReadOnlySettingsController(new Context());
    expect(controller.typertRemote).toMatchObject({ serviceKey: 'settingsController', namespace: 'settings' });
    expect(remoteMethods(controller).map(({ method, exportName }) => exportName ?? method)).toEqual(['describe']);
    expect(controller.describe()).toEqual({ writable: false, hasDocument: false, namespaces: [] });
    for (const method of ['update', 'replace', 'mutate', 'openSettingsDocument', 'set', 'unset']) {
      expect(method in controller).toBe(false);
    }
  });

  it('enables only the client settings foundation while keeping mutation surfaces disabled', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-settings-profile-')); temporary.push(home);
    const root = process.cwd();
    const profile = await prepareProfile(home, root, 'http://office.internal');
    const patch = parse(await readFile(join(profile, 'cordis.patch.yml'), 'utf8')) as Array<{ id?: string; disabled?: boolean }>;
    const disabled = new Set(patch.filter(row => row.disabled).map(row => row.id));
    expect(disabled.has('ui-settings')).toBe(false);
    for (const id of ['settings', 'settings-controller', 'config-editor', 'ui-settings-general', 'ui-settings-models', 'ui-settings-plugins', 'ui-settings-account', 'ui-account-notifications']) {
      expect(disabled.has(id)).toBe(true);
    }
  });

  it('keeps the unused Cordis developer UI, tools and client runner jointly disabled', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-cordis-profile-')); temporary.push(home);
    const profile = await prepareProfile(home, process.cwd(), 'http://office.internal');
    const patch = parse(await readFile(join(profile, 'cordis.patch.yml'), 'utf8')) as Array<{ id?: string; disabled?: boolean; config?: { plugins?: Array<{ id?: string }> } }>;
    const disabled = new Set(patch.filter(row => row.disabled).map(row => row.id));
    for (const id of ['preset-cordis', 'ui-cordis', 'cordis-inspect-providers', 'cordis-client-runner']) {
      expect(disabled.has(id)).toBe(true);
    }
    const hostedPreset = patch.find(row => row.id === 'preset-standard');
    expect(hostedPreset?.config?.plugins?.some(plugin => plugin.id === 'tool-cordis')).toBe(false);
  });

  it('pins visualization inside the hosted bundle without exposing plugin management', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-visualize-profile-')); temporary.push(home);
    const profile = await prepareProfile(home, process.cwd(), 'http://office.internal');
    const hostedManifest = JSON.parse(await readFile(join(process.cwd(), 'packages/hosted-office/package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    const patch = parse(await readFile(join(profile, 'cordis.patch.yml'), 'utf8')) as Array<{
      insert?: Array<{ id?: string; name?: string; config?: Record<string, unknown> }>;
    }>;
    expect(hostedManifest.dependencies?.['@nagi-ovo/dsh-visualize']).toBe('https://codeload.github.com/Nagi-ovo/dsh-visualize/tar.gz/6a713a74795fc3043eaad86acf49ac23211ac238');
    expect(patch.flatMap(row => row.insert ?? []).some(row => row.id === 'dsh-visualize')).toBe(false);
  });
});
