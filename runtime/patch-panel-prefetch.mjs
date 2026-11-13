import { readFile, writeFile } from 'node:fs/promises';
import { Script } from 'node:vm';

/** Start read-only Office screens on navigation intent, without selecting them. */
export async function patchPanelPrefetch(path = new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-sidebar/client'))) {
  const original = await readFile(path, 'utf8');
  if (original.includes('dsh-office:preload-panel')) return;
  const compact = '"aria-current":active?`page`:void 0,onClick:()=>{const entry=officialEntry(id);';
  const formatted = '"aria-current": active ? "page" : void 0,\n\t\t\t\t\t\t\t\tonClick: () => {\n\t\t\t\t\t\t\t\t\tconst entry = officialEntry(id);';
  const intent = '()=>{if(!navigator.connection?.saveData)window.dispatchEvent(new CustomEvent("dsh-office:preload-panel",{detail:id}))}';
  let bundle;
  if (original.includes(compact)) {
    bundle = original.replace(compact, `"aria-current":active?\`page\`:void 0,onPointerEnter:${intent},onFocus:${intent},onClick:()=>{const entry=officialEntry(id);`);
  } else if (original.includes(formatted)) {
    bundle = original.replace(formatted, `"aria-current": active ? "page" : void 0,onPointerEnter:${intent},onFocus:${intent},onClick: () => {const entry = officialEntry(id);`);
  } else {
    throw new Error('Harness sidebar changed. Review the Office tab prefetch patch.');
  }
  new Script(bundle, { filename: String(path) });
  await writeFile(path, bundle);
}
