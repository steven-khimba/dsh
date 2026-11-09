import { describe, expect, it } from 'vitest';
import { runLeaseRetryDelay, shouldEndRunLease, shouldRetryRunLeaseCheckpoint } from '../packages/hosted-office/src/lifecycle.js';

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

  it('backs off checkpoint retries and fences stale generations and shutdown', () => {
    expect([0, 1, 2, 10].map(runLeaseRetryDelay)).toEqual([1000, 2000, 4000, 30000]);
    expect(shouldRetryRunLeaseCheckpoint(false, 'idle', 3, 3)).toBe(true);
    expect(shouldRetryRunLeaseCheckpoint(false, undefined, 3, 3)).toBe(true);
    expect(shouldRetryRunLeaseCheckpoint(false, 'running', 3, 3)).toBe(false);
    expect(shouldRetryRunLeaseCheckpoint(false, 'idle', 3, 4)).toBe(false);
    expect(shouldRetryRunLeaseCheckpoint(true, 'idle', 3, 3)).toBe(false);
  });
});
