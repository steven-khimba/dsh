import type { SnapshotStore } from './launch-intent.js';
import type { PropertyResultReference } from './property-file-review.js';

interface EventSource {
  getSnapshot(): unknown;
  subscribe(listener: () => void): () => void;
}

interface ResultSessionSource {
  list: SnapshotStore<unknown>;
  binding(sessionId: string): { eventSource: EventSource } | undefined;
}

/** Latest durable presentation sequence in a native Session event window. */
export function latestPresentedSequence(value: unknown): number {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { entries?: unknown }).entries)) return -1;
  let latest = -1;
  for (const item of (value as { entries: unknown[] }).entries) {
    if (!item || typeof item !== 'object' || (item as { type?: unknown }).type !== 'event') continue;
    const event = (item as { event?: unknown }).event;
    if (!event || typeof event !== 'object' || (event as { type?: unknown }).type !== 'deliverables/presented') continue;
    const seq = (event as { seq?: unknown }).seq;
    if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) latest = Math.max(latest, seq);
  }
  return latest;
}

/**
 * Observe one retained native Session and notify only for new durable
 * deliverables/presented events. Rebinding after reconnect is supported. The
 * initial history window is reconciled too, because its local event may become
 * visible immediately before the atomic server reference commits.
 */
export function observePresentedResults(
  sessions: ResultSessionSource,
  sessionId: string,
  onPresented: (eventSeq: number) => void,
): () => void {
  let source: EventSource | undefined;
  let disposeEvents: (() => void) | undefined;
  let baselineSet = false;
  let latest = -1;

  const read = () => {
    if (!source) return;
    const next = latestPresentedSequence(source.getSnapshot());
    if (!baselineSet) {
      baselineSet = true;
      latest = next;
      if (next >= 0) onPresented(next);
      return;
    }
    if (next <= latest) return;
    latest = next;
    onPresented(next);
  };
  const attach = () => {
    const next = sessions.binding(sessionId)?.eventSource;
    if (next === source) return;
    disposeEvents?.();
    source = next;
    if (!source) return;
    disposeEvents = source.subscribe(read);
    read();
  };

  const disposeList = sessions.list.subscribe(attach);
  attach();
  return () => {
    disposeList();
    disposeEvents?.();
  };
}

const PRESENTATION_RETRY_DELAYS_MS = [0, 50, 125, 250, 500, 1_000] as const;

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(resolve, milliseconds);
    signal.addEventListener('abort', () => {
      clearTimeout(timeout);
      reject(signal.reason);
    }, { once: true });
  });
}

/**
 * Read the server-owned result list after a durable native presentation. The
 * native event is visible just before its atomic server command returns, so a
 * bounded retry is required to avoid permanently accepting the pre-commit
 * list. The injected wait keeps the interleaving deterministic in tests.
 */
export async function resultsAfterPresentation(
  load: (signal: AbortSignal) => Promise<readonly PropertyResultReference[]>,
  eventSeq: number | undefined,
  signal: AbortSignal,
  wait: (milliseconds: number, signal: AbortSignal) => Promise<void> = abortableDelay,
): Promise<readonly PropertyResultReference[]> {
  for (const delay of PRESENTATION_RETRY_DELAYS_MS) {
    if (delay > 0) await wait(delay, signal);
    const results = await load(signal);
    // Event sequence is immutable per Session. Legacy path-only checkpoints
    // are also valid reconciliation rows, even though their origin remains
    // explicitly unverified.
    if (eventSeq === undefined || results.some(result => result.presentedEventSeq >= eventSeq)) return results;
  }
  throw new Error('The newly presented file is still being pinned. Reopen the property chat to try again.');
}
