import { readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function collectRepositorySourceFiles(root, {
  sourceRoots,
  sourceExtensions,
  ignoredDirectories,
}) {
  const files = [];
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
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return files;
}

export function isDirectExecution(moduleUrl, executablePath = process.argv[1]) {
  return moduleUrl === pathToFileURL(executablePath ?? '').href;
}

export function countOccurrences(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}
