interface LeaseJob {
  readonly owner?: string;
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed';
}

const RUN_LEASE_RETRY_MAX_MS = 30_000;

/** Wall-clock limit for one leased task run. */
export const RUN_TASK_LIMIT_MS = 15 * 60 * 1000;

/**
 * Arm the task-limit timer for a session once. When it fires the entry is
 * removed before `onFire` runs, so a later turn of a new generation can arm a
 * fresh timer instead of inheriting a spent one that never fires again.
 */
export function armRunTaskTimer(
  timers: Map<string, ReturnType<typeof setTimeout>>,
  sessionId: string,
  onFire: () => void,
): void {
  if (timers.has(sessionId)) return;
  const timer = setTimeout(() => {
    if (timers.get(sessionId) === timer) timers.delete(sessionId);
    onFire();
  }, RUN_TASK_LIMIT_MS);
  timers.set(sessionId, timer);
}

/** Cancel and forget a session's task-limit timer (lease end / disposal). */
export function clearRunTaskTimer(timers: Map<string, ReturnType<typeof setTimeout>>, sessionId: string): void {
  clearTimeout(timers.get(sessionId));
  timers.delete(sessionId);
}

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
