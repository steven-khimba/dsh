import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { isDirectExecution } from './guard-filesystem.mjs';

export const runtimeBaseFiles = [
  'runtime/Dockerfile.base',
  '.npmrc',
  'package.json',
  'package-lock.json',
  'runtime/package.json',
  'packages/hosted-office/package.json',
  'packages/estate-agents/package.json',
  'packages/crm-tools/package.json',
  'vendor/dsh-visualize-0.1.10-dsh-alpha.4.tgz',
  'runtime/requirements.lock.txt',
  'scripts/patch-picomatch.mjs',
  'scripts/guard-filesystem.mjs',
];

/** @param {string} [root] */
export async function runtimeBaseFingerprint(root = process.cwd()) {
  const hash = createHash('sha256');
  for (const path of runtimeBaseFiles) {
    const bytes = await readFile(resolve(root, path));
    hash.update(`${path}\0${String(bytes.length)}\0`).update(bytes);
  }
  return hash.digest('hex');
}

/** @param {string} fingerprint */
export function runtimeBaseTag(fingerprint) {
  if (!/^[a-f0-9]{64}$/u.test(fingerprint)) throw new Error('Runtime base fingerprint must be an exact SHA-256 digest.');
  return `dsh-office-runtime-base:${fingerprint}`;
}

/** @param {string} source @param {string} repository @param {string} tag */
export function registryHasImage(source, repository, tag) {
  let entries;
  try { entries = JSON.parse(source); } catch { throw new Error('Cloudflare returned an unreadable runtime base image list.'); }
  if (!Array.isArray(entries) || entries.some(entry => !entry || typeof entry.name !== 'string' || !Array.isArray(entry.tags) || entry.tags.some(value => typeof value !== 'string'))) {
    throw new Error('Cloudflare returned an invalid runtime base image list.');
  }
  return entries.some(entry => entry.name === repository && entry.tags.includes(tag));
}

/** @param {string} source */
export function registryCredentials(source) {
  let value;
  try { value = JSON.parse(source); } catch { throw new Error('Cloudflare returned unreadable registry credentials.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.username !== 'string' || !value.username || typeof value.password !== 'string' || !value.password) {
    throw new Error('Cloudflare returned invalid registry credentials.');
  }
  return { username: value.username, password: value.password };
}

/** @param {string} imageTag @param {{ networkHost?: boolean }} [options] */
export function ensureLocalRuntimeBase(imageTag = 'dsh-office-runtime-base:local', options = {}) {
  const args = ['build', '--platform', 'linux/amd64', '--provenance=false'];
  if (options.networkHost) args.push('--network', 'host');
  args.push('-f', 'runtime/Dockerfile.base', '-t', imageTag, '.');
  const result = spawnSync('docker', args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Runtime base image build failed (${String(result.signal ?? result.status)}).`);
}

if (isDirectExecution(import.meta.url)) ensureLocalRuntimeBase();

