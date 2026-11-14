import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  auditJavaScriptCoverage,
  auditRepositoryJavaScriptCoverage,
  assertJavaScriptTypecheckConfig,
  discoverJavaScriptSources,
} from '../scripts/javascript-typecheck-coverage.mjs';

const repositoryRoot = resolve(import.meta.dirname, '..');
const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('JavaScript typecheck coverage', () => {
  it('covers every current repository JavaScript source file', async () => {
    await expect(auditRepositoryJavaScriptCoverage(repositoryRoot)).resolves.toEqual([]);
  });

  it('rejects an uncovered JavaScript source mutation', () => {
    const uncovered = resolve(repositoryRoot, 'apps/example/new-runtime-entry.mjs');
    expect(auditJavaScriptCoverage(repositoryRoot, [uncovered], new Set())).toEqual([
      'JavaScript source apps/example/new-runtime-entry.mjs is not included in any typecheck project.',
    ]);
  });

  it('does not credit a project that lists JavaScript without checking it', () => {
    expect(() => { assertJavaScriptTypecheckConfig('unchecked/tsconfig.json', {
      compilerOptions: { allowJs: true, checkJs: false },
    }); }).toThrow('JavaScript typecheck project unchecked/tsconfig.json must enable allowJs and checkJs.');
    expect(() => { assertJavaScriptTypecheckConfig('checked/tsconfig.json', {
      compilerOptions: { allowJs: true, checkJs: true },
    }); }).not.toThrow();
  });

  it('discovers untracked source while ignoring generated and dependency files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-js-coverage-'));
    temporaryRoots.push(root);
    await Promise.all([
      mkdir(join(root, 'feature'), { recursive: true }),
      mkdir(join(root, 'dist'), { recursive: true }),
      mkdir(join(root, 'node_modules', 'dependency'), { recursive: true }),
      mkdir(join(root, 'test-results-browser'), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(root, 'feature', 'untracked.cjs'), 'module.exports = {};\n'),
      writeFile(join(root, 'dist', 'generated.js'), 'generated();\n'),
      writeFile(join(root, 'node_modules', 'dependency', 'index.js'), 'dependency();\n'),
      writeFile(join(root, 'test-results-browser', 'trace.js'), 'generated();\n'),
    ]);
    await expect(discoverJavaScriptSources(root)).resolves.toEqual([join(root, 'feature', 'untracked.cjs')]);
  });
});
