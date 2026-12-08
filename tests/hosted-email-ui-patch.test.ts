import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { browserFetchAllowed } from '../runtime/browser-policy.mjs';
// @ts-expect-error The container preparation patch is a native JavaScript module.
import { patchHostedEmailClientSource } from '../runtime/patch-hosted-email-ui.mjs';

const require = createRequire(import.meta.url);

describe('hosted Email workbench availability', () => {
  it('projects the pinned plugin UI to Mailbox, Drafts and Compose only', async () => {
    const original = await readFile(require.resolve('dsh-email/client'), 'utf8');
    const patched = patchHostedEmailClientSource(original);
    const tabBlock = patched.slice(patched.indexOf('            const tabs = ['), patched.indexOf('            const panel = value => ({'));

    expect(tabBlock).toContain('{ id: "mailbox"');
    expect(tabBlock).toContain('{ id: "drafts"');
    for (const hidden of ['contacts', 'accounts', 'rules', 'tasks']) {
      expect(tabBlock).not.toContain(`{ id: "${hidden}"`);
      expect(patched).toContain(`false && h("div", panel("${hidden}")`);
    }
    expect(patched).toContain('h(W.Button, { key: "compose"');
    expect(patched).toContain('false && h(W.Button, { key: "courier"');
    expect(patched).not.toContain('selector: "#" + tabId + "-tab-accounts"');
    expect(patched).not.toContain('fallback: "#" + tabId + "-tab-rules"');
    expect(patched).toContain("return VIEW_MODES.includes(value) ? value : '3pane';");
    expect(patched).not.toContain('className: draftCss.batchBar');
    expect(patched).not.toContain('onChange: value => toggleDraftChecked(draft.id, value)');
    expect(patched).toContain("requestSwitch({ kind: 'open', id: draft.id });");
    expect(patchHostedEmailClientSource(patched)).toBe(patched);
    expect(() => new Script(patched)).not.toThrow();
  });

  it('fails closed when the pinned client changes without review', async () => {
    const original = await readFile(require.resolve('dsh-email/client'), 'utf8');
    const changed = original.includes('DSH Office hosted email UI patch sha256=')
      ? original.replace(/\/\* DSH Office hosted email UI patch sha256=[a-f\d]{64} \*\/\n/u, '')
      : `${original}\n// upstream drift`;
    expect(() => patchHostedEmailClientSource(changed)).toThrow(
      'changed from pinned 1.1.2',
    );
  });

  it('preserves the hosted boundary for individual draft deletion', async () => {
    const request = (action: string) => new Request('https://workspace.example/api/dsh-email/drafts', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }),
    });
    expect(await browserFetchAllowed(request('delete'))).toBe(true);
    expect(await browserFetchAllowed(request('deleteMany'))).toBe(false);
  });
});
