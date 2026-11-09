interface LeaseJob {
  readonly owner?: string;
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed';
}

const RUN_LEASE_RETRY_MAX_MS = 30_000;

/** Bound the delay between attempts to release an idle lease. */
export function runLeaseRetryDelay(attempt: number): number {
  return Math.min(1000 * 2 ** Math.max(0, Math.min(attempt, 30)), RUN_LEASE_RETRY_MAX_MS);
}

/** Retry only the same idle generation while the runtime still accepts work. */
export function shouldRetryRunLeaseCheckpoint(
  quiescing: boolean,
  status: 'idle' | 'running' | undefined,
  observedGeneration: number,
  currentGeneration: number,
): boolean {
  return !quiescing && status !== 'running' && observedGeneration === currentGeneration;
}

/** Keep the task lease while its current turn or any detached owned work is live. */
export function shouldEndRunLease(
  status: 'idle' | 'running',
  observedGeneration: number,
  currentGeneration: number,
  jobs: Iterable<LeaseJob>,
  owner: string,
): boolean {
  if (status !== 'idle' || observedGeneration !== currentGeneration) return false;
  for (const job of jobs) {
    if (job.owner === owner && (job.status === 'running' || job.status === 'stopping')) return false;
  }
  return true;
}
