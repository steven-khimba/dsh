import { describe, expect, it } from 'vitest';
import { shouldEndRunLease } from '../packages/hosted-office/src/lifecycle.js';

describe('hosted office task leases', () => {
  it('retains the lease while an idle agent owns detached work', () => {
    expect(shouldEndRunLease('idle', 3, 3, [{ owner: 'session', status: 'running' }], 'session')).toBe(false);
    expect(shouldEndRunLease('idle', 3, 3, [{ owner: 'session', status: 'stopping' }], 'session')).toBe(false);
  });

  it('ends only the unchanged idle generation after owned jobs settle', () => {
    expect(shouldEndRunLease('idle', 3, 3, [{ owner: 'session', status: 'completed' }], 'session')).toBe(true);
    expect(shouldEndRunLease('running', 3, 3, [], 'session')).toBe(false);
    expect(shouldEndRunLease('idle', 3, 4, [], 'session')).toBe(false);
  });
});
