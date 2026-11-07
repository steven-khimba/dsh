import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
const node = resolve('node_modules/node/bin/node');
for (const args of [['node_modules/typescript/bin/tsc', '-p', 'packages/hosted-office/tsconfig.json'], ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run', '--containers-rollout', 'none', '--outdir', 'dist/worker', '--config', 'wrangler.jsonc']]) {
  const result = spawnSync(node, args, { stdio: 'inherit', env: { ...process.env, PATH: `${resolve('node_modules/node/bin')}:${process.env.PATH}` } });
  if (result.status) process.exit(result.status);
}
