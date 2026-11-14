import { describe, expect, it } from 'vitest';
import {
  parseWorkspaceBootGraph,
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
<script>globalThis["__DSH_SHORTCUTS_CONFIG__"] = {}</script>
<script>globalThis["__DSH_DOCUMENT_PREVIEW_CONFIG__"] = {}</script>
<script>globalThis["__DSH_REMOTE_ACCESS__"] = {"type":"baseline","owner":true}</script>
<script>globalThis["__DSH_VISUALIZE_CONFIG__"] = {"style":"whale"}</script>
<script>globalThis["__DSH_CONNECTION_RECOVERY__"] = {}</script>
</head></html>`;
}

describe('native workspace shell export', () => {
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

  it('rejects a host-local picker or changed index-injection contract', () => {
    const native = structuredClone({
      rev: '123456789abc', release: { version: '0.2.2-test', commit: 'abc1234' }, entries,
      batches: [{ phase: 'application', url: 'plugins/??all/client.js&rev=123456789abc', entries: entries.map(row => row.id) }],
    });
    native.entries[native.entries.length - 1] = {
      id: '@deepseek-ai/dsh-client-ui-directory-picker-native',
      url: 'plugins/??@deepseek-ai/dsh-client-ui-directory-picker-native/client.js&rev=123456789abc',
    };
    const batch = native.batches[0]!;
    batch.entries[batch.entries.length - 1] = native.entries.at(-1)!.id;
    expect(() => validateWorkspaceShellDocument(document(native), native, '0.2.2-test')).toThrow(/missing .*directory-picker-browse/u);
    const extra = document().replace('</head>', '<script>globalThis["UNEXPECTED"]={}</script></head>');
    expect(() => validateWorkspaceShellDocument(extra, parseWorkspaceBootGraph(extra), '0.2.2-test')).toThrow(/injections changed/u);
  });
});
