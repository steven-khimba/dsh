import { describe, expect, it } from 'vitest';
import { loginRateLimited } from '../apps/gateway/src/auth.js';

describe('login throttle', () => {
  it('allows a burst then sheds load per client key', () => {
    const key = `test-${Math.random()}`;
    for (let i = 0; i < 30; i += 1) expect(loginRateLimited(key, 1_000_000 + i)).toBe(false);
    expect(loginRateLimited(key, 1_000_100)).toBe(true);
    expect(loginRateLimited('other-client', 1_000_100)).toBe(false);
    for (let i = 0; i < 10_000; i += 1) expect(loginRateLimited(key, 1_000_100)).toBe(true);
    expect(loginRateLimited(key, 1_060_000)).toBe(false);
  });
});
