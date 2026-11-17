import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
// @ts-expect-error Native runtime preparation module.
import { patchPanelPrefetch } from '../runtime/patch-panel-prefetch.mjs';

describe('Office tab fetch on navigation intent', () => {
  it('warms on hover, touch/pen intent and keyboard focus without selecting, honours constrained connections and is idempotent', async () => {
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
      const navigator = { connection: { saveData: false, effectiveType: '4g' } };
      const row = runInNewContext(`${source};row('office-calendar',false,'Calendar')`, {
        navigator, window: { dispatchEvent: (event: { type: string; detail: string }) => { events.push(event); } },
        CustomEvent: class { constructor(readonly type: string, readonly options: { detail: string }) {} get detail() { return this.options.detail; } },
        officialEntry: () => undefined, selectPanel: (id: string) => { selected.push(id); },
      }) as { onPointerEnter(): void; onPointerDown(): void; onFocus(): void; onClick(): void };
      row.onPointerEnter(); row.onPointerDown(); row.onFocus();
      expect(events.map(event => [event.type, event.detail])).toEqual([
        ['dsh-office:preload-panel', 'office-calendar'], ['dsh-office:preload-panel', 'office-calendar'],
        ['dsh-office:preload-panel', 'office-calendar'],
      ]);
      expect(selected).toEqual([]);
      navigator.connection.saveData = true;
      row.onPointerEnter(); row.onPointerDown(); row.onFocus();
      expect(events).toHaveLength(3);
      navigator.connection.saveData = false;
      navigator.connection.effectiveType = '2g';
      row.onPointerEnter(); row.onPointerDown(); row.onFocus();
      expect(events).toHaveLength(3);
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

  it('upgrades the earlier hover-only patch in an existing prepared runtime', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-prefetch-upgrade-'));
    const path = join(directory, 'client.js');
    const previousIntent = '()=>{if(!navigator.connection?.saveData)window.dispatchEvent(new CustomEvent("dsh-office:preload-panel",{detail:id}))}';
    try {
      await writeFile(path, `function row(id,active){return {onPointerEnter:${previousIntent},onFocus:${previousIntent},onClick:()=>selectPanel(id)}}`);
      await patchPanelPrefetch(path);
      const source = await readFile(path, 'utf8');
      expect(source).toContain('onPointerDown:');
      expect(source).toContain('effectiveType!==`2g`');
      expect(source).not.toContain('if(!navigator.connection?.saveData)');
      await patchPanelPrefetch(path);
      expect(await readFile(path, 'utf8')).toBe(source);
    } finally { await rm(directory, { recursive: true }); }
  });
});
