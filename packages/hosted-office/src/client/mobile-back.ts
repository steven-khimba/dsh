/** Back actions are scoped to the currently mounted account panel. */
export function createMobileBackStore() {
  const actions = new Map<string, () => void>();
  const listeners = new Set<() => void>();
  let version = 0;
  const changed = () => { version += 1; for (const listener of listeners) listener(); };
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot() { return version; },
    has(panel: string | null) { return panel !== null && actions.has(panel); },
    invoke(panel: string | null) { if (panel !== null) actions.get(panel)?.(); },
    set(panel: string, action: (() => void) | undefined) {
      if (action) actions.set(panel, action);
      else actions.delete(panel);
      changed();
    },
  };
}
