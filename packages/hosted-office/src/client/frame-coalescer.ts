export interface FrameCoalescer {
  schedule(): void;
  dispose(): void;
}

/** Collapse a burst of DOM notifications into one update before the next paint. */
export function frameCoalescer(
  update: () => void,
  requestFrame: (callback: () => void) => number,
  cancelFrame: (handle: number) => void,
): FrameCoalescer {
  let pending: number | undefined;
  let disposed = false;
  return {
    schedule() {
      if (disposed || pending !== undefined) return;
      pending = requestFrame(() => {
        pending = undefined;
        if (!disposed) update();
      });
    },
    dispose() {
      disposed = true;
      if (pending !== undefined) cancelFrame(pending);
      pending = undefined;
    },
  };
}

interface DomMutationObserver {
  observe(target: unknown, options: unknown): void;
  disconnect(): void;
}
type DomMutationObserverCtor = new (callback: () => void) => DomMutationObserver;

/** Observe DOM mutations and return the disconnect cleanup. Structural typing
 * keeps this module free of DOM-lib references (the root program must not
 * pull DOM globals into the Workers-typed gateway program). */
export function observeDomMutations(target: unknown, options: unknown, onMutation: () => void): () => void {
  const Observer = (globalThis as unknown as { MutationObserver: DomMutationObserverCtor }).MutationObserver;
  const observer = new Observer(onMutation);
  observer.observe(target, options);
  return () => observer.disconnect();
}
