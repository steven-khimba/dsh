import { constants } from 'node:fs';
import { mkdir, open, readdir, lstat, rename, realpath, rm } from 'node:fs/promises';
import { resolve, dirname, relative, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { rpc, gateway } from './client.js';
import { contentTypeForFilename } from './file-content-type.js';

const maxBytes = () => {
  const value = process.env.OFFICE_MAX_FILE_BYTES;
  if (!value) return 52428800;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 52428800) throw new Error('Invalid OFFICE_MAX_FILE_BYTES deployment limit');
  return parsed;
};
const workspaceRoot = () => process.env.OFFICE_WORKSPACE_ROOT ?? '/workspace';
const attachmentRoot = () => resolve(process.env.DSH_HOME ?? '/data/dsh', 'attachments');
const visualizationRoot = () => resolve(process.env.DSH_HOME ?? '/data/dsh', 'visualize');
interface Artifact { id: string; filename: string; bytes: number; digest: string; kind: string; version: number; }
interface SavedArtifact extends Artifact { contentType: string; }
const known = new Map<string, Omit<Artifact, 'bytes'>>();
const fileKey = (row: Pick<Artifact,'filename'|'kind'>) => `${row.kind === 'attachment' ? 'attachment' : row.kind === 'visualization' ? 'visualization' : 'workspace'}/${row.filename}`;
/** The one saved-artifact id validator, shared by persist and present paths. */
export function isSavedArtifactId(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}
interface StatFingerprint { readonly size: bigint; readonly mtimeNs: bigint; readonly ino: bigint; readonly digest: string }
const statFingerprints = new Map<string, StatFingerprint>();
async function statFingerprint(path: string): Promise<Omit<StatFingerprint, 'digest'> | undefined> {
  try {
    const stat = await lstat(path, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    return { size: stat.size, mtimeNs: stat.mtimeNs, ino: stat.ino };
  } catch { return undefined; }
}
let fileOperations: Promise<void> = Promise.resolve();
function queueFileOperation(operation: () => Promise<void>): Promise<void> {
  const work = fileOperations.then(operation);
  fileOperations = work.catch(() => {});
  return work;
}
/** Reject empty/backslash/dot/control path segments in a workspace-relative path. */
export function assertSafeWorkspaceRelativePath(name: string, makeError: () => Error): void {
  if (!name || name.includes('\\')
    || name.split('/').some(part => part === '' || part === '.' || part === '..'
      || [...part].some(character => character.charCodeAt(0) <= 31))) {
    throw makeError();
  }
}

/**
 * Lexically resolve a readable workspace-relative path and its real root.
 * Symlink/identity policy stays with callers, which compare the canonical
 * target before passing it to captureStableFile.
 */
export async function resolveWorkspaceFile(
  requested: string,
  options: { root?: string; outsideMessage?: string } = {},
): Promise<{ root: string; target: string; rootReal: string }> {
  // Deployment normally supplies an absolute root, but callers historically
  // accepted a relative OFFICE_WORKSPACE_ROOT and normalised it here. Keep the
  // returned root and every containment comparison in the same absolute form.
  const root = resolve(options.root ?? workspaceRoot());
  const target = resolve(root, requested);
  if (!target.startsWith(`${root}${sep}`)) throw new Error(options.outsideMessage ?? 'File is outside workspace');
  const rootReal = await realpath(root);
  return { root, target, rootReal };
}

export function fileTarget(row: Pick<Artifact, 'filename' | 'kind'>): string {
  const attachment = row.kind === 'attachment';
  const visualization = row.kind === 'visualization';
  if (attachment && !row.filename.startsWith('__attachments__/')) throw new Error('Invalid attachment path');
  if (visualization && !row.filename.startsWith('__visualizations__/')) throw new Error('Invalid visualization path');
  if (!attachment && !visualization && (row.filename.startsWith('__attachments__/') || row.filename.startsWith('__visualizations__/'))) {
    throw new Error('Reserved saved file path');
  }
  const name = attachment ? row.filename.slice('__attachments__/'.length)
    : visualization ? row.filename.slice('__visualizations__/'.length) : row.filename;
  assertSafeWorkspaceRelativePath(name, () => new Error('Unsafe saved file path'));
  const root = attachment ? attachmentRoot() : visualization ? visualizationRoot() : workspaceRoot();
  const target = resolve(root, name);
  if (!target.startsWith(resolve(root) + sep)) throw new Error('File is outside workspace');
  return target;
}
async function safeParents(path: string, root: string) {
  await mkdir(root, { recursive: true });
  let current = resolve(root);
  if (await realpath(current) !== current) throw new Error('Workspace root is a link');
  for (const part of relative(root, dirname(path)).split(sep).filter(Boolean)) {
    current = resolve(current, part);
    try { await mkdir(current); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (!(await lstat(current)).isDirectory() || (await lstat(current)).isSymbolicLink()) throw new Error('Workspace contains a link');
  }
}
export function hydrateFiles(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return queueFileOperation(() => restoreFiles(signal));
}
async function restoreFiles(signal?: AbortSignal): Promise<void> {
  const manifest = await rpc<Artifact[]>('/files', undefined, signal);
  // Keep only the newest version per (kind, filename); never whichever
  // duplicate row the server happens to list first. Rows without a version
  // (older fixtures) compare as version 0 and keep first-seen order.
  const newestByKey = new Map<string, Artifact>();
  for (const row of manifest) {
    const key = fileKey(row);
    const held = newestByKey.get(key);
    if (!held || (row.version ?? 0) > (held.version ?? 0)) newestByKey.set(key, row);
  }
  for (const row of newestByKey.values()) {
    signal?.throwIfAborted();
    const key = fileKey(row);
    const previous = known.get(key);
    if (previous?.id === row.id && previous.version === row.version) continue;
    if (row.bytes > maxBytes()) throw new Error('Saved file exceeds limit');
    const path = fileTarget(row); const root = row.kind === 'attachment' ? attachmentRoot() : row.kind === 'visualization' ? visualizationRoot() : workspaceRoot();
    await safeParents(path, root);
    // Do not overwrite a local edit with a remotely downloaded version during a task.
    try {
      const stat = await lstat(path); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe local file');
      if (stat.size > maxBytes()) throw new Error('Saved file exceeds limit');
      const rootReal = await realpath(root);
      const localBytes = await captureStableFile(path, rootReal, maxBytes(), 'Saved file', signal);
      const digest = createHash('sha256').update(localBytes).digest('hex');
      if (digest === row.digest) {
        known.set(key, row);
        const fingerprint = await statFingerprint(path);
        if (fingerprint) statFingerprints.set(key, { ...fingerprint, digest });
        continue;
      }
      // With no known entry (e.g. after a container restart) a differing local
      // file may be an unsynced edit; overwriting it would lose the edit
      // silently. Fail closed instead of downloading over it.
      if (previous === undefined) throw new Error(`Save or rename your local changes to ${row.filename} before downloading another version`);
      if (digest !== previous.digest) throw new Error(`Save or rename your local changes to ${row.filename} before downloading another version`);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const response = await fetch(new URL(`/files/${row.id}`, gateway()), {
      signal: AbortSignal.any([AbortSignal.timeout(60000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok || !response.body) throw new Error('Could not restore saved file');
    const temp = resolve(dirname(path), `.${randomUUID()}.tmp`);
    const output = await open(temp, 'wx', 0o600);
    let bytes = 0;
    const digest = createHash('sha256');
    try {
      try {
        for await (const chunk of response.body) {
          bytes += chunk.byteLength;
          if (bytes > maxBytes()) throw new Error('File too large');
          digest.update(chunk);
          await output.write(chunk);
        }
        await output.sync();
      } finally {
        await output.close();
      }
      if (bytes !== row.bytes || digest.digest('hex') !== row.digest) throw new Error('Saved file integrity check failed');
      await rename(temp, path);
      known.set(key, row);
      const fingerprint = await statFingerprint(path);
      if (fingerprint) statFingerprints.set(key, { ...fingerprint, digest: row.digest });
    } finally {
      await rm(temp, { force: true });
    }
  }
}
export async function captureStableFile(
  path: string,
  rootReal: string,
  maximumBytes: number,
  errorPrefix: string,
  signal?: AbortSignal,
): Promise<Buffer<ArrayBuffer>> {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > maxBytes()) {
    throw new Error(`${errorPrefix}: invalid file limit`);
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size < 0n || before.size > BigInt(maximumBytes)) {
      throw new Error(`${errorPrefix}: invalid file or size limit exceeded`);
    }
    // Linux production resolves the open descriptor. This closes the remaining
    // parent-directory swap race after the path and root checks above.
    try {
      const opened = await realpath(`/proc/self/fd/${handle.fd}`);
      if (opened !== path || !opened.startsWith(`${rootReal}${sep}`)) {
        throw new Error(`${errorPrefix}: path changed while being opened`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    // Read no more than the size we validated plus one sentinel byte. A
    // concurrently growing file must not turn a bounded checkpoint into an
    // unbounded read before the stability check can reject it.
    const expectedBytes = Number(before.size);
    const captured = Buffer.alloc(expectedBytes + 1);
    let capturedBytes = 0;
    while (capturedBytes < captured.byteLength) {
      signal?.throwIfAborted();
      const result = await handle.read(captured, capturedBytes, captured.byteLength - capturedBytes, capturedBytes);
      if (result.bytesRead === 0) break;
      capturedBytes += result.bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs || capturedBytes !== expectedBytes) {
      throw new Error(`${errorPrefix}: file changed while being captured`);
    }
    return captured.subarray(0, capturedBytes);
  } finally {
    await handle.close();
  }
}
export async function persistFile(path: string, filename: string, kind: 'generated' | 'attachment' | 'visualization') {
  return persistFileWithSignal(path, filename, kind);
}
async function persistFileWithSignal(path: string, filename: string, kind: 'generated' | 'attachment' | 'visualization', signal?: AbortSignal) {
  signal?.throwIfAborted();
  const target = fileTarget({ filename, kind });
  const root = kind === 'attachment' ? attachmentRoot() : kind === 'visualization' ? visualizationRoot() : workspaceRoot();
  const rootReal = await realpath(root);
  const pathReal = await realpath(path);
  if (rootReal !== resolve(root) || pathReal !== target || !pathReal.startsWith(`${rootReal}${sep}`)) {
    throw new Error('File cannot be saved: path is outside its storage root');
  }
  const bytes = await captureStableFile(pathReal, rootReal, maxBytes(), 'File cannot be saved', signal);
  const contentType = contentTypeForFilename(filename);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const response = await fetch(new URL('/files', gateway()), {
    method: 'POST', headers: { 'content-type': contentType, 'x-filename': encodeURIComponent(filename), 'x-file-kind': kind },
    body: new Blob([new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)]).stream(), duplex: 'half',
    signal: AbortSignal.any([AbortSignal.timeout(60000), ...(signal ? [signal] : [])]),
  } as RequestInit & { duplex: 'half' });
  if (!response.ok) throw new Error(`File save failed (${response.status}); your file has not been confirmed durable`);
  const saved = await response.json() as SavedArtifact;
  if (!isSavedArtifactId(saved.id)
    || saved.filename !== filename || saved.bytes !== bytes.byteLength || saved.digest !== digest
    || saved.contentType !== contentType || !Number.isSafeInteger(saved.version) || saved.version < 1) {
    throw new Error('File save failed; the durable copy did not match the captured file');
  }
  known.set(fileKey({ kind, filename }), { id: saved.id, filename, digest: saved.digest, kind, version: saved.version });
}
let syncLoop: Promise<void> | undefined;
let requestedSyncGeneration = 0;
interface SyncWaiter {
  readonly generation: number;
  readonly signal?: AbortSignal;
  settled: boolean;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}
let syncWaiters: SyncWaiter[] = [];
async function scanFiles(signal?: AbortSignal): Promise<void> {
  const seen = new Set<string>();
  async function visit(root: string, dir: string, kind: 'generated' | 'visualization', rootReal?: string) {
    let safeRoot = rootReal;
    if (!safeRoot) {
      try { safeRoot = await realpath(root); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
      if (safeRoot !== resolve(root)) throw new Error('Workspace root is a link');
    }
    let items;
    try { items = await readdir(dir, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    for (const item of items) {
      signal?.throwIfAborted();
      if (item.isSymbolicLink() || item.name === '.git') continue;
      const path = resolve(dir, item.name);
      if (item.isDirectory()) { await visit(root, path, kind, safeRoot); continue; }
      if (!item.isFile()) continue;
      const relativeName = relative(root, path).split(sep).join('/');
      const filename = kind === 'visualization' ? `__visualizations__/${relativeName}` : relativeName;
      const key = fileKey({ kind, filename });
      seen.add(key);
      if (seen.size > 5000) throw new Error('Workspace has too many files');
      // Stat-based precheck: an unchanged (size, mtimeNs, ino) fingerprint for
      // the durably known digest skips the full re-read/hash of this scan.
      // Any other case falls through to the capture-stable-full-read path.
      const before = await statFingerprint(path);
      const cached = statFingerprints.get(key);
      if (before && cached && cached.size === before.size && cached.mtimeNs === before.mtimeNs
        && cached.ino === before.ino && known.get(key)?.digest === cached.digest) continue;
      const bytes = await captureStableFile(path, safeRoot, maxBytes(), `Cannot checkpoint ${filename}`, signal);
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (known.get(key)?.digest !== digest) await persistFileWithSignal(path, filename, kind, signal);
      const after = await statFingerprint(path);
      if (before && after && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ino === after.ino) {
        statFingerprints.set(key, { ...before, digest });
      } else {
        statFingerprints.delete(key);
      }
    }
  }
  await visit(workspaceRoot(), workspaceRoot(), 'generated');
  await visit(visualizationRoot(), visualizationRoot(), 'visualization');
  // Publish new names before removing old names, so a failed rename save
  // cannot remove the only durable copy. Attachments have a separate lifecycle.
  for (const [key, artifact] of known) {
    if (artifact.kind === 'attachment' || seen.has(key)) continue;
    try {
      if ((await lstat(fileTarget(artifact))).isFile()) continue;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
    const response = await fetch(new URL(`/files/${encodeURIComponent(artifact.id)}`, gateway()), {
      method: 'DELETE', headers: { 'x-file-version': String(artifact.version) },
      signal: AbortSignal.any([AbortSignal.timeout(60000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) throw new Error(`File deletion could not be saved (${response.status})`);
    // A newer remote version wins over this runtime's stale deletion.
    await response.json();
    known.delete(key);
    statFingerprints.delete(key);
  }
}
function settleSyncWaiter(waiter: SyncWaiter, error?: unknown): void {
  if (waiter.settled) return;
  waiter.settled = true;
  if (error === undefined && waiter.signal?.aborted) waiter.reject(waiter.signal.reason);
  else if (error === undefined) waiter.resolve();
  else waiter.reject(error);
}

/**
 * Coalesced checkpoint: concurrent callers share scan passes, but each caller
 * keeps its own completion promise and each pass runs under its own caller's
 * signal. A pass failure settles only the waiter whose signal drove that
 * pass; remaining waiters retry under their own signals instead of inheriting
 * the first caller's abort or failure.
 */
export function syncFiles(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  requestedSyncGeneration += 1;
  const generation = requestedSyncGeneration;
  return new Promise<void>((resolve, reject) => {
    syncWaiters.push({ generation, signal, settled: false, resolve, reject });
    if (!syncLoop) {
      syncLoop = queueFileOperation(async () => {
        try {
          while (syncWaiters.some(waiter => !waiter.settled)) {
            const pending = syncWaiters.filter(waiter => !waiter.settled);
            // Settle waiters aborted before their pass starts under their own signal.
            for (const waiter of pending) {
              if (waiter.signal?.aborted) settleSyncWaiter(waiter, waiter.signal.reason);
            }
            const live = syncWaiters.filter(waiter => !waiter.settled);
            if (!live.length) break;
            // The newest pending generation drives the next pass; scans read
            // current filesystem state, so one pass satisfies every waiter up
            // to that generation (waiters arriving mid-pass stay pending).
            const passWaiter = live.reduce((latest, waiter) => waiter.generation > latest.generation ? waiter : latest);
            try {
              await scanFiles(passWaiter.signal);
            } catch (error) {
              settleSyncWaiter(passWaiter, error);
              continue;
            }
            for (const waiter of live) {
              if (waiter.generation <= passWaiter.generation) settleSyncWaiter(waiter);
            }
          }
        } finally {
          syncLoop = undefined;
          syncWaiters = syncWaiters.filter(waiter => !waiter.settled);
        }
      });
    }
  });
}
