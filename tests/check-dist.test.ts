import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { auditDist, auditFrontend } from '../scripts/check-dist.mjs';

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
        ? '/*! DSH Office owned workspace views */\n' : '';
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

  it.each(['retired-source', 'duplicate-react', 'public-internals', 'retired-directory', 'missing-native-chunk'])('rejects frontend architecture drift: %s', async mutation => {
    const root = await fixture();
    const output = join(root, 'dist/frontend');
    const metadata = join(root, 'dist/frontend-build');
    await mkdir(join(output, 'office-assets'), { recursive: true });
    await mkdir(metadata, { recursive: true });
    for (const name of ['account-HASH.js', 'account-HASH.css']) await writeFile(join(output, 'office-assets', name), '/* asset */');
    for (const page of ['index.html']) await writeFile(join(output, page), '<html></html>');
    await writeFile(join(metadata, 'asset-manifest.json'), JSON.stringify({ script: '/office-assets/account-HASH.js', stylesheet: '/office-assets/account-HASH.css' }));
    const inputs = { account: { inputs: {} }, workspace: { inputs: {} } };
    await writeFile(join(metadata, 'metafile.json'), JSON.stringify(inputs));
    const nativePrefix = '/office-assets/native/1234567890abcdef1234';
    await mkdir(join(output, nativePrefix), { recursive: true });
    const plugin = 'window.__ModuleLoader__.load({});';
    const pluginPath = `${nativePrefix}/plugin-test.js`;
    await writeFile(join(output, pluginPath), plugin);
    const chunks = [
      'client.terminal.js', 'client.pdf.js', 'client.excel.js', 'client.frontmatter-fields.js',
      'client.react.js', 'client.react-jsx-runtime.js', 'client.react-dom.js',
      'client.react-dom-client.js', 'client.react-virtual.js', 'client.rolldown-runtime.js',
    ].map(name => ({
      kind: 'chunk', source: `plugins/${name.startsWith('client.react') || name === 'client.rolldown-runtime.js'
        ? '@deepseek-ai/dsh-client-ui-react' : '@scope/test'}/${name}?rev=123456789abc`,
      asset: `${nativePrefix}/${name}`, sha256: createHash('sha256').update(`/* ${name} */`).digest('hex'), bytes: `/* ${name} */`.length,
      body: `/* ${name} */`,
    }));
    for (const chunk of chunks) await writeFile(join(output, chunk.asset), chunk.body);
    const shell = `<html><head><base href="/"><script src="${pluginPath}"></script><script>globalThis["__DSH_DIRECTORY_PICKER_BACKEND__"] = {"kind":"browse"}</script><script data-dsh-static-transport></script><script type="application/json">{"recovery":{"generationReadyTimeoutMs":150000}}</script></head></html>`;
    await writeFile(join(output, 'workspace-shell.html'), shell);
    const shellManifest = {
      version: 1, shell: '/workspace-shell', shellSha256: createHash('sha256').update(shell).digest('hex'),
      assetPrefix: nativePrefix, release: { version: 'test', commit: 'test' }, profileHash: 'a'.repeat(64),
      graphRev: '123456789abc', graphHash: 'b'.repeat(64),
      entries: ['@dsh-office/hosted-office', '@deepseek-ai/dsh-client-ui-directory-picker-browse'],
      resources: [
        { kind: 'plugin', source: 'plugins/test', asset: pluginPath, sha256: createHash('sha256').update(plugin).digest('hex'), bytes: plugin.length },
        ...chunks.map(({ body: _body, ...chunk }) => chunk),
      ],
    };
    await writeFile(join(metadata, 'workspace-shell.json'), JSON.stringify(shellManifest));
    await expect(auditFrontend(root)).resolves.toEqual([]);
    if (mutation === 'retired-source') inputs.account.inputs = { 'apps/gateway/public/app.js': {} };
    if (mutation === 'duplicate-react') inputs.workspace.inputs = { 'node_modules/react/index.js': {} };
    if (mutation === 'public-internals') await writeFile(join(output, 'workspace.js'), '/* internal */');
    if (mutation === 'retired-directory') await mkdir(join(root, 'apps/gateway/public'), { recursive: true });
    if (mutation === 'missing-native-chunk') {
      shellManifest.resources = shellManifest.resources.filter(resource => !resource.source.includes('/client.react.js?rev='));
      await writeFile(join(metadata, 'workspace-shell.json'), JSON.stringify(shellManifest));
    }
    await writeFile(join(metadata, 'metafile.json'), JSON.stringify(inputs));
    expect(await auditFrontend(root)).not.toEqual([]);
  });
});
