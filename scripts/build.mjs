import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { withFrontendBuildLock } from './build-lock.mjs';
import { buildPackages } from './build-packages.mjs';

await withFrontendBuildLock(async () => {
  await buildPackages();
  const node = resolve('node_modules/node/bin/node');
  const args = ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run', '--containers-rollout', 'none', '--outdir', 'dist/worker', '--config', 'wrangler.jsonc'];
  execFileSync(node, args, { stdio: 'inherit', env: { ...process.env, PATH: `${resolve('node_modules/node/bin')}:${process.env.PATH}` } });
});
