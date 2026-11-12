import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDirectExecution } from './guard-filesystem.mjs';

const PACKAGES = [
  { name: 'estate-agents', outputs: ['dist/index.js', 'dist/contracts.js', 'dist/client.js'], imports: ['dist/index.js', 'dist/contracts.js'] },
  { name: 'crm-tools', outputs: ['dist/index.js', 'dist/manifest.js'], imports: ['dist/index.js', 'dist/manifest.js'] },
  { name: 'hosted-office', outputs: ['dist/index.js', 'dist/client/index.js'], imports: ['dist/index.js'] },
];
const CLIENT_BANNER = 'DSH Office owned workspace views';

async function newestSourceMtime(directory) {
  let newest = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = join(directory, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, await newestSourceMtime(target));
    else if (/\.(?:ts|tsx|css)$/u.test(entry.name)) newest = Math.max(newest, (await stat(target)).mtimeMs);
  }
  return newest;
}

/**
 * The gateway and tests import workspace packages from src/, but the
 * container runtime and browser client ship dist/ (runtime/Dockerfile).
 * This gate proves the artefacts that actually ship exist, are at least
 * as new as their sources, and load under strict Node ESM.
 */
export async function auditDist(root) {
  const errors = [];
  for (const pkg of PACKAGES) {
    const base = join(root, 'packages', pkg.name);
    let indexMtime;
    for (const output of pkg.outputs) {
      try {
        const info = await stat(join(base, output));
        if (info.size === 0) errors.push(`Empty build output packages/${pkg.name}/${output}; run npm run build:packages.`);
        if (output === 'dist/index.js') indexMtime = info.mtimeMs;
      } catch {
        errors.push(`Missing build output packages/${pkg.name}/${output}; run npm run build:packages.`);
      }
    }
    if (indexMtime !== undefined) {
      const newest = await newestSourceMtime(join(base, 'src'));
      if (newest > indexMtime) errors.push(`Stale build output for ${pkg.name}: src/ is newer than dist/index.js; run npm run build:packages.`);
    }
    for (const entry of pkg.imports) {
      try { await import(pathToFileURL(join(base, entry)).href); }
      catch (error) { errors.push(`Build output packages/${pkg.name}/${entry} does not load: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }
  try {
    const client = await readFile(join(root, 'packages/hosted-office/dist/client/index.js'), 'utf8');
    if (!client.includes(CLIENT_BANNER)) errors.push('Hosted-office client bundle is missing the native client factories; run npm run build:packages.');
  } catch { /* Missing output already reported above. */ }
  return errors;
}

/** The account Worker publishes only this owned build, never source or workspace factories. */
export async function auditFrontend(root) {
  const errors = [];
  try {
    const publicRoot = join(root, 'dist/frontend');
    const manifest = JSON.parse(await readFile(join(root, 'dist/frontend-build/asset-manifest.json'), 'utf8'));
    const metadata = JSON.parse(await readFile(join(root, 'dist/frontend-build/metafile.json'), 'utf8'));
    for (const field of ['script', 'stylesheet', 'mobileLoginScript', 'mobileLoginStylesheet']) {
      const path = manifest[field];
      if (typeof path !== 'string' || !/^\/office-assets\/[A-Za-z0-9_-]+\.(?:js|css)$/u.test(path)) {
        errors.push(`Invalid frontend manifest ${field}.`); continue;
      }
      if (!(await stat(join(publicRoot, path))).size) errors.push(`Empty frontend asset ${path}.`);
    }
    for (const page of ['index.html', 'mobile-login.html']) {
      const html = await readFile(join(publicRoot, page), 'utf8');
      if (/__(?:ACCOUNT|MOBILE_LOGIN)_/u.test(html)) errors.push(`Unresolved frontend template ${page}.`);
      if (/\/(?:app|crm-[a-z-]+|estate-[a-z-]+|today|email)\.js/u.test(html)) errors.push(`Retired frontend entry in ${page}.`);
      for (const match of html.matchAll(/<(?:script\b[^>]*\bsrc|link\b[^>]*\bhref)="(\/[^"?#]+)"/gu)) {
        try { await stat(join(publicRoot, match[1])); }
        catch { errors.push(`Missing local frontend resource ${match[1]} in ${page}.`); }
      }
    }
    const workspaceInputs = Object.keys(metadata.workspace.inputs);
    if (workspaceInputs.some(path => /(?:^|\/)react(?:-dom|-router(?:-dom)?)?\//u.test(path))) errors.push('Workspace bundle duplicates React or the account router.');
    for (const bundle of [metadata.account, metadata.workspace]) {
      if (Object.keys(bundle.inputs).some(path => path.startsWith('apps/gateway/public/'))) errors.push('A frontend bundle imports retired presentation.');
    }
    const published = await readdir(publicRoot);
    for (const file of ['workspace.js', 'workspace.cjs', 'workspace.css', 'metafile.json', 'asset-manifest.json']) {
      if (published.includes(file)) errors.push(`Internal frontend build file is publicly served: ${file}.`);
    }
  } catch (error) { errors.push(`Frontend build audit failed: ${error instanceof Error ? error.message : String(error)}`); }
  try { await stat(join(root, 'apps/gateway/public')); errors.push('Retired gateway frontend directory has returned.'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return errors;
}

async function main() {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const errors = [...await auditDist(root), ...await auditFrontend(root)];
  if (errors.length) {
    process.stderr.write(`Dist check failed:\n${errors.map(error => `- ${error}`).join('\n')}\n`);
    process.exitCode = 1;
  } else process.stdout.write('Built package outputs are present, fresh and importable.\n');
}

if (isDirectExecution(import.meta.url)) await main();
