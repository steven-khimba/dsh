import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  exportWorkspaceShell,
  parseWorkspaceBootGraph,
  referencedClientChunks,
  registeredClientChunks,
  rewriteWorkspaceShellResources,
  validateWorkspaceShellDocument,
} from '../scripts/export-workspace-shell.mjs';

const entries = [
  '@deepseek-ai/dsh-client-modules',
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-client-ui-renderer',
  '@deepseek-ai/dsh-client-ui-layout',
  '@deepseek-ai/dsh-client-ui-session',
  '@deepseek-ai/dsh-client-ui-chat',
  '@deepseek-ai/dsh-client-ui-sidebar',
  '@dsh-office/hosted-office',
  '@dsh-office/estate-agents',
  '@deepseek-ai/dsh-client-ui-directory-picker-browse',
].map(id => ({ id, url: `plugins/??${id}/client.js&rev=123456789abc` }));

function document(graph = {
  rev: '123456789abc',
  release: { version: '0.2.2-test', commit: 'abc1234' },
  entries,
  batches: [{ phase: 'application', url: 'plugins/??all/client.js&rev=123456789abc', entries: entries.map(row => row.id) }],
}) {
  return `<html><head>
<script>globalThis["__DSH_BOOT__"] = ${JSON.stringify(graph)}</script>
<script>globalThis["__DSH_REMOTE_ACCESS__"] = {"type":"baseline","owner":true}</script>
<script>globalThis["__DSH_VISUALIZE_CONFIG__"] = {"style":"whale"}</script>
<script>globalThis["__DSH_DIRECTORY_PICKER_BACKEND__"] = {"kind":"browse"}</script>
</head></html>`;
}

describe('native workspace shell export', () => {
  it('rejects a container dependency lock that differs from the upstream pin before booting the local runtime', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-shell-pin-test-'));
    try {
      await Promise.all([
        writeFile(join(root, 'upstream.lock.json'), JSON.stringify({ npmVersion: '0.2.3-alpha.3' })),
        writeFile(join(root, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/@deepseek-ai/dsh': { version: '0.2.2-rc.5' } } })),
      ]);
      await expect(exportWorkspaceShell({ root })).rejects.toThrow('locked @deepseek-ai/dsh version does not match');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('parses, validates and rewrites both JSON and HTML plugin URLs', () => {
    const html = document().replace('</head>', '<script src="plugins/??all/client.js&amp;rev=123456789abc"></script></head>');
    const graph = parseWorkspaceBootGraph(html);
    expect(validateWorkspaceShellDocument(html, graph, '0.2.2-test')).toEqual(entries.map(row => row.id));
    const rewritten = rewriteWorkspaceShellResources(html, new Map([
      ['plugins/??all/client.js&rev=123456789abc', '/office-assets/native/build/plugin-deadbeef.js'],
    ]));
    expect(rewritten).not.toContain('src="plugins/??all/client.js');
    expect(rewritten).toContain('data-dsh-static-transport');
    expect(rewritten.match(/\/office-assets\/native\/build\/plugin-deadbeef\.js/gu)).toHaveLength(2);
    expect(parseWorkspaceBootGraph(rewritten).batches[0]!.url).toBe('plugins/??all/client.js&rev=123456789abc');
  });

  it('discovers eager factory dependencies as well as lazy client chunks', () => {
    const source = `window.__ModuleLoader__.load({
      deps:["./client.react.js",'./client.react-dom.js'],
      factory:require=>require("./client.react.js"),
      lazy:require.async('./client.frontmatter-fields.js'),
      ignored:'./server.js'
    })`;
    expect(referencedClientChunks(source)).toEqual([
      'client.react.js', 'client.react-dom.js', 'client.frontmatter-fields.js',
    ]);
    expect(registeredClientChunks(`${source};window.__ModuleLoader__.load({chunk:'client.react.js'})`))
      .toEqual(['client.react.js']);
  });

  it('rejects a native directory-picker advertisement or changed index-injection contract', () => {
    const native = document().replace('{"kind":"browse"}', '{"kind":"native"}');
    expect(() => validateWorkspaceShellDocument(native, parseWorkspaceBootGraph(native), '0.2.2-test')).toThrow(/hosted browse directory picker/u);
    const extra = document().replace('</head>', '<script>globalThis["UNEXPECTED"]={}</script></head>');
    expect(() => validateWorkspaceShellDocument(extra, parseWorkspaceBootGraph(extra), '0.2.2-test')).toThrow(/injections changed/u);
  });
});
