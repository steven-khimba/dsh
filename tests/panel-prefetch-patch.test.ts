import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
// @ts-expect-error Native runtime preparation module.
import { patchPanelPrefetch } from '../runtime/patch-panel-prefetch.mjs';

describe('Office tab fetch on navigation intent', () => {
  it('warms on hover and keyboard focus without selecting, honours data saving and is idempotent', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-prefetch-patch-'));
    const path = join(directory, 'client.js');
    try {
      await writeFile(path, 'function row(id,active,label){return {"aria-current":active?`page`:void 0,onClick:()=>{const entry=officialEntry(id);selectPanel(id)}}}');
      await patchPanelPrefetch(path);
      const source = await readFile(path, 'utf8');
      await patchPanelPrefetch(path);
      expect(await readFile(path, 'utf8')).toBe(source);
      const events: { type: string; detail: string }[] = [];
      const selected: string[] = [];
      const navigator = { connection: { saveData: false } };
      const row = runInNewContext(`${source};row('office-calendar',false,'Calendar')`, {
        navigator, window: { dispatchEvent: (event: { type: string; detail: string }) => { events.push(event); } },
        CustomEvent: class { constructor(readonly type: string, readonly options: { detail: string }) {} get detail() { return this.options.detail; } },
        officialEntry: () => undefined, selectPanel: (id: string) => { selected.push(id); },
      }) as { onPointerEnter(): void; onFocus(): void; onClick(): void };
      row.onPointerEnter(); row.onFocus();
      expect(events.map(event => [event.type, event.detail])).toEqual([
        ['dsh-office:preload-panel', 'office-calendar'], ['dsh-office:preload-panel', 'office-calendar'],
      ]);
      expect(selected).toEqual([]);
      navigator.connection.saveData = true;
      row.onPointerEnter(); row.onFocus();
      expect(events).toHaveLength(2);
      row.onClick(); expect(selected).toEqual(['office-calendar']);
    } finally { await rm(directory, { recursive: true }); }
  });

  it('fails closed on an unrecognised sidebar bundle', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-prefetch-drift-'));
    const path = join(directory, 'client.js');
    try {
      await writeFile(path, 'function changedSidebar() {}');
      await expect(patchPanelPrefetch(path)).rejects.toThrow('Harness sidebar changed');
      expect(await readFile(path, 'utf8')).toBe('function changedSidebar() {}');
    } finally { await rm(directory, { recursive: true }); }
  });
});
