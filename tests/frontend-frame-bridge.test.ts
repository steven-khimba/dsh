import { describe, expect, it, vi } from 'vitest';
import { createOfficeFrameBridge, trustedOfficeParentMessage } from '../apps/frontend/src/adapters/frame-bridge.js';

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
    bridge.post({ type: 'dsh-office:panel-ready' });
    expect(harness.target.postMessage).toHaveBeenLastCalledWith({ type: 'dsh-office:panel-ready' }, 'https://workspace.example');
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

  it('accepts only narrow parent messages from the bound window and origin', () => {
    const source = {} as Window;
    const options = { source, origin: 'https://workspace.example' };
    expect(trustedOfficeParentMessage({
      data: { type: 'dsh-office:panel-activity', active: true }, origin: options.origin, source,
    } as MessageEvent, options)).toEqual({ type: 'dsh-office:panel-activity', active: true });
    expect(trustedOfficeParentMessage({
      data: { type: 'dsh-office:panel-activity', active: 'true' }, origin: options.origin, source,
    } as MessageEvent, options)).toBeUndefined();
    expect(trustedOfficeParentMessage({
      data: 'dsh-office:refresh-profile', origin: options.origin, source,
    } as MessageEvent, options)).toBeUndefined();
    expect(trustedOfficeParentMessage({
      data: { type: 'dsh-office:panel-activity', active: true }, origin: 'https://attacker.example', source,
    } as MessageEvent, options)).toBeUndefined();
    expect(trustedOfficeParentMessage({
      data: { type: 'dsh-office:refresh-profile' }, origin: options.origin, source: {} as Window,
    } as MessageEvent, options)).toBeUndefined();
    for (const type of ['dsh-office:back-support', 'dsh-office:back', 'dsh-office:todo-invalidated'] as const) {
      expect(trustedOfficeParentMessage({ data: { type }, origin: options.origin, source } as MessageEvent, options)).toEqual({ type });
      expect(trustedOfficeParentMessage({ data: { type }, origin: 'https://attacker.example', source } as MessageEvent, options)).toBeUndefined();
      expect(trustedOfficeParentMessage({ data: { type }, origin: options.origin, source: {} as Window } as MessageEvent, options)).toBeUndefined();
    }
    expect(trustedOfficeParentMessage({
      data: { type: 'dsh-office:generic-rpc', method: 'fetch' }, origin: options.origin, source,
    } as MessageEvent, options)).toBeUndefined();
  });

  it('accepts a To-Do prepare intent only from the trusted shell with valid UUIDs', () => {
    const source = {} as Window;
    const options = { source, origin: 'https://workspace.example' };
    const data = { type: 'dsh-office:todo-prepare-request', taskId: 'd14db951-6de7-42ec-b854-1f748d246a92', requestId: 'ab0db951-6de7-42ec-b854-1f748d246a92' };
    expect(trustedOfficeParentMessage({ data, origin: options.origin, source } as MessageEvent, options)).toEqual(data);
    expect(trustedOfficeParentMessage({ data, origin: 'https://attacker.example', source } as MessageEvent, options)).toBeUndefined();
    expect(trustedOfficeParentMessage({ data: { ...data, taskId: 'bad' }, origin: options.origin, source } as MessageEvent, options)).toBeUndefined();
  });
});
