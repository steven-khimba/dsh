import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { patchClientLayout } from '../runtime/patch-client-layout.mjs';
import { patchPresentedResults } from '../runtime/patch-presented-results.mjs';
import { transformScheduleViewClient } from '../runtime/patch-schedule-view.mjs';
import { buildFrontend } from './build-frontend.mjs';

/**
 * Single producer for every workspace package's dist/ output. The dist/
 * directories are git-ignored build artefacts: the gateway and the tests
 * import packages from src/, while the container runtime and the browser
 * client load dist/ (see runtime/Dockerfile). Always rebuild through here
 * so the two can never silently diverge.
 */
export async function buildPackages() {
  await patchClientLayout();
  await patchPresentedResults();
  await buildFrontend();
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
  const nativeSchedule = transformScheduleViewClient(await readFile('node_modules/@deepseek-ai/dsh-client-ui-schedule/lib/client.js', 'utf8'));
  const nativeDeliverables = await readFile('node_modules/@deepseek-ai/dsh-client-ui-deliverables/lib/client.js', 'utf8');
  const frontend = await readFile('dist/frontend-build/workspace.js', 'utf8');
  const officeClient = await readFile(clientEntry, 'utf8');
  await writeFile(clientEntry, `/*! @deepseek-ai/dsh-client-ui-schedule — MIT licensed native client factory */\n${nativeSchedule}\n/*! @deepseek-ai/dsh-client-ui-deliverables — MIT licensed native client factory */\n${nativeDeliverables}\n/*! DSH Office owned workspace views */\n${frontend}\n${officeClient}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await buildPackages();
