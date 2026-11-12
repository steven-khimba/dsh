import type { Context } from '@deepseek-ai/cordis';
import '@deepseek-ai/dsh-tool-present/types';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { gateway } from './client.js';
import { RemotePersistence } from './persistence.js';
import { contentTypeForFilename } from './file-content-type.js';

interface SavedArtifact {
  id: string;
  filename: string;
  bytes: number;
  digest: string;
  version: number;
  contentType: string;
}

interface ExactPresentedArtifact {
  artifactId: string;
  filename: string;
  contentType: string;
  bytes: number;
  digest: string;
  artifactVersion: number;
}

const exactPresentationLimit = 20 * 1024 * 1024;

const workspaceRoot = () => resolve(process.env.OFFICE_WORKSPACE_ROOT ?? '/workspace');
export function exactPresentationByteLimit(configured = process.env.OFFICE_MAX_FILE_BYTES) {
  const parsed = Number(configured ?? 52428800);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 52428800) throw new Error('Invalid Office file limit');
  return Math.min(parsed, exactPresentationLimit);
}
const maximumBytes = () => exactPresentationByteLimit();

async function captureFile(input: { path: string; description?: string }, signal: AbortSignal) {
  signal.throwIfAborted();
  const root = workspaceRoot();
  const rootReal = await realpath(root);
  if (rootReal !== root) throw new Error('Workspace root must not be a link');
  const target = resolve(root, input.path);
  if (!target.startsWith(`${root}${sep}`)) throw new Error(`Cannot present ${input.path}: file is outside the workspace`);
  const targetReal = await realpath(target);
  if (targetReal !== target || !targetReal.startsWith(`${rootReal}${sep}`)) {
    throw new Error(`Cannot present ${input.path}: linked files are not allowed`);
  }
  const handle = await open(targetReal, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size < 1n || before.size > BigInt(maximumBytes())) {
      throw new Error(`Cannot present ${input.path}: invalid file or size limit exceeded`);
    }
    // Linux production resolves the opened descriptor rather than trusting a
    // pathname that another process could exchange after validation.
    try {
      const opened = await realpath(`/proc/self/fd/${handle.fd}`);
      if (!opened.startsWith(`${rootReal}${sep}`)) throw new Error(`Cannot present ${input.path}: file is outside the workspace`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const bytes = await handle.readFile();
    const after = await handle.stat({ bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs || BigInt(bytes.byteLength) !== before.size) {
      throw new Error(`Cannot present ${input.path}: file changed while being captured`);
    }
    const filename = relative(root, targetReal).split(sep).join('/');
    const description = input.description?.trim();
    if (description !== undefined && (description.length < 1 || description.length > 500)) {
      throw new Error('Presented file descriptions must contain 1 to 500 characters');
    }
    return {
      bytes,
      file: { path: `/workspace/${filename}`, ...(description ? { description } : {}), exact: true as const },
      filename,
      contentType: contentTypeForFilename(filename),
      digest: createHash('sha256').update(bytes).digest('hex'),
    };
  } finally {
    await handle.close();
  }
}

async function uploadCaptured(
  capture: Awaited<ReturnType<typeof captureFile>>,
  signal: AbortSignal,
): Promise<ExactPresentedArtifact> {
  const response = await fetch(new URL('/files', gateway()), {
    method: 'POST',
    headers: {
      'content-type': capture.contentType,
      'x-filename': encodeURIComponent(capture.filename),
      'x-file-kind': 'generated',
    },
    body: capture.bytes,
    signal: AbortSignal.any([AbortSignal.timeout(60000), signal]),
  });
  if (!response.ok) throw new Error(`Cannot present ${capture.filename}: exact bytes could not be saved`);
  const saved = await response.json() as SavedArtifact;
  if (saved.filename !== capture.filename || saved.contentType !== capture.contentType
    || saved.bytes !== capture.bytes.byteLength || saved.digest !== capture.digest
    || !/^[0-9a-f-]{36}$/u.test(saved.id) || !Number.isSafeInteger(saved.version) || saved.version < 1) {
    throw new Error(`Cannot present ${capture.filename}: saved bytes were not confirmed`);
  }
  return {
    artifactId: saved.id,
    filename: capture.filename,
    contentType: capture.contentType,
    bytes: capture.bytes.byteLength,
    digest: capture.digest,
    artifactVersion: saved.version,
  };
}

export function installExactPresent(ctx: Context, flushPersistence: (signal?: AbortSignal) => Promise<void>) {
  ctx.tools.register(defineTool({
    name: 'present',
    description: 'Attach existing final workspace files to this chat. The exact captured bytes are saved before the attachment appears.',
    parameters: { files: {
      type: 'array', required: true, description: 'Usually the 1-2 most important final files; at most 8.',
      items: { type: 'object', additionalProperties: false, properties: {
        path: { type: 'string', required: true, description: 'Path of an existing regular workspace file.' },
        description: { type: 'string', description: 'Brief description for the user.' },
      } },
    } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        turn: { type: 'integer', required: true },
        files: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
          path: { type: 'string', required: true }, description: { type: 'string' },
        } } },
      } },
      render: (_args, value) => [{ type: 'text', text: value.files.map(file => `Presented ${file.path}`).join('\n') }],
    },
    async execute(raw, exec) {
      if (!exec.agent) throw new Error('present requires an active conversation');
      const args = raw as { files: Array<{ path: string; description?: string }> };
      if (!Array.isArray(args.files) || args.files.length < 1 || args.files.length > 8) {
        throw new Error('present accepts 1 to 8 files');
      }
      const boundary = ctx.agents.turnBoundaryOf(exec.agent.session);
      if (boundary.openTurnStartSeq === null) throw new Error('present requires an open turn');
      await flushPersistence(exec.signal);
      const captures = [];
      let total = 0;
      for (const file of args.files) {
        const capture = await captureFile(file, exec.signal);
        total += capture.bytes.byteLength;
        if (total > maximumBytes()) throw new Error('Presented files exceed the 20 MB exact-preview limit');
        captures.push(capture);
      }
      const filenames = new Set(captures.map(capture => capture.filename));
      if (filenames.size !== captures.length) {
        throw new Error('present cannot attach the same workspace file more than once');
      }
      const artifacts = [];
      for (const capture of captures) artifacts.push(await uploadCaptured(capture, exec.signal));
      const persistence = ctx.sessionPersistence;
      if (!(persistence instanceof RemotePersistence)) throw new Error('Hosted persistence service is unavailable');
      const reservation = persistence.prepareAtomicPresentation(exec.agent.session.id);
      const eventFiles = captures.map(capture => capture.file);
      const files = eventFiles.map(({ path, description }) => ({ path, ...(description ? { description } : {}) }));
      let event;
      try {
        event = exec.agent.session.append('deliverables/presented', {
          turn: boundary.lastTurn,
          callId: exec.callId,
          files: eventFiles,
        });
      } catch (error) {
        reservation.abandon();
        throw error;
      }
      await reservation.commit(event, artifacts, exec.signal);
      return { turn: boundary.lastTurn, files };
    },
  }));
}
