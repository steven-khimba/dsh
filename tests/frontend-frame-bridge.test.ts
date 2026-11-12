import { describe, expect, it, vi } from 'vitest';
import { createOfficeFrameBridge } from '../apps/frontend/src/adapters/frame-bridge.js';

type MessageListener = (event: MessageEvent) => void;

function frameHarness() {
  let listener: MessageListener | undefined;
  const events = {
    addEventListener: vi.fn((_type: string, next: EventListenerOrEventListenerObject) => {
      listener = next as MessageListener;
    }),
    removeEventListener: vi.fn(),
  };
  const target = { postMessage: vi.fn() } as unknown as Window;
  return { events, target, emit: (event: MessageEvent) => { listener?.(event); } };
}

describe('frontend frame bridge', () => {
  it('posts only to the configured origin', () => {
    const harness = frameHarness();
    const bridge = createOfficeFrameBridge({ target: harness.target, targetOrigin: 'https://workspace.example/path', events: harness.events as never });
    bridge.post({ type: 'dsh-office:section', value: 'today' });
    expect(harness.target.postMessage).toHaveBeenCalledWith({ type: 'dsh-office:section', value: 'today' }, 'https://workspace.example');
  });

  it('accepts an acknowledgement only from the bound window and origin', async () => {
    vi.useFakeTimers();
    const harness = frameHarness();
    const bridge = createOfficeFrameBridge({ target: harness.target, targetOrigin: 'https://workspace.example', events: harness.events as never, timeoutMs: 20 });
    const acknowledgement = bridge.waitForSignedOutAck('nonce');
    harness.emit({ data: { type: 'dsh-office:signed-out-ack', value: 'nonce' }, origin: 'https://attacker.example', source: harness.target } as MessageEvent);
    harness.emit({ data: { type: 'dsh-office:signed-out-ack', value: 'nonce' }, origin: 'https://workspace.example', source: {} as Window } as MessageEvent);
    await vi.advanceTimersByTimeAsync(20);
    await expect(acknowledgement).resolves.toBe(false);
    vi.useRealTimers();
  });
});
