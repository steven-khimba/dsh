import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import { build } from 'esbuild';
import { isDirectExecution } from './guard-filesystem.mjs';

export async function buildFrontend() {
  const output = resolve('dist/frontend');
  const metadata = resolve('dist/frontend-build');
  await rm(output, { recursive: true, force: true });
  await rm(metadata, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  await mkdir(metadata, { recursive: true });
  await cp('apps/frontend/public', output, { recursive: true });
  const account = await build({ entryPoints: ['apps/frontend/src/account.tsx', 'apps/frontend/src/mobile-login.ts'], outdir: `${output}/office-assets`, entryNames: '[name]-[hash]', chunkNames: '[name]-[hash]', assetNames: '[name]-[hash]', splitting: true, bundle: true, minify: true, platform: 'browser', format: 'esm', target: 'es2023', metafile: true });
  const workspace = await build({ entryPoints: ['apps/frontend/src/workspace.tsx'], outfile: `${metadata}/workspace.cjs`, bundle: true, minify: true, platform: 'browser', format: 'cjs', target: 'es2023', external: ['react', 'react-dom', 'react/jsx-runtime'], metafile: true });
  const inputs = Object.keys(workspace.metafile.inputs);
  if (inputs.some(path => /(?:^|\/)react(?:-dom)?\//u.test(path))) throw new Error('The workspace frontend must reuse the Harness React runtime.');
  if (inputs.some(path => /(?:^|\/)react-router(?:-dom)?\//u.test(path))) throw new Error('The account router must not enter the Harness workspace bundle.');
  const accountEntry = Object.entries(account.metafile.outputs).find(([, value]) => value.entryPoint === 'apps/frontend/src/account.tsx');
  const mobileLoginEntry = Object.entries(account.metafile.outputs).find(([, value]) => value.entryPoint === 'apps/frontend/src/mobile-login.ts');
  if (!accountEntry?.[1].cssBundle) throw new Error('The account build is missing its entry script or styles.');
  if (!mobileLoginEntry?.[1].cssBundle) throw new Error('The mobile sign-in build is missing its entry script or styles.');
  const assetPath = path => '/' + relative(output, resolve(path)).split('\\').join('/');
  const html = (await readFile('apps/frontend/index.html', 'utf8')).replace('__ACCOUNT_SCRIPT__', assetPath(accountEntry[0])).replace('__ACCOUNT_STYLE__', assetPath(accountEntry[1].cssBundle));
  const mobileLoginHtml = (await readFile('apps/frontend/mobile-login.html', 'utf8'))
    .replace('__MOBILE_LOGIN_SCRIPT__', assetPath(mobileLoginEntry[0]))
    .replace('__MOBILE_LOGIN_STYLE__', assetPath(mobileLoginEntry[1].cssBundle));
  const code = await readFile(`${metadata}/workspace.cjs`, 'utf8');
  const css = await readFile(`${metadata}/workspace.css`, 'utf8');
  await writeFile(`${metadata}/workspace.js`, `window.__ModuleLoader__.load({id:"@dsh-office/frontend",factory(require){const module={exports:{}};\n${code}\nreturn {...module.exports,style:${JSON.stringify(css)}};}});\n`);
  await rm(`${metadata}/workspace.cjs`);
  await writeFile(`${output}/index.html`, html);
  await writeFile(`${output}/mobile-login.html`, mobileLoginHtml);
  await build({ entryPoints: ['apps/frontend/src/appearance-bootstrap.ts'], outfile: `${output}/appearance.js`, bundle: true, minify: true, platform: 'browser', format: 'iife', target: 'es2023' });
  await writeFile(`${metadata}/metafile.json`, JSON.stringify({ account: account.metafile, workspace: workspace.metafile }, null, 2));
  await writeFile(`${metadata}/asset-manifest.json`, JSON.stringify({ script: assetPath(accountEntry[0]), stylesheet: assetPath(accountEntry[1].cssBundle), mobileLoginScript: assetPath(mobileLoginEntry[0]), mobileLoginStylesheet: assetPath(mobileLoginEntry[1].cssBundle), prefix: '/office-assets/' }, null, 2));
}

if (isDirectExecution(import.meta.url)) await buildFrontend();
