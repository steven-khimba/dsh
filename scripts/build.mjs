import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { buildPackages } from './build-packages.mjs';

await buildPackages();
const node = resolve('node_modules/node/bin/node');
for (const args of [['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run', '--containers-rollout', 'none', '--outdir', 'dist/worker', '--config', 'wrangler.jsonc']]) {
  const result = spawnSync(node, args, { stdio: 'inherit', env: { ...process.env, PATH: `${resolve('node_modules/node/bin')}:${process.env.PATH}` } });
  if (result.status) process.exit(result.status);
}
