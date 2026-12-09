import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectExecution } from './guard-filesystem.mjs';

/**
 * Unused-export ratchet. ESLint has no unused-exports rule in this repo, so
 * the export surface drifts (331 dead exports at first measurement). This
 * check tokenizes every source file once, then reports exports whose name
 * never appears in any *other* file (tests count as consumers). It fails
 * only when the count grows beyond the recorded baseline, so deliberate
 * public/package API exports are absorbed by the baseline instead of an
 * ever-growing allowlist. Lower the baseline as dead exports are removed.
 */
// Measured 2026-12-09 after the dead-export cleanup pass: includes
// type-only exports kept for local annotation, deliberate package public
// API (crm-tools/estate-agents contracts consumed externally), and
// dynamically loaded runtime patch helpers. Lower as exports are narrowed.
export const BASELINE_UNUSED_EXPORTS = 333;

const EXPORT_ROOTS = [
  'apps/gateway/src', 'apps/frontend/src',
  'packages/hosted-office/src', 'packages/estate-agents/src', 'packages/crm-tools/src',
  'shared', 'runtime', 'scripts',
];
const CONSUMER_ROOTS = [...EXPORT_ROOTS, 'tests'];
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs']);
const IDENTIFIER = /[A-Za-z_$][A-Za-z0-9_$]*/gu;

/** @param {string} root */
function listSourceFiles(root) {
  /** @type {string[]} */
  const files = [];
  /** @param {string} directory */
  const visit = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.slice(path.lastIndexOf('.')))) files.push(path);
    }
  };
  visit(root);
  return files;
}

/**
 * Exported names declared by one source text.
 * @param {string} text
 * @returns {string[]}
 */
export function exportedNames(text) {
  /** @type {string[]} */
  const names = [];
  for (const match of text.matchAll(/export\s+(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:const|let|var|function|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gu)) {
    names.push(match[1]);
  }
  for (const match of text.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/gu)) {
    for (const part of match[1].split(',')) {
      const name = part.trim().replace(/^type\s+/u, '').split(/\s+as\s+/u).pop()?.trim();
      if (name && name !== 'default') names.push(name);
    }
  }
  return [...new Set(names)];
}

/**
 * @param {Map<string, string>} files path -> text for every scannable file
 * @param {string[]} exportPaths files whose exports are audited
 * @returns {Map<string, string[]>} defining file -> unused export names
 */
export function collectUnusedExports(files, exportPaths) {
  /** @type {Map<string, Set<string>>} */
  const identifiersByFile = new Map();
  for (const [path, text] of files) {
    const identifiers = new Set();
    for (const match of text.matchAll(IDENTIFIER)) identifiers.add(match[0]);
    identifiersByFile.set(path, identifiers);
  }
  /** @type {Map<string, string[]>} */
  const unused = new Map();
  for (const path of exportPaths) {
    const text = files.get(path);
    if (text === undefined) continue;
    const dead = exportedNames(text).filter(name => {
      for (const [otherPath, identifiers] of identifiersByFile) {
        if (otherPath !== path && identifiers.has(name)) return false;
      }
      return true;
    });
    unused.set(path, dead);
  }
  return unused;
}

/**
 * @param {number} count
 * @param {number} baseline
 * @returns {boolean} true when the ratchet holds
 */
export function ratchetHolds(count, baseline) {
  return count <= baseline;
}

function main() {
  process.stdout.on('error', error => {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EPIPE') throw error;
  });
  const root = fileURLToPath(new URL('..', import.meta.url));
  /** @type {Map<string, string>} */
  const files = new Map();
  for (const consumerRoot of CONSUMER_ROOTS) {
    for (const path of listSourceFiles(join(root, consumerRoot))) {
      files.set(relative(root, path), readFileSync(path, 'utf8'));
    }
  }
  const exportPaths = EXPORT_ROOTS.flatMap(consumerRoot =>
    listSourceFiles(join(root, consumerRoot)).map(path => relative(root, path)));
  const unused = collectUnusedExports(files, exportPaths);
  const count = [...unused.values()].reduce((total, names) => total + names.length, 0);
  const byFile = [...unused.entries()].filter(([, names]) => names.length > 0)
    .map(([path, names]) => `${path} (${names.length}): ${names.slice(0, 12).join(', ')}${names.length > 12 ? ', …' : ''}`)
    .sort();
  process.stdout.write(`Unused exports: ${count} (baseline ${BASELINE_UNUSED_EXPORTS})\n`);
  for (const line of byFile) process.stdout.write(`  ${line}\n`);
  if (!ratchetHolds(count, BASELINE_UNUSED_EXPORTS)) {
    process.stderr.write(`Unused-export ratchet tripped: ${count} exceeds baseline ${BASELINE_UNUSED_EXPORTS}. Remove the dead exports or justify raising the baseline in scripts/check-unused-exports.mjs.\n`);
    process.exitCode = 1;
  }
}

if (isDirectExecution(import.meta.url)) main();
