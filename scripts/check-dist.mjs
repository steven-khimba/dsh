import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PACKAGES = [
  { name: 'estate-agents', outputs: ['dist/index.js', 'dist/contracts.js', 'dist/client.js'], imports: ['dist/index.js', 'dist/contracts.js'] },
  { name: 'crm-tools', outputs: ['dist/index.js', 'dist/manifest.js'], imports: ['dist/index.js', 'dist/manifest.js'] },
  { name: 'hosted-office', outputs: ['dist/index.js', 'dist/client/index.js'], imports: ['dist/index.js'] },
];
const CLIENT_BANNER = 'dsh-email — MIT licensed native client factory';

async function newestSourceMtime(directory) {
  let newest = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = join(directory, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, await newestSourceMtime(target));
    else if (entry.name.endsWith('.ts')) newest = Math.max(newest, (await stat(target)).mtimeMs);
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

async function main() {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const errors = await auditDist(root);
  if (errors.length) {
    process.stderr.write(`Dist check failed:\n${errors.map(error => `- ${error}`).join('\n')}\n`);
    process.exitCode = 1;
  } else process.stdout.write('Built package outputs are present, fresh and importable.\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
