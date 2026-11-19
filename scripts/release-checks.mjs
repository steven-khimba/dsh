import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const repository = 'steven-khimba/dsh';
const requiredJobs = ['check', 'browser', 'runtime'];

/** @param {unknown} value */
function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('GitHub returned an invalid checks response.');
  return /** @type {Record<string, unknown>} */ (value);
}

/** @param {string} sha @param {string | undefined} token @param {typeof fetch} [request] */
export async function verifyReleaseChecks(sha, token, request = fetch) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Cannot determine the exact Git commit for release.');
  if (!token) throw new Error('Set the DSH_GITHUB_ACTIONS_READ_TOKEN Workers Builds secret.');
  const get = async (/** @type {string} */ path) => {
    const response = await request(`https://api.github.com/repos/${repository}/${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`GitHub release checks request failed (HTTP ${response.status}).`);
    return object(await response.json());
  };
  const result = await get(`actions/workflows/check.yml/runs?head_sha=${sha}&event=push&per_page=100`);
  if (!Array.isArray(result.workflow_runs)) throw new Error('GitHub returned no workflow runs.');
  const runs = result.workflow_runs.map(object).filter(run => run.head_sha === sha && run.event === 'push' && run.head_branch === 'main');
  const run = runs[0];
  if (!run || run.status !== 'completed' || run.conclusion !== 'success' || !Number.isSafeInteger(run.id)) {
    throw new Error(`The latest Repository checks push run for ${sha} has not succeeded.`);
  }
  const jobs = await get(`actions/runs/${String(run.id)}/jobs?filter=latest&per_page=100`);
  if (!Array.isArray(jobs.jobs)) throw new Error('GitHub returned no workflow jobs.');
  const entries = jobs.jobs.map(object);
  for (const name of requiredJobs) {
    const matches = entries.filter(job => job.name === name);
    if (matches.length !== 1 || matches[0].status !== 'completed' || matches[0].conclusion !== 'success') {
      throw new Error(`Required GitHub Actions job ${name} has not succeeded for ${sha}.`);
    }
  }
  console.log(`Verified GitHub Actions run ${String(run.id)} for ${sha}.`);
}

/** @param {string} sha @param {NodeJS.ProcessEnv} [environment] */
export function verifyWorkersBuildSource(sha, environment = process.env) {
  if (environment.WORKERS_CI !== '1') return;
  if (environment.WORKERS_CI_COMMIT_SHA !== sha) {
    throw new Error('The Cloudflare build commit does not match the checked-out Git commit.');
  }
  if (environment.WORKERS_CI_BRANCH !== 'release/production') {
    throw new Error('Production Workers Builds must run from the protected release/production branch.');
  }
}

export async function verifyCurrentReleaseChecks() {
  const sha = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).trim();
  verifyWorkersBuildSource(sha);
  await verifyReleaseChecks(sha, process.env.DSH_GITHUB_ACTIONS_READ_TOKEN);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { await verifyCurrentReleaseChecks(); }
  catch (error) { console.error(error instanceof Error ? error.message : 'Release checks failed.'); process.exitCode = 1; }
}
