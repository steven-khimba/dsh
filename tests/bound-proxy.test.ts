import { describe, expect, it, vi } from 'vitest';
import { boundProxy } from '../packages/hosted-office/src/client/bound-proxy.js';

describe('receiver-safe proxy', () => {
  it('uses the target as the receiver for getters and returned methods', () => {
    const service = {
      value: 'kept',
      get method() {
        expect(this).toBe(service);
        return function (this: typeof service) { return this.value; };
      },
    };

    expect(boundProxy(service).method()).toBe('kept');
  });

  it('does not read an overridden target property', () => {
    const getter = vi.fn(() => 'native');
    const service = Object.defineProperty({} as { readonly name: string }, 'name', { get: getter });

    expect(boundProxy(service, { overrides: { name: 'hosted' } }).name).toBe('hosted');
    expect(getter).not.toHaveBeenCalled();
  });

  it('lets an interceptor preserve feature-specific getter timing', () => {
    const getter = vi.fn(() => 'native');
    const service = Object.defineProperty({} as { readonly name: string }, 'name', { get: getter });
    const proxy = boundProxy(service, {
      intercept(target, key) {
        return key === 'name' ? { value: Reflect.get(target, key, target) } : undefined;
      },
    });

    expect(getter).not.toHaveBeenCalled();
    expect(proxy.name).toBe('native');
    expect(getter).toHaveBeenCalledOnce();
  });
});
