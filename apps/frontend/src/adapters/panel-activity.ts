import { useSyncExternalStore } from 'react';

let active = typeof window === 'undefined' || window.parent === window;
let activityVersion = 0;
const listeners = new Set<() => void>();

/** Updated only by the account host after it has authenticated the parent message. */
export function setPanelActive(value: boolean): void {
  if (active === value) return;
  active = value;
  activityVersion += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getSnapshot(): boolean { return active; }

export function isPanelActive(): boolean { return active; }
export function panelActivityVersion(): number { return activityVersion; }

/**
 * Whether this account document is the shell's selected panel.
 *
 * Initial reads are deliberately not tied to this value: a hover-preloaded
 * panel may warm once, but hidden retained panels must not poll or refresh on
 * focus merely because CSS-hidden iframes remain document-visible.
 */
export function usePanelActive(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
