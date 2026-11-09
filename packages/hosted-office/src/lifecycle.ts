interface LeaseJob {
  readonly owner?: string;
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed';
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
