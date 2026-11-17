import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { isDirectExecution } from './guard-filesystem.mjs';
import { withFrontendBuildLock } from './build-lock.mjs';

/**
 * Release builds use source time so rebuilding an exact commit produces the
 * same hashed assets. Interactive local builds retain the actual build time.
 *
 * @param {NodeJS.ProcessEnv} [environment]
 * @param {{ commitTime?: (sha: string) => string, now?: () => Date }} [providers]
 */
export function frontendBuildTime(environment = process.env, providers = {}) {
  const sourceEpoch = environment.SOURCE_DATE_EPOCH;
  if (sourceEpoch !== undefined) {
    if (!/^\d+$/u.test(sourceEpoch)) throw new Error('SOURCE_DATE_EPOCH must be a non-negative integer number of seconds.');
    const date = new Date(Number(sourceEpoch) * 1000);
    if (!Number.isSafeInteger(Number(sourceEpoch)) || Number.isNaN(date.valueOf())) throw new Error('SOURCE_DATE_EPOCH is outside the supported date range.');
    return date.toISOString();
  }
  const releaseSha = environment.WORKERS_CI_COMMIT_SHA;
  if (releaseSha !== undefined) {
    if (!/^[a-f0-9]{40}$/u.test(releaseSha)) throw new Error('WORKERS_CI_COMMIT_SHA must be an exact Git commit.');
    const commitTime = providers.commitTime ?? (sha => execFileSync('git', ['show', '--no-patch', '--format=%cI', sha], { encoding: 'utf8' }).trim());
    const date = new Date(commitTime(releaseSha));
    if (Number.isNaN(date.valueOf())) throw new Error('Could not determine the release commit time.');
    return date.toISOString();
  }
  return (providers.now?.() ?? new Date()).toISOString();
}

async function produceFrontend() {
  const output = resolve('dist/frontend');
  const metadata = resolve('dist/frontend-build');
  await rm(output, { recursive: true, force: true });
  await rm(metadata, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  await mkdir(metadata, { recursive: true });
  await cp('apps/frontend/public', output, { recursive: true });
  const define = { DSH_FRONTEND_BUILD_TIME: JSON.stringify(frontendBuildTime()) };
  const account = await build({ entryPoints: ['apps/frontend/src/account.tsx'], outdir: `${output}/office-assets`, entryNames: '[name]-[hash]', chunkNames: '[name]-[hash]', assetNames: '[name]-[hash]', splitting: true, bundle: true, minify: true, platform: 'browser', format: 'esm', target: 'es2023', metafile: true, define });
  const workspace = await build({ entryPoints: ['apps/frontend/src/workspace.tsx'], outfile: `${metadata}/workspace.cjs`, bundle: true, minify: true, platform: 'browser', format: 'cjs', target: 'es2023', external: ['react', 'react-dom', 'react/jsx-runtime'], metafile: true, define });
  const inputs = Object.keys(workspace.metafile.inputs);
  if (inputs.some(path => /(?:^|\/)react(?:-dom)?\//u.test(path))) throw new Error('The workspace frontend must reuse the Harness React runtime.');
  if (inputs.some(path => /(?:^|\/)react-router(?:-dom)?\//u.test(path))) throw new Error('The account router must not enter the Harness workspace bundle.');
  const accountEntry = Object.entries(account.metafile.outputs).find(([, value]) => value.entryPoint === 'apps/frontend/src/account.tsx');
  if (!accountEntry?.[1].cssBundle) throw new Error('The account build is missing its entry script or styles.');
  /** @param {string} path */
  const assetPath = path => '/' + relative(output, resolve(path)).split('\\').join('/');
  const html = (await readFile('apps/frontend/index.html', 'utf8')).replace('__ACCOUNT_SCRIPT__', assetPath(accountEntry[0])).replace('__ACCOUNT_STYLE__', assetPath(accountEntry[1].cssBundle));
  const code = await readFile(`${metadata}/workspace.cjs`, 'utf8');
  const css = await readFile(`${metadata}/workspace.css`, 'utf8');
  await writeFile(`${metadata}/workspace.js`, `window.__ModuleLoader__.load({id:"@dsh-office/frontend",factory(require){const module={exports:{}};\n${code}\nreturn {...module.exports,style:${JSON.stringify(css)}};}});\n`);
  await rm(`${metadata}/workspace.cjs`);
  await writeFile(`${output}/index.html`, html);
  await build({ entryPoints: ['apps/frontend/src/appearance-bootstrap.ts'], outfile: `${output}/appearance.js`, bundle: true, minify: true, platform: 'browser', format: 'iife', target: 'es2023' });
  await writeFile(`${metadata}/metafile.json`, JSON.stringify({ account: account.metafile, workspace: workspace.metafile }, null, 2));
  await writeFile(`${metadata}/asset-manifest.json`, JSON.stringify({ script: assetPath(accountEntry[0]), stylesheet: assetPath(accountEntry[1].cssBundle), prefix: '/office-assets/' }, null, 2));
}

export async function buildFrontend() {
  return withFrontendBuildLock(produceFrontend);
}

if (isDirectExecution(import.meta.url)) await buildFrontend();
