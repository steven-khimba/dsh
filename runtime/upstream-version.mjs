import { readFileSync } from 'node:fs';

/** Single source for the pinned Harness version (upstream.lock.json). */
export const harnessVersion = JSON.parse(readFileSync(new URL('../upstream.lock.json', import.meta.url), 'utf8')).npmVersion;
