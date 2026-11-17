import { readFile, writeFile } from 'node:fs/promises';
import { Script } from 'node:vm';

/** Start read-only Office screens on navigation intent, without selecting them. */
export async function patchPanelPrefetch(path = new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-sidebar/client'))) {
  const original = await readFile(path, 'utf8');
  const compact = '"aria-current":active?`page`:void 0,onClick:()=>{const entry=officialEntry(id);';
  const formatted = '"aria-current": active ? "page" : void 0,\n\t\t\t\t\t\t\t\tonClick: () => {\n\t\t\t\t\t\t\t\t\tconst entry = officialEntry(id);';
  // Pointer down gives touch and pen navigation a small head start while still
  // limiting work to the panel the user has actually chosen. Avoid speculative
  // frame/data loads on explicitly constrained connections.
  const intent = '()=>{const c=navigator.connection;if(!c?.saveData&&c?.effectiveType!==`slow-2g`&&c?.effectiveType!==`2g`)window.dispatchEvent(new CustomEvent("dsh-office:preload-panel",{detail:id}))}';
  if (original.includes(`onPointerDown:${intent}`)) return;
  const previousIntent = '()=>{if(!navigator.connection?.saveData)window.dispatchEvent(new CustomEvent("dsh-office:preload-panel",{detail:id}))}';
  const previousHandlers = `onPointerEnter:${previousIntent},onFocus:${previousIntent}`;
  let bundle;
  if (original.includes(previousHandlers)) {
    bundle = original.replace(previousHandlers, `onPointerEnter:${intent},onPointerDown:${intent},onFocus:${intent}`);
  } else if (original.includes(compact)) {
    bundle = original.replace(compact, `"aria-current":active?\`page\`:void 0,onPointerEnter:${intent},onPointerDown:${intent},onFocus:${intent},onClick:()=>{const entry=officialEntry(id);`);
  } else if (original.includes(formatted)) {
    bundle = original.replace(formatted, `"aria-current": active ? "page" : void 0,onPointerEnter:${intent},onPointerDown:${intent},onFocus:${intent},onClick: () => {const entry = officialEntry(id);`);
  } else {
    throw new Error('Harness sidebar changed. Review the Office tab prefetch patch.');
  }
  new Script(bundle, { filename: String(path) });
  await writeFile(path, bundle);
}
