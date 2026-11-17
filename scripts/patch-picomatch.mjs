import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// CVE-2026-112366 has no upstream release. Keep the original package versions
// in the lockfile and literalise only the parser's repeating extglob groups.
// Both digests make this temporary patch fail closed after dependency changes.
const copies = [
  {
    path: 'picomatch/lib/parse.js',
    original: '4e1e05447668aa1e94366c5516a2bcd8f5fff800cc92b1d0cd7d77703b8618c4',
    patched: '555877af0b4123c50a01e4dc5a43a01564bef74cf7e41b279d065cf195d3cf6d',
    from: 'const body = input.slice(token.startIndex + 2, state.index);',
    to: 'const open = tokens[token.tokensIndex];',
    replacement: "if (token.type === 'plus' || token.type === 'star') {\n      ",
    escape: 'utils.escapeRegex(literal)',
  },
  {
    path: '@deepseek-ai/dsh-client-ui-sidebar-right/lib/client.js',
    original: '8d46bbd47ad345dd485c984b7d299d6d401797089548137ecf958e3dd1b007bc',
    patched: '710e4f976f79b00d1c78553383c1611b238bdbf89267943595b0a2de8c54e11c',
    from: 'const analysis=analyzeRepeatedExtglob(input.slice(token.startIndex+2,state.index),opts);',
    to: 'const open=tokens[token.tokensIndex];',
    replacement: 'if(token.type===`plus`||token.type===`star`){',
    escape: 'utils.escapeRegex(literal)',
    minified: true,
  },
  {
    path: 'playwright/lib/matchers/expect.js',
    original: '295d682462a9abe96db1905ec5f5f84c0997eaee1beb143f0b650af2b08d9400',
    patched: '0e9f328437d1d521cee33388f203d69295e613900eb7edfc55384c737c37e460',
    from: 'const body = input.slice(token.startIndex + 2, state.index);',
    to: 'const open = tokens[token.tokensIndex];',
    replacement: 'if (token.type === "plus" || token.type === "star") {\n          ',
    escape: 'utils2.escapeRegex(literal)',
    devPackage: 'playwright',
  },
];
const repository = fileURLToPath(new URL('../', import.meta.url));

/** @param {string} source */
const sha256 = source => createHash('sha256').update(source).digest('hex');

/** @param {string} root */
async function checkLockedResolutions(root) {
  const { packages } = JSON.parse(await readFile(resolve(root, 'package-lock.json'), 'utf8'));
  if (!packages || typeof packages !== 'object' || Array.isArray(packages)) {
    throw new Error('The npm lockfile does not contain an installed package inventory.');
  }
  const resolutions = Object.entries(packages).filter(([path, entry]) =>
    /(?:^|\/)node_modules\/picomatch$/u.test(path) || entry?.name === 'picomatch');
  if (resolutions.length !== 1 || resolutions[0][0] !== 'node_modules/picomatch' || resolutions[0][1]?.version !== '4.0.7') {
    throw new Error('Unexpected standalone picomatch resolutions in package-lock.json. Review the local security patch before installing.');
  }
}

/** @param {string} path */
async function missing(path) {
  try {
    await access(path);
    return false;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return true;
    throw error;
  }
}

/** @param {{ root?: string, verify?: boolean, omitDevelopment?: boolean }} [options] */
export async function checkPicomatch({ root = repository, verify = true, omitDevelopment = false } = {}) {
  await checkLockedResolutions(root);
  const nodeModules = resolve(root, 'node_modules');
  const plans = await Promise.all(copies.map(async copy => {
    if (omitDevelopment && copy.devPackage && await missing(join(nodeModules, copy.devPackage))) return;
    const path = join(nodeModules, copy.path);
    const source = await readFile(path, 'utf8');
    const digest = sha256(source);
    if (digest === copy.patched) return;
    if (digest !== copy.original) throw new Error(`Unrecognised picomatch parser in ${copy.path}. Review the local security patch for this dependency version.`);
    if (verify) throw new Error(`The picomatch security patch is missing from ${copy.path}. Run npm ci with install scripts enabled.`);

    const closure = source.indexOf('const extglobClose');
    const start = source.indexOf(copy.from, closure);
    const end = source.indexOf(copy.to, start);
    const separator = copy.minified ? '||' : ' || ';
    const patched = (source.slice(0, start) + copy.replacement + source.slice(end))
      .replace(`safeOutput${separator}${copy.escape}`, copy.escape);
    if (sha256(patched) !== copy.patched) throw new Error(`Unexpected output when patching ${copy.path}.`);
    return { path, patched };
  }));

  for (const plan of plans) {
    if (!plan) continue;
    const directory = await mkdtemp(join(dirname(plan.path), '.picomatch-patch-'));
    try {
      const temporary = join(directory, 'patched.js');
      await writeFile(temporary, plan.patched);
      await rename(temporary, plan.path);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (process.argv.length > 3 || ![undefined, '--verify'].includes(process.argv[2])) {
    throw new Error('Usage: node scripts/patch-picomatch.mjs [--verify]');
  }
  await checkPicomatch({ verify: process.argv[2] === '--verify', omitDevelopment: process.env.NODE_ENV === 'production' });
}
