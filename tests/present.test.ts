import { Context } from '@deepseek-ai/cordis';
import { validateJsonSchemaValue, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session';
import { appendFile, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exactPresentationByteLimit, installExactPresent } from '../packages/hosted-office/src/present.js';
import { RemoteHandle, RemotePersistence } from '../packages/hosted-office/src/persistence.js';
import { contentTypeForFilename } from '../packages/hosted-office/src/file-content-type.js';
import { persistFile } from '../packages/hosted-office/src/files.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('exact presentation capture', () => {
  it('uses the same stable MIME mapping for background sync and exact presentation', () => {
    expect(contentTypeForFilename('output/RESULT.TXT')).toBe('text/plain');
    expect(contentTypeForFilename('output/report.pdf')).toBe('application/pdf');
    expect(contentTypeForFilename('output/custom.bin')).toBe('application/octet-stream');
  });

  it('sends inferred MIME from the background file uploader', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'dsh-sync-mime-'));
    const root = await realpath(temp);
    const path = join(root, 'result.txt');
    await writeFile(path, 'background result');
    const previousRoot = process.env.OFFICE_WORKSPACE_ROOT;
    process.env.OFFICE_WORKSPACE_ROOT = root;
    const fetch = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => {
      const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
      return Response.json({ id: '22222222-2222-4222-8222-222222222222', filename: 'result.txt', bytes: bytes.length,
        digest: createHash('sha256').update(bytes).digest('hex'), contentType: 'text/plain', kind: 'generated', version: 1 });
    });
    vi.stubGlobal('fetch', fetch);
    try {
      await persistFile(path, 'result.txt', 'generated');
      expect(new Headers(fetch.mock.calls[0]![1]?.headers).get('content-type')).toBe('text/plain');
    } finally {
      if (previousRoot === undefined) delete process.env.OFFICE_WORKSPACE_ROOT;
      else process.env.OFFICE_WORKSPACE_ROOT = previousRoot;
      await rm(temp, { recursive: true });
    }
  });
  it('never admits more bytes than the immutable preview can serve', () => {
    expect(exactPresentationByteLimit(String(20 * 1024 * 1024))).toBe(20 * 1024 * 1024);
    expect(exactPresentationByteLimit(String(50 * 1024 * 1024))).toBe(20 * 1024 * 1024);
    expect(exactPresentationByteLimit('1')).toBe(1);
    expect(() => exactPresentationByteLimit(String(50 * 1024 * 1024 + 1))).toThrow('Invalid Office file limit');
  });

  it('commits exact binary bytes from a normalised path alias and returns canonical public output', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'dsh-exact-present-'));
    const root = await realpath(temp);
    const previousRoot = process.env.OFFICE_WORKSPACE_ROOT;
    process.env.OFFICE_WORKSPACE_ROOT = root;
    const original = new Uint8Array([0, 1, 2, 127, 128, 255]);
    await writeFile(join(root, 'result.bin'), original);
    const definitions: ToolDefinition[] = [];
    const context = new Context();
    const persistence = new RemotePersistence(context);
    const stored = { header: { id: SessionId('present-tool-chat'), version: 4 as const, createdAt: 1000, isSeeded: false }, inheritedEventCount: 0, eventCount: 0, revision: '0' };
    const handle = new RemoteHandle(stored, 'write', () => {});
    (persistence as any).writers.set(handle.id, handle);
    const appended: SessionEvent[] = [];
    installExactPresent({
      tools: { register: (definition: ToolDefinition) => { definitions.push(definition); } },
      agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 0, lastTurn: 1 }) },
      sessionPersistence: persistence,
    } as any, async () => {});
    vi.stubGlobal('fetch', vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/files') {
        const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
        expect(bytes).toEqual(original);
        const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
          .map(value => value.toString(16).padStart(2, '0')).join('');
        return Response.json({
          id: '11111111-1111-4111-8111-111111111111', filename: 'result.bin', contentType: 'application/octet-stream',
          bytes: bytes.length, digest, version: 7,
        });
      }
      if (url.pathname === '/result-refs/present') return Response.json({ ok: true });
      throw new Error(`Unexpected request ${url.pathname}`);
    }));
    const session = {
      id: handle.id,
      append: (type: string, data: unknown) => {
        const event = { type, seq: SessionSeq(0), time: 2000, data } as unknown as SessionEvent;
        appended.push(event); handle.enqueue(event); return event;
      },
    };
    try {
      const definition = definitions[0]!;
      const value = await definition.execute({ files: [{ path: 'unused/../result.bin', description: 'Final result' }] }, {
        agent: { session }, callId: 'present-call', signal: new AbortController().signal,
      } as any);
      expect(validateJsonSchemaValue(definition.output!.schema, value, '')).toEqual([]);
      expect(value).toEqual({ turn: 1, files: [{ path: '/workspace/result.bin', description: 'Final result' }] });
      expect((appended[0] as any).data.files).toEqual([
        { path: '/workspace/result.bin', description: 'Final result', exact: true },
      ]);
      expect(handle.failed).toBe(false);
      expect((handle as any).pending).toEqual([]);
    } finally {
      if (previousRoot === undefined) delete process.env.OFFICE_WORKSPACE_ROOT;
      else process.env.OFFICE_WORKSPACE_ROOT = previousRoot;
      await rm(temp, { recursive: true });
    }
  });

  it('bounds exact presentation when the source grows during capture', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'dsh-exact-present-growing-'));
    const root = await realpath(temp);
    const previousRoot = process.env.OFFICE_WORKSPACE_ROOT;
    process.env.OFFICE_WORKSPACE_ROOT = root;
    const path = join(root, 'growing.bin');
    await writeFile(path, 'seed');
    const probe = await open(path, 'r');
    const prototype = Object.getPrototypeOf(probe) as { read: (...args: any[]) => Promise<{ bytesRead: number; buffer: unknown }> };
    await probe.close();
    const originalRead = prototype.read;
    let changed = false;
    let captureCapacity = 0;
    vi.spyOn(prototype, 'read').mockImplementation(async function (this: unknown, ...args: any[]) {
      captureCapacity = Math.max(captureCapacity, (args[0] as Uint8Array).byteLength);
      const result = await originalRead.apply(this, args);
      if (!changed && result.bytesRead > 0) {
        changed = true;
        await appendFile(path, 'x'.repeat(1024 * 1024));
      }
      return result;
    });
    const definitions: ToolDefinition[] = [];
    installExactPresent({
      tools: { register: (definition: ToolDefinition) => { definitions.push(definition); } },
      agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 0, lastTurn: 1 }) },
      sessionPersistence: {},
    } as any, async () => {});
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    try {
      await expect(definitions[0]!.execute({ files: [{ path: 'growing.bin' }] }, {
        agent: { session: { id: 'growing', append: vi.fn() } }, callId: 'present-growing', signal: new AbortController().signal,
      } as any)).rejects.toThrow('Cannot present growing.bin: file changed while being captured');
      expect(captureCapacity).toBe(Buffer.byteLength('seed') + 1);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      if (previousRoot === undefined) delete process.env.OFFICE_WORKSPACE_ROOT;
      else process.env.OFFICE_WORKSPACE_ROOT = previousRoot;
      await rm(temp, { recursive: true });
    }
  });

  it('honours an already-aborted exact-presentation signal before reading bytes', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'dsh-exact-present-abort-'));
    const root = await realpath(temp);
    const previousRoot = process.env.OFFICE_WORKSPACE_ROOT;
    process.env.OFFICE_WORKSPACE_ROOT = root;
    await writeFile(join(root, 'result.bin'), new Uint8Array([1, 2, 3]));
    const definitions: ToolDefinition[] = [];
    installExactPresent({
      tools: { register: (definition: ToolDefinition) => { definitions.push(definition); } },
      agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 0, lastTurn: 1 }) },
      sessionPersistence: {},
    } as any, async () => {});
    const controller = new AbortController();
    controller.abort(new Error('presentation cancelled'));
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    try {
      await expect(definitions[0]!.execute({ files: [{ path: 'result.bin' }] }, {
        agent: { session: { id: 'cancelled', append: vi.fn() } }, callId: 'present-cancelled', signal: controller.signal,
      } as any)).rejects.toThrow('presentation cancelled');
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      if (previousRoot === undefined) delete process.env.OFFICE_WORKSPACE_ROOT;
      else process.env.OFFICE_WORKSPACE_ROOT = previousRoot;
      await rm(temp, { recursive: true });
    }
  });
});
