import { describe, expect, it, vi } from 'vitest';
import { verifyReleaseChecks } from '../scripts/release-checks.mjs';

const sha = 'a'.repeat(40);
const jobs = ['check', 'browser', 'runtime'].map(name => ({ name, status: 'completed', conclusion: 'success' }));
const run = { id: 123, head_sha: sha, event: 'push', head_branch: 'main', status: 'completed', conclusion: 'success' };
function api(runs: unknown[], resultJobs: unknown[]) {
  return vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify(
    String(url).includes('/jobs?') ? { jobs: resultJobs } : { workflow_runs: runs },
  ), { status: 200 })) as unknown as typeof fetch;
}

describe('production release checks', () => {
  it('accepts a successful push run with all required jobs for the exact commit', async () => {
    const request = api([run], jobs);
    await expect(verifyReleaseChecks(sha, 'test-token', request)).resolves.toBeUndefined();
  });
  it('rejects missing tokens, mismatched commits, failed or incomplete runs and jobs', async () => {
    await expect(verifyReleaseChecks(sha, undefined, api([run], jobs))).rejects.toThrow();
    await expect(verifyReleaseChecks(sha, 'x', api([{ ...run, head_branch: 'feature' }], jobs))).rejects.toThrow();
    await expect(verifyReleaseChecks(sha, 'x', api([{ ...run, head_sha: 'b'.repeat(40) }], jobs))).rejects.toThrow();
    await expect(verifyReleaseChecks(sha, 'x', api([{ ...run, conclusion: 'failure' }, run], jobs))).rejects.toThrow();
    await expect(verifyReleaseChecks(sha, 'x', api([run], jobs.slice(1)))).rejects.toThrow();
    await expect(verifyReleaseChecks(sha, 'x', api([run], jobs.map(job => job.name === 'check' ? { ...job, conclusion: 'skipped' } : job)))).rejects.toThrow();
  });
  it('fails closed when GitHub is unavailable', async () => {
    const request = vi.fn(async () => new Response('', { status: 403 })) as unknown as typeof fetch;
    await expect(verifyReleaseChecks(sha, 'x', request)).rejects.toThrow('HTTP 403');
  });
});
