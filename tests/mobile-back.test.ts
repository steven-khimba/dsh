import { describe, expect, it, vi } from 'vitest';
import { createMobileBackStore } from '../packages/hosted-office/src/client/mobile-back.js';

describe('mobile back actions', () => {
  it('keeps actions scoped to their panel and clears them on teardown', () => {
    const store = createMobileBackStore();
    const one = vi.fn(); const two = vi.fn(); const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.set('properties', one); store.set('people', two);
    expect(store.has('properties')).toBe(true);
    expect(store.has(null)).toBe(false);
    store.invoke('people');
    expect(two).toHaveBeenCalledOnce(); expect(one).not.toHaveBeenCalled();
    store.set('people', undefined); store.invoke('people');
    expect(store.has('people')).toBe(false); expect(two).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledTimes(3); unsubscribe();
    store.set('properties', undefined);
    expect(listener).toHaveBeenCalledTimes(3);
  });
});
