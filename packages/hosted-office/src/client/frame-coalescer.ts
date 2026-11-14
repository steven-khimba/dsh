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
