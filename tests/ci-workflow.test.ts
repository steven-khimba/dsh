import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type Step = { env?: Record<string, string>; if?: string; name?: string; run?: string };
type Job = {
  if?: string;
  needs?: string | string[];
  name?: string;
  strategy?: { 'fail-fast'?: boolean; matrix?: { shard?: number[] } };
  steps?: Step[];
};
const matrixShard = '$' + '{{ matrix.shard }}';
const browserShardResult = '$' + '{{ needs.browser_shard.result }}';

describe('repository checks workflow', () => {
  const workflow = parse(readFileSync('.github/workflows/check.yml', 'utf8')) as {
    jobs: Record<string, Job>;
  };

  it('runs the complete browser suite over four isolated shards', () => {
    const shard = workflow.jobs.browser_shard;
    expect(shard?.strategy).toMatchObject({
      'fail-fast': false,
      matrix: { shard: [1, 2, 3, 4] },
    });
    expect(shard?.steps).toContainEqual(expect.objectContaining({
      run: `npm run test:frontend:browser -- --shard=${matrixShard}/4`,
    }));
    expect(shard?.steps).toContainEqual({
      if: 'matrix.shard == 1',
      run: 'npm run test:browser-policy',
    });
    expect(shard?.steps).toContainEqual({
      if: 'matrix.shard == 1',
      run: 'npm run test:frontend:workspace',
    });
  });

  it('retains a fail-closed aggregate browser release gate', () => {
    const browser = workflow.jobs.browser;
    expect(browser).toMatchObject({
      if: 'always()',
      needs: 'browser_shard',
    });
    const gate = browser?.steps?.find(step => step.name === 'Require every browser shard');
    expect(gate).toMatchObject({
      env: { SHARD_RESULT: browserShardResult },
      run: 'test "$SHARD_RESULT" = success',
    });
    for (const result of ['failure', 'cancelled', 'skipped']) {
      expect(spawnSync('sh', ['-c', gate?.run ?? 'exit 1'], {
        env: { ...process.env, SHARD_RESULT: result },
      }).status).not.toBe(0);
    }
    expect(spawnSync('sh', ['-c', gate?.run ?? 'exit 1'], {
      env: { ...process.env, SHARD_RESULT: 'success' },
    }).status).toBe(0);
  });
});
