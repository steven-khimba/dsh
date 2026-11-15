import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error The container preparation script is a native JavaScript module.
import { patchPresentedResults } from '../runtime/patch-presented-results.mjs';

describe('immutable presented-result patch', () => {
  it('opens exact cards by event coordinate and fences the mutable native route', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-presented-patch-'));
    const clientPath = join(directory, 'client.js');
    const serverPath = join(directory, 'index.js');
    await writeFile(clientPath, `function card(file, sessionId, openFile, getTriggerProps, host) {
const banner = host !== null && host !== "error" && !host.available && (0, react_jsx_runtime.jsx)("span", {
children: "unavailable"
});
const mentions = [...presented.map((file) => file.path)];
return {
onPreview: () => {
\t\t\t\t\t\t\t\topenFile(file.path);
\t\t\t\t\t\t\t},
\t\t\t\t\t\t\tcontextMenuProps: getTriggerProps({
kind: "file"
}), available: host !== null && host !== "error" && host.available,
}; }
`);
    await writeFile(serverPath, `function open(file, request) {
if (!isPresentedFile(file)) return new Response("Presented file not found in this Session result.", { status: 404 });
\t\trequest.signal.throwIfAborted();
return mutable(file.path);
}`);
    try {
      await patchPresentedResults(clientPath, serverPath);
      await patchPresentedResults(clientPath, serverPath);
      execFileSync(process.execPath, ['--check', clientPath]);
      execFileSync(process.execPath, ['--check', serverPath]);
      const client = await readFile(clientPath, 'utf8');
      const server = await readFile(serverPath, 'utf8');
      expect(client).toContain('/property-results/event/');
      expect(client).toContain('dsh-office:document-preview');
      expect(client).toContain('owner:"workspace-event"');
      expect(client).toContain('file.exact === true ? void 0 : getTriggerProps');
      expect(client).toContain('available: file.exact !== true');
      expect(client).toContain('presented.filter((file) => file.exact !== true).map');
      expect(client).toContain('presented.some((file) => file.exact !== true)');
      expect(client.match(/presented\.some\(\(file\) => file\.exact !== true\)/gu)).toHaveLength(1);
      expect(server).toContain('if (file.exact === true) return new Response');
      expect(server.indexOf('file.exact === true')).toBeLessThan(server.indexOf('mutable(file.path)'));
    } finally {
      await rm(directory, { recursive: true });
    }
  });

  it('patches the compact rc.2 client bundle form', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-presented-patch-compact-'));
    const clientPath = join(directory, 'client.js');
    const serverPath = join(directory, 'index.js');
    await writeFile(clientPath, 'function card(file,sessionId,openFile,getTriggerProps,host,presented){const banner=host!==null&&host!==`error`&&!host.available&&(0,react_jsx_runtime.jsx)(`span`,{});const mentions=[...presented.map(file=>file.path)];return {onPreview:()=>{openFile(file.path)},contextMenuProps:getTriggerProps({kind:`file`}),available:host!==null&&host!==`error`&&host.available,pending:false}}');
    await writeFile(serverPath, `function open(file, request) {
if (!isPresentedFile(file)) return new Response("Presented file not found in this Session result.", { status: 404 });
\t\trequest.signal.throwIfAborted();
return mutable(file.path);
}`);
    try {
      await patchPresentedResults(clientPath, serverPath);
      await patchPresentedResults(clientPath, serverPath);
      execFileSync(process.execPath, ['--check', clientPath]);
      const client = await readFile(clientPath, 'utf8');
      expect(client).toContain('/property-results/event/');
      expect(client).toContain('dsh-office:document-preview');
      expect(client).toContain('owner:"workspace-event"');
      expect(client).toContain('encodeURIComponent(sessionId)');
      expect(client).toContain('contextMenuProps:file.exact===true?void 0:getTriggerProps');
      expect(client).toContain('available:file.exact!==true');
      expect(client).toContain('presented.filter(file=>file.exact!==true).map');
      expect(client.match(/presented\.some\(file=>file\.exact!==true\)/gu)).toHaveLength(1);
    } finally {
      await rm(directory, { recursive: true });
    }
  });
});
