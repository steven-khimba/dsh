import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, transform } from 'esbuild';
import { patchClientLayout } from '../runtime/patch-client-layout.mjs';
import { patchChatMessageNavigation } from '../runtime/patch-chat-message-navigation.mjs';
import { patchPanelPrefetch } from '../runtime/patch-panel-prefetch.mjs';
import { patchOfficeComposer } from '../runtime/patch-office-composer.mjs';
import { patchPresentedResults } from '../runtime/patch-presented-results.mjs';
import { patchHostedEmailUi } from '../runtime/patch-hosted-email-ui.mjs';
import { patchUpstreamSkillArchives } from '../runtime/patch-upstream-skill-archives.mjs';
import { transformScheduleViewClient } from '../runtime/patch-schedule-view.mjs';
import { buildFrontend } from './build-frontend.mjs';
import { exportWorkspaceShell } from './export-workspace-shell.mjs';
import { withFrontendBuildLock } from './build-lock.mjs';
import { checkPicomatch } from './patch-picomatch.mjs';

/** @param {import('node:child_process').SpawnSyncReturns<Buffer>} result @param {string} target */
export function assertSuccessfulCompile(result, target) {
  if (result.error) throw new Error(`${target} compiler failed to start.`, { cause: result.error });
  if (result.signal) throw new Error(`${target} compiler was terminated by ${result.signal}.`);
  if (result.status !== 0) throw new Error(`${target} compiler exited with status ${String(result.status ?? 'unknown')}.`);
}

/**
 * Single producer for every workspace package's dist/ output. The dist/
 * directories are git-ignored build artefacts: the gateway and the tests
 * import packages from src/, while the container runtime and the browser
 * client load dist/ (see runtime/Dockerfile). Always rebuild through here
 * so the two can never silently diverge.
 */
async function producePackages() {
  await checkPicomatch();
  await patchClientLayout();
  await patchChatMessageNavigation();
  await patchPanelPrefetch();
  await patchOfficeComposer();
  await patchPresentedResults();
  await patchHostedEmailUi();
  await patchUpstreamSkillArchives();
  await buildFrontend();
  const node = resolve('node_modules/node/bin/node');
  const tsc = resolve('node_modules/@typescript/native/bin/tsc');
  const compile = spawnSync(node, [tsc, '-p', 'packages/hosted-office/tsconfig.json'], { stdio: 'inherit', env: { ...process.env, PATH: `${resolve('node_modules/node/bin')}:${process.env.PATH}` } });
  assertSuccessfulCompile(compile, 'Hosted office');
  await build({
    entryPoints: ['packages/hosted-office/src/client/index.ts'],
    outfile: 'packages/hosted-office/dist/client/index.js',
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2023',
  });
  const estateCompile = spawnSync(node, [tsc, '-p', 'packages/estate-agents/tsconfig.json'], { stdio: 'inherit' });
  assertSuccessfulCompile(estateCompile, 'Estate agents');
  await build({ entryPoints: ['packages/estate-agents/src/client.ts'], outfile: 'packages/estate-agents/dist/client.js', bundle: true, platform: 'browser', format: 'iife', target: 'es2023' });
  const crmCompile = spawnSync(node, [tsc, '-p', 'packages/crm-tools/tsconfig.json'], { stdio: 'inherit' });
  assertSuccessfulCompile(crmCompile, 'CRM tools');
  const clientEntry = 'packages/hosted-office/dist/client/index.js';
  const nativeSchedule = transformScheduleViewClient(await readFile('node_modules/@deepseek-ai/dsh-client-ui-schedule/lib/client.js', 'utf8'));
  const nativeDeliverables = await readFile('node_modules/@deepseek-ai/dsh-client-ui-deliverables/lib/client.js', 'utf8');
  const visualizeClient = await readFile('packages/hosted-office/node_modules/@nagi-ovo/dsh-visualize/lib/client.js', 'utf8');
  const frontend = await readFile('dist/frontend-build/workspace.js', 'utf8');
  const officeClient = await readFile(clientEntry, 'utf8');
  const assembled = `/*! @deepseek-ai/dsh-client-ui-schedule — MIT licensed native client factory */\n${nativeSchedule}\n/*! @deepseek-ai/dsh-client-ui-deliverables — MIT licensed native client factory */\n${nativeDeliverables}\n/*! @nagi-ovo/dsh-visualize — BSD-3-Clause licensed client factory */\n${visualizeClient}\n/*! DSH Office owned workspace views */\n${frontend}\n${officeClient}`;
  // Minify after assembling every factory so the native clients benefit too.
  // Keep their licence notices and the build audit's workspace banner inline.
  const client = await transform(assembled, { minify: true, platform: 'browser', target: 'es2023', legalComments: 'inline' });
  await writeFile(clientEntry, client.code);
  await exportWorkspaceShell();
}

export async function buildPackages() {
  return withFrontendBuildLock(producePackages);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await buildPackages();
