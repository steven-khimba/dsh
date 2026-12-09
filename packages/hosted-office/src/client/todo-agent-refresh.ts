/** Observe native session results without owning or replaying chat state. */
interface EventSource { getSnapshot(): unknown; subscribe(listener: () => void): () => void }
interface Reference { ready: Promise<{ eventSource: EventSource }>; release(): void }
interface Sessions {
  list: { getSnapshot(): { byId: Record<string, { running: boolean }> }; subscribe(listener: () => void): () => void };
  retain(id: string, options: { source: 'controllerOperation' }): Reference;
}

const mutationNames = new Set(['todo_create', 'todo_update', 'todo_checklist', 'todo_sources', 'todo_archive', 'todo_move', 'todo_delete', 'todo_link_conversation', 'todo_capture', 'todo_proactive_update', 'todo_undo']);
type Event = { type: string; seq: number; data?: Record<string, unknown> };
function events(snapshot: unknown): Event[] {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray((snapshot as { entries?: unknown }).entries)) return [];
  return (snapshot as { entries: unknown[] }).entries.flatMap(entry => {
    if (!entry || typeof entry !== 'object' || (entry as { type?: unknown }).type !== 'event') return [];
    const event = (entry as { event?: unknown }).event;
    if (!event || typeof event !== 'object') return [];
    const value = event as Partial<Event>;
    return typeof value.type === 'string' && typeof value.seq === 'number' && Number.isSafeInteger(value.seq) ? [value as Event] : [];
  });
}

/** Match successful results to actual To-Do mutation calls, never arbitrary tools. */
export function latestTodoMutationSequence(snapshot: unknown, knownCalls = new Set<string>()): number {
  const entries = events(snapshot);
  for (const event of entries) {
    if (event.type === 'tool/call' && event.data && typeof event.data['callId'] === 'string'
      && typeof event.data['name'] === 'string' && mutationNames.has(event.data['name'])) knownCalls.add(event.data['callId']);
  }
  // Call ids whose terminal result is already visible can never match again;
  // prune them so a long-lived observer does not retain every call forever.
  const settledCalls = new Set<string>();
  let latest = -1;
  for (const event of entries) {
    // PTC records each settled subcall with its own name and outcome. The
    // enclosing run_code may fail after a successful, already committed write.
    if (event.type === 'tool/ptc-dispatch' && event.data
      && event.data['isError'] === false && typeof event.data['name'] === 'string'
      && mutationNames.has(event.data['name'])) {
      latest = Math.max(latest, event.seq);
      continue;
    }
    if (event.type !== 'tool/result' || !event.data) continue;
    const message = event.data['message'];
    if (!message || typeof message !== 'object') continue;
    const value = message as { source?: { callId?: unknown }; isError?: unknown };
    if (typeof value.source?.callId === 'string') settledCalls.add(value.source.callId);
    if (value.isError !== true && typeof value.source?.callId === 'string' && knownCalls.has(value.source.callId)) latest = Math.max(latest, event.seq);
  }
  for (const callId of settledCalls) knownCalls.delete(callId);
  return latest;
}

/** Retain running sessions through initial history and the final turn event. */
export function observeRunningToolResults(sessions: Sessions, onResult: () => void): () => void {
  interface Entry { reference: Reference; dispose?: () => void; stopped: boolean; stoppedBeforeReady: boolean; cancelled: boolean; ready: boolean; baseline: number; latest: number; calls: Set<string>; timer?: ReturnType<typeof setTimeout>; read?: () => void }
  const held = new Map<string, Entry>();
  let closed = false;
  let queued = false;
  const remove = (id: string) => {
    const entry = held.get(id);
    if (!entry) return;
    held.delete(id); entry.cancelled = true; entry.dispose?.(); clearTimeout(entry.timer); entry.reference.release();
  };
  const sync = () => {
    queued = false;
    if (closed) return;
    const running = new Set(Object.entries(sessions.list.getSnapshot().byId).filter(([, row]) => row.running).map(([id]) => id));
    for (const [id, entry] of held) {
      entry.stopped = !running.has(id);
      if (entry.stopped && !entry.ready) entry.stoppedBeforeReady = true;
      if (entry.stopped) {
        if (!entry.timer) entry.timer = setTimeout(() => remove(id), 30_000);
        entry.read?.();
      } else if (entry.timer) { clearTimeout(entry.timer); delete entry.timer; }
    }
    for (const id of running) {
      if (held.has(id)) continue;
      let reference: Reference;
      try { reference = sessions.retain(id, { source: 'controllerOperation' }); } catch { continue; }
      const entry: Entry = { reference, cancelled: false, stopped: false, stoppedBeforeReady: false, ready: false, baseline: -1, latest: -1, calls: new Set() };
      held.set(id, entry);
      void reference.ready.then(({ eventSource }) => {
        if (closed || entry.cancelled) return;
        const initial = events(eventSource.getSnapshot());
        entry.baseline = Math.max(-1, ...initial.map(event => event.seq));
        entry.ready = true;
        entry.read = () => {
          const snapshot = eventSource.getSnapshot();
          const next = latestTodoMutationSequence(snapshot, entry.calls);
          if (next > entry.latest) { entry.latest = next; onResult(); }
          if (entry.stopped) {
            const history = events(snapshot);
            const end = Math.max(-1, ...history.filter(event => event.type === 'turn/end').map(event => event.seq));
            const start = Math.max(-1, ...history.filter(event => event.type === 'turn/start').map(event => event.seq));
            if (end >= start && end >= 0 && (entry.stoppedBeforeReady || end > entry.baseline)) remove(id);
          }
        };
        entry.dispose = eventSource.subscribe(entry.read);
        entry.read();
      }).catch(() => { if (held.get(id) === entry) remove(id); });
    }
  };
  const schedule = () => { if (!queued && !closed) { queued = true; queueMicrotask(sync); } };
  const unsubscribe = sessions.list.subscribe(schedule);
  sync();
  return () => { closed = true; unsubscribe(); for (const id of held.keys()) remove(id); };
}
