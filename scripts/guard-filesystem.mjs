import { readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * @param {string} root
 * @param {{ sourceRoots: Iterable<string>, sourceExtensions: Set<string>, ignoredDirectories: Set<string> }} options
 * @returns {Promise<string[]>}
 */
export async function collectRepositorySourceFiles(root, {
  sourceRoots,
  sourceExtensions,
  ignoredDirectories,
}) {
  /** @type {string[]} */
  const files = [];
  /** @param {string} path */
  async function visit(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory() && ignoredDirectories.has(entry.name)) continue;
      const target = join(path, entry.name);
      if (entry.isDirectory()) await visit(target);
      else if (sourceExtensions.has(extname(entry.name))) files.push(target);
    }
  }
  for (const name of sourceRoots) {
    try {
      await visit(join(root, name));
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  return files;
}

/** @param {string} moduleUrl @param {string | undefined} [executablePath] */
export function isDirectExecution(moduleUrl, executablePath = process.argv[1]) {
  return moduleUrl === pathToFileURL(executablePath ?? '').href;
}

/** @template T @param {Iterable<T>} values @returns {Map<T, number>} */
export function countOccurrences(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}
