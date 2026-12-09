import { createServer } from 'node:net';

/**
 * Shared helpers for the scripts/verify-*.mjs qualification harnesses.
 * Keep this module free of side effects so every verifier can import it.
 */

/** Bind port 0, read the assigned port, close, and return it for a child. */
export async function freePort() {
  const server = createServer();
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolvePromise(undefined));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to allocate a local port');
  const { port } = address;
  await new Promise((resolvePromise, reject) => {
    server.close(error => { if (error) reject(error); else resolvePromise(undefined); });
  });
  return port;
}

/** @param {number} milliseconds */
export function sleep(milliseconds) {
  return new Promise(resolvePromise => { setTimeout(resolvePromise, milliseconds); });
}
