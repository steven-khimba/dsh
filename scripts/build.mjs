import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { patchClientLayout } from '../runtime/patch-client-layout.mjs';
import { transformEmailClient } from '../runtime/patch-email-client.mjs';

await patchClientLayout();
const node = resolve('node_modules/node/bin/node');
const compile = spawnSync(node, ['node_modules/typescript/bin/tsc', '-p', 'packages/hosted-office/tsconfig.json'], { stdio: 'inherit', env: { ...process.env, PATH: `${resolve('node_modules/node/bin')}:${process.env.PATH}` } });
if (compile.status) process.exit(compile.status);
await build({
  entryPoints: ['packages/hosted-office/src/client/index.ts'],
  outfile: 'packages/hosted-office/dist/client/index.js',
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2023',
});
const estateCompile = spawnSync(node, ['node_modules/typescript/bin/tsc', '-p', 'packages/estate-agents/tsconfig.json'], { stdio: 'inherit' });
if (estateCompile.status) process.exit(estateCompile.status);
await build({ entryPoints: ['packages/estate-agents/src/client.ts'], outfile: 'packages/estate-agents/dist/client.js', bundle: true, platform: 'browser', format: 'iife', target: 'es2023' });
const crmCompile = spawnSync(node, ['node_modules/typescript/bin/tsc', '-p', 'packages/crm-tools/tsconfig.json'], { stdio: 'inherit' });
if (crmCompile.status !== 0) process.exit(crmCompile.status ?? 1);
const clientEntry = 'packages/hosted-office/dist/client/index.js';
const nativeSchedule = await readFile('node_modules/@deepseek-ai/dsh-client-ui-schedule/lib/client.js', 'utf8');
const nativeDeliverables = await readFile('node_modules/@deepseek-ai/dsh-client-ui-deliverables/lib/client.js', 'utf8');
const nativeEmail = transformEmailClient(await readFile('node_modules/dsh-email/lib/client.js', 'utf8'));
const officeClient = await readFile(clientEntry, 'utf8');
await writeFile(clientEntry, `/*! @deepseek-ai/dsh-client-ui-schedule — MIT licensed native client factory */\n${nativeSchedule}\n/*! @deepseek-ai/dsh-client-ui-deliverables — MIT licensed native client factory */\n${nativeDeliverables}\n/*! dsh-email — MIT licensed native client factory */\n${nativeEmail}\n${officeClient}`);
for (const args of [['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run', '--containers-rollout', 'none', '--outdir', 'dist/worker', '--config', 'wrangler.jsonc']]) {
  const result = spawnSync(node, args, { stdio: 'inherit', env: { ...process.env, PATH: `${resolve('node_modules/node/bin')}:${process.env.PATH}` } });
  if (result.status) process.exit(result.status);
}
