import { describe, expect, it, vi } from 'vitest';
import { frameCoalescer } from '../packages/hosted-office/src/client/frame-coalescer.js';

describe('animation frame update coalescing', () => {
  it('runs one update for a burst of notifications', () => {
    let callback: (() => void) | undefined;
    const request = vi.fn((next: () => void) => { callback = next; return 7; });
    const update = vi.fn();
    const coalescer = frameCoalescer(update, request, vi.fn());

    coalescer.schedule();
    coalescer.schedule();
    coalescer.schedule();

    expect(request).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
    callback?.();
    expect(update).toHaveBeenCalledOnce();

    coalescer.schedule();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('cancels pending work and ignores notifications after disposal', () => {
    let callback: (() => void) | undefined;
    const cancel = vi.fn();
    const update = vi.fn();
    const coalescer = frameCoalescer(update, next => { callback = next; return 11; }, cancel);

    coalescer.schedule();
    coalescer.dispose();
    callback?.();
    coalescer.schedule();

    expect(cancel).toHaveBeenCalledWith(11);
    expect(update).not.toHaveBeenCalled();
  });
});
