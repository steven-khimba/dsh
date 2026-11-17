/** Observe active native sessions without owning or replaying the chat state. */
interface EventSource { getSnapshot(): unknown; subscribe(listener: () => void): () => void }
interface Reference { ready: Promise<{ eventSource: EventSource }>; release(): void }
interface Sessions {
  list: { getSnapshot(): { byId: Record<string, { running: boolean }> }; subscribe(listener: () => void): () => void };
  retain(id: string, options: { source: 'controllerOperation' }): Reference;
}

/** A tool result is visible only after the corresponding operation settled. */
export function latestToolResultSequence(snapshot: unknown): number {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray((snapshot as { entries?: unknown }).entries)) return -1;
  let latest = -1;
  for (const entry of (snapshot as { entries: unknown[] }).entries) {
    if (!entry || typeof entry !== 'object' || (entry as { type?: unknown }).type !== 'event') continue;
    const event = (entry as { event?: unknown }).event;
    if (!event || typeof event !== 'object' || (event as { type?: unknown }).type !== 'tool/result') continue;
    const seq = (event as { seq?: unknown }).seq;
    if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) latest = Math.max(latest, seq);
  }
  return latest;
}

/**
 * Hold only currently-running sessions, including delegated ones. Refreshing
 * after any tool result avoids depending on a tool call being in the same
 * window as its result; the To-Do owner remains the source of truth.
 */
export function observeRunningToolResults(sessions: Sessions, onResult: () => void): () => void {
  const held = new Map<string, { reference: Reference; dispose?: () => void; cancelled: boolean }>();
  let closed = false;
  let queued = false;
  const remove = (id: string) => {
    const entry = held.get(id);
    if (!entry) return;
    held.delete(id);
    entry.cancelled = true;
    entry.dispose?.();
    entry.reference.release();
  };
  const sync = () => {
    queued = false;
    if (closed) return;
    const running = new Set(Object.entries(sessions.list.getSnapshot().byId).filter(([, row]) => row.running).map(([id]) => id));
    for (const id of held.keys()) if (!running.has(id)) remove(id);
    for (const id of running) {
      if (held.has(id)) continue;
      let reference: Reference;
      try { reference = sessions.retain(id, { source: 'controllerOperation' }); } catch { continue; }
      const entry: { reference: Reference; dispose?: () => void; cancelled: boolean } = { reference, cancelled: false };
      held.set(id, entry);
      void reference.ready.then(({ eventSource }) => {
        if (closed || entry.cancelled) return;
        let latest = latestToolResultSequence(eventSource.getSnapshot());
        // A result may have settled while the running session was opening.
        onResult();
        entry.dispose = eventSource.subscribe(() => {
          const next = latestToolResultSequence(eventSource.getSnapshot());
          if (next > latest) { latest = next; onResult(); }
        });
        // Catch an event between the initial read and subscription.
        const next = latestToolResultSequence(eventSource.getSnapshot());
        if (next > latest) { latest = next; onResult(); }
      }).catch(() => { if (held.get(id) === entry) remove(id); });
    }
  };
  const schedule = () => { if (!queued && !closed) { queued = true; queueMicrotask(sync); } };
  const unsubscribe = sessions.list.subscribe(schedule);
  sync();
  return () => { closed = true; unsubscribe(); for (const id of held.keys()) remove(id); };
}
