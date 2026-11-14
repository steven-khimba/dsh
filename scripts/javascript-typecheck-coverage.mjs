import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { extname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectExecution } from './guard-filesystem.mjs';

const JAVASCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const IGNORED_DIRECTORIES = new Set([
  '.data', '.dsh', '.git', '.playwright-cli', '.ruff_cache', '.taste-skill', '.venv', '.wrangler',
  '__pycache__', 'coverage', 'dist', 'node_modules', 'output', 'test-results', 'tmp',
]);
const PROJECTS = [
  'runtime/tsconfig.json',
  'runtime/tsconfig.strict.json',
  'scripts/tsconfig.json',
  'shared/tsconfig.json',
  'tsconfig.misc-js.json',
];

/** @param {string} value */
const portable = value => value.split(sep).join('/');
/** @param {string} name */
const ignoredDirectory = name => IGNORED_DIRECTORIES.has(name)
  || name.startsWith('test-results-')
  || name.startsWith('.wrangler.');

/**
 * Find owned JavaScript source, including untracked files, while excluding
 * generated output, dependencies and local tool state.
 *
 * @param {string} root
 * @returns {Promise<string[]>}
 */
export async function discoverJavaScriptSources(root) {
  /** @type {string[]} */
  const files = [];
  /** @param {string} directory */
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && ignoredDirectory(entry.name)) continue;
      const target = resolve(directory, entry.name);
      if (entry.isDirectory()) await visit(target);
      else if (entry.isFile() && JAVASCRIPT_EXTENSIONS.has(extname(entry.name))) files.push(target);
    }
  }
  await visit(root);
  return files.sort();
}

/**
 * A JavaScript file appearing in a TypeScript program only counts as covered
 * when that program actually checks JavaScript semantics.
 *
 * @param {string} project
 * @param {unknown} value
 */
export function assertJavaScriptTypecheckConfig(project, value) {
  const config = value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  const options = config && 'compilerOptions' in config
    && config.compilerOptions && typeof config.compilerOptions === 'object' && !Array.isArray(config.compilerOptions)
    ? config.compilerOptions : undefined;
  if (!options || !('allowJs' in options) || options.allowJs !== true
    || !('checkJs' in options) || options.checkJs !== true) {
    throw new Error(`JavaScript typecheck project ${project} must enable allowJs and checkJs.`);
  }
}

/**
 * Read the file list from the same TypeScript executable used by the repository
 * check. `--listFilesOnly` reports the complete program, including imported
 * JavaScript beyond a project's explicit root files.
 *
 * @param {string} root
 * @param {readonly string[]} [projects]
 * @returns {Set<string>}
 */
export function compilerJavaScriptFiles(root, projects = PROJECTS) {
  const compiler = resolve(root, 'node_modules/@typescript/native/bin/tsc');
  const covered = new Set();
  for (const project of projects) {
    const configuration = spawnSync(process.execPath, [compiler, '-p', resolve(root, project), '--showConfig', '--pretty', 'false'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (configuration.error) throw configuration.error;
    if (configuration.status !== 0) {
      const detail = configuration.stderr.trim() || configuration.stdout.trim() || `exit status ${String(configuration.status)}`;
      throw new Error(`Could not inspect JavaScript typecheck project ${project}: ${detail}`);
    }
    assertJavaScriptTypecheckConfig(project, JSON.parse(configuration.stdout));
    const result = spawnSync(process.execPath, [compiler, '-p', resolve(root, project), '--listFilesOnly', '--pretty', 'false'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit status ${String(result.status)}`;
      throw new Error(`Could not inspect JavaScript typecheck project ${project}: ${detail}`);
    }
    for (const line of result.stdout.split(/\r?\n/u)) {
      const file = line.trim();
      if (JAVASCRIPT_EXTENSIONS.has(extname(file))) covered.add(resolve(file));
    }
  }
  return covered;
}

/**
 * @param {string} root
 * @param {Iterable<string>} sources
 * @param {ReadonlySet<string>} covered
 * @returns {string[]}
 */
export function auditJavaScriptCoverage(root, sources, covered) {
  return [...sources]
    .map(source => resolve(source))
    .filter(source => !covered.has(source))
    .sort()
    .map(source => `JavaScript source ${portable(relative(root, source))} is not included in any typecheck project.`);
}

/** @param {string} root @returns {Promise<string[]>} */
export async function auditRepositoryJavaScriptCoverage(root) {
  return auditJavaScriptCoverage(root, await discoverJavaScriptSources(root), compilerJavaScriptFiles(root));
}

async function main() {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const errors = await auditRepositoryJavaScriptCoverage(root);
  if (errors.length) {
    process.stderr.write(`JavaScript typecheck coverage failed:\n${errors.map(error => `- ${error}`).join('\n')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write('Every repository JavaScript source file is included in a typecheck project.\n');
  }
}

if (isDirectExecution(import.meta.url)) await main();
