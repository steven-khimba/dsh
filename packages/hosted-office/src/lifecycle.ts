interface LeaseJob {
  readonly owner?: string;
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed';
}

const RUN_LEASE_RETRY_MAX_MS = 30_000;

/** Cancellation owned by one idle checkpoint; a newer turn supersedes it without retry. */
export class RunLeaseCheckpoint {
  readonly controller = new AbortController();
  superseded = false;

  supersede(): void {
    this.superseded = true;
    this.controller.abort(new Error('A newer agent turn superseded the idle lease checkpoint.'));
  }
}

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

/** Recheck tree completion when joined work or an idle session update raced the checkpoint. */
export function shouldRecheckRunLeaseAfterTreeWork(
  joined: boolean,
  status: 'idle' | 'running' | undefined,
  observedGeneration: number,
  currentGeneration: number,
  observedSequence: number,
  currentSequence: number | undefined,
): boolean {
  return status === 'idle'
    && observedGeneration === currentGeneration
    && (joined || observedSequence !== currentSequence);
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
