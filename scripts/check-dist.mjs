import { readdir, readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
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

/** Publish the owned account build and audited native shell; keep intermediate factories and metadata private. */
export async function auditFrontend(root) {
  const errors = [];
  try {
    const publicRoot = join(root, 'dist/frontend');
    const manifest = JSON.parse(await readFile(join(root, 'dist/frontend-build/asset-manifest.json'), 'utf8'));
    const metadata = JSON.parse(await readFile(join(root, 'dist/frontend-build/metafile.json'), 'utf8'));
    for (const field of ['script', 'stylesheet']) {
      const path = manifest[field];
      if (typeof path !== 'string' || !/^\/office-assets\/[A-Za-z0-9_-]+\.(?:js|css)$/u.test(path)) {
        errors.push(`Invalid frontend manifest ${field}.`); continue;
      }
      if (!(await stat(join(publicRoot, path))).size) errors.push(`Empty frontend asset ${path}.`);
    }
    for (const page of ['index.html']) {
      const html = await readFile(join(publicRoot, page), 'utf8');
      if (/__ACCOUNT_/u.test(html)) errors.push(`Unresolved frontend template ${page}.`);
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
    const shellManifest = JSON.parse(await readFile(join(root, 'dist/frontend-build/workspace-shell.json'), 'utf8'));
    const shell = await readFile(join(publicRoot, 'workspace-shell.html'), 'utf8');
    if (shellManifest.shell !== '/workspace-shell') errors.push('Native workspace shell manifest has an invalid shell route.');
    if (typeof shellManifest.assetPrefix !== 'string' || !/^\/office-assets\/native\/[a-f0-9]{20}$/u.test(shellManifest.assetPrefix)) {
      errors.push('Native workspace shell manifest has an invalid immutable prefix.');
    }
    if (createHash('sha256').update(shell).digest('hex') !== shellManifest.shellSha256) errors.push('Native workspace shell digest does not match its manifest.');
    if (!shell.includes('<base href="/">') || !shell.includes('data-dsh-static-transport') || !shell.includes('"generationReadyTimeoutMs":150000')
      || /(?:src|href)="plugins\//u.test(shell)) {
      errors.push('Native workspace shell has an invalid root, plugin route, or cold-start recovery contract.');
    }
    if (!shellManifest.entries?.includes('@dsh-office/hosted-office')
      || !shellManifest.entries?.includes('@deepseek-ai/dsh-client-ui-directory-picker-browse')
      || !shell.includes('globalThis["__DSH_DIRECTORY_PICKER_BACKEND__"] = {"kind":"browse"}')) {
      errors.push('Native workspace shell does not contain the hosted browser composition.');
    }
    for (const resource of shellManifest.resources ?? []) {
      if (typeof resource.asset !== 'string' || !resource.asset.startsWith(`${shellManifest.assetPrefix}/`)) {
        errors.push('Native workspace shell resource escaped its immutable prefix.'); continue;
      }
      try {
        const bytes = await readFile(join(publicRoot, resource.asset));
        if (createHash('sha256').update(bytes).digest('hex') !== resource.sha256 || bytes.length !== resource.bytes) {
          errors.push(`Native workspace shell resource digest mismatch: ${resource.asset}.`);
        }
      } catch { errors.push(`Missing native workspace shell resource ${resource.asset}.`); }
    }
    for (const fileName of ['client.terminal.js', 'client.pdf.js', 'client.excel.js', 'client.frontmatter-fields.js']) {
      if (!shellManifest.resources?.some(resource => resource.kind === 'chunk' && resource.source.includes(`/${fileName}?rev=`))) {
        errors.push(`Native workspace shell is missing required chunk ${fileName}.`);
      }
    }
    for (const fileName of [
      'client.react.js', 'client.react-jsx-runtime.js', 'client.react-dom.js',
      'client.react-dom-client.js', 'client.react-virtual.js', 'client.rolldown-runtime.js',
    ]) {
      if (!shellManifest.resources?.some(resource => resource.kind === 'chunk'
        && resource.source.startsWith('plugins/@deepseek-ai/dsh-client-ui-react/')
        && resource.source.includes(`/${fileName}?rev=`))) {
        errors.push(`Native workspace shell is missing required chunk ${fileName}.`);
      }
    }
    for (const match of shell.matchAll(/<(?:script\b[^>]*\bsrc|link\b[^>]*\bhref)="(\/office-assets\/native\/[^"?#]+)"/gu)) {
      try { await stat(join(publicRoot, match[1])); }
      catch { errors.push(`Missing native workspace shell document resource ${match[1]}.`); }
    }
    const published = await readdir(publicRoot);
    for (const file of ['workspace.js', 'workspace.cjs', 'workspace.css', 'metafile.json', 'asset-manifest.json']) {
      if (published.includes(file)) errors.push(`Internal frontend build file is publicly served: ${file}.`);
    }
  } catch (error) { errors.push(`Frontend build audit failed: ${error instanceof Error ? error.message : String(error)}`); }
  try { await stat(join(root, 'apps/gateway/public')); errors.push('Retired gateway frontend directory has returned.'); }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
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
