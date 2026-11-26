import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearNativeComposerDrafts,
  createDraftController,
  type DraftRequestOptions,
  type DraftStatus,
  type RemoteDraft,
} from '../apps/frontend/src/adapters/private-drafts.js';

interface PutDraft {
  readonly revision: string | null;
  readonly baseRevision: string | number | null;
  readonly writeId: string;
  readonly data: Record<string, unknown>;
}

function putDraft(options: DraftRequestOptions): PutDraft {
  const value: unknown = JSON.parse(options.body ?? 'null');
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected a draft request body');
  const item = value as Record<string, unknown>;
  if (!(item['revision'] === null || typeof item['revision'] === 'string')
    || !(item['baseRevision'] === null || typeof item['baseRevision'] === 'string' || typeof item['baseRevision'] === 'number')
    || typeof item['writeId'] !== 'string'
    || typeof item['data'] !== 'object' || item['data'] === null || Array.isArray(item['data'])) {
    throw new Error('Invalid draft request body');
  }
  return {
    revision: item['revision'], baseRevision: item['baseRevision'], writeId: item['writeId'],
    data: item['data'] as Record<string, unknown>,
  };
}

function fixture() {
  let remote: RemoteDraft | null = null;
  let loseNextWrite = false;
  let failNextDelete = false;
  const writes: string[] = [];
  const storage = new Map<string, unknown>();
  const status: DraftStatus[] = [];
  const controller = () => createDraftController({
    identity: { userId: 'alice', organisationId: 'agency' }, id: 'chat:one', kind: 'chat', resourceId: 'one',
    storage: {
      get: async key => storage.get(JSON.stringify(key)),
      put: async (key, value) => storage.set(JSON.stringify(key), structuredClone(value)),
      remove: async key => storage.delete(JSON.stringify(key)),
    },
    onStatus: value => { status.push(value); },
    request: async (_path: string, options: DraftRequestOptions): Promise<unknown> => {
      if (options.method === 'PUT') {
        const input = putDraft(options);
        writes.push(input.writeId);
        if (input.revision !== (remote?.revision ?? null) && input.writeId !== remote?.revision) {
          throw Object.assign(new Error('Changed remotely'), { status: 409, code: 'draft_conflict', current: remote });
        }
        remote = { revision: input.writeId, data: input.data, baseRevision: input.baseRevision };
        if (loseNextWrite) {
          loseNextWrite = false;
          throw new Error('Connection lost after save');
        }
        return { draft: remote };
      }
      if (remote === null) throw Object.assign(new Error('Missing draft'), { status: 404 });
      if (options.method === 'DELETE') {
        if (failNextDelete) {
          failNextDelete = false;
          throw new Error('Connection lost during cleanup');
        }
        if (options.headers?.['if-match'] !== remote.revision) {
          throw Object.assign(new Error('Conflict'), { status: 409, code: 'draft_conflict', current: remote });
        }
        remote = null;
        return {};
      }
      return { draft: remote };
    },
  });
  return {
    controller, writes, status, remote: () => remote,
    loseWrite: () => { loseNextWrite = true; },
    failDelete: () => { failNextDelete = true; },
    saveRemotely: (draft: RemoteDraft) => { remote = draft; },
  };
}

function editorPair() {
  const api = fixture();
  return { api, original: api.controller(), reopened: api.controller() };
}

class MemoryStorage implements Storage {
  readonly values = new Map<string, string>();
  get length(): number { return this.values.size; }
  clear(): void { this.values.clear(); }
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string): void { this.values.delete(key); }
  setItem(key: string, value: string): void { this.values.set(key, value); }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('strict frontend private draft adapter', () => {
  it('retires a deleted conversation on restore and clears local text after pending saves', async () => {
    let rejectRead!: (error: Error) => void;
    let finishPut!: () => void;
    const local = new Map<string, unknown>();
    const status: DraftStatus[] = [];
    const request = vi.fn(() => new Promise<never>((_resolve, reject) => { rejectRead = reject; }));
    const put = vi.fn(async (key: string[], value: unknown) => {
      await new Promise<void>(resolve => { finishPut = resolve; });
      local.set(JSON.stringify(key), value);
    });
    const editor = createDraftController({
      identity: { userId: 'alice', organisationId: 'agency' }, id: 'chat:one', kind: 'chat', resourceId: 'one',
      storage: { get: async () => undefined, put, remove: async key => local.delete(JSON.stringify(key)) },
      request, onStatus: value => { status.push(value); },
    });
    try {
      editor.change({ text: 'An edit made before restore completed' });
      const restoring = editor.restore();
      await vi.waitFor(() => {
        expect(put).toHaveBeenCalledOnce();
        expect(request).toHaveBeenCalledOnce();
      });
      rejectRead(Object.assign(new Error('Deleted'), { status: 410, code: 'conversation_deleted' }));
      await vi.waitFor(() => expect(status.at(-1)?.state).toBe('deleted'));
      editor.change({ text: 'This stale editor can no longer save' });
      finishPut();
      expect(await restoring).toBeNull();
      expect(await editor.flush()).toBeNull();
      expect(local.size).toBe(0);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      editor.dispose();
    }
  });

  it.each([
    ['chat', 'conversation_deleted', true],
    ['chat', 'gone', false],
    ['schedule', 'conversation_deleted', false],
  ] as const)('handles %s save failure %s within the correct local draft scope', async (kind, code, deleted) => {
    const local = new Map<string, unknown>();
    const status: DraftStatus[] = [];
    const request = vi.fn(async (_path: string, options: DraftRequestOptions): Promise<unknown> => {
      if (options.method === 'PUT') throw Object.assign(new Error('Gone'), { status: 410, code });
      throw Object.assign(new Error('Missing draft'), { status: 404 });
    });
    const editor = createDraftController({
      identity: { userId: 'alice', organisationId: 'agency' }, id: `${kind}:one`, kind, resourceId: 'one',
      storage: {
        get: async key => local.get(JSON.stringify(key)),
        put: async (key, value) => local.set(JSON.stringify(key), value),
        remove: async key => local.delete(JSON.stringify(key)),
      },
      request, onStatus: value => { status.push(value); },
    });
    try {
      await editor.restore();
      editor.change({ text: 'Private working copy' });
      const result = await editor.flush();
      if (deleted) {
        expect(result).toBeNull();
        expect(local.size).toBe(0);
        expect(status.at(-1)?.state).toBe('deleted');
        expect(await editor.flush()).toBeNull();
        expect(request).toHaveBeenCalledTimes(2);
      } else {
        expect(result?.data['text']).toBe('Private working copy');
        expect(local.size).toBe(1);
        expect(status.at(-1)?.state).toBe('local');
      }
    } finally {
      editor.dispose();
    }
  });

  it('requires a complete signed-in organisation identity', () => {
    expect(() => createDraftController({
      identity: { userId: 'alice', organisationId: '' }, id: 'chat:one', kind: 'chat',
      request: async () => ({}),
    })).toThrow('A signed-in organisation is required');
  });

  it('replays a lost acknowledgement with the same write identity before syncing newer edits', async () => {
    const api = fixture();
    const editor = api.controller();
    try {
      await editor.restore();
      api.loseWrite();
      editor.change({ text: 'First version' });
      const pending = await editor.flush();
      expect(pending?.dirty).toBe(true);
      expect(api.status.at(-1)?.state).toBe('local');
      editor.change({ text: 'Second version' });
      const saved = await editor.flush();
      expect(api.writes).toEqual([pending?.writeId, pending?.writeId, saved?.writeId]);
      expect(api.remote()?.data['text']).toBe('Second version');
      expect(api.status.at(-1)?.state).toBe('saved');
    } finally {
      editor.dispose();
    }
  });

  it('does not clear newer typing when an older shared save completes', async () => {
    const api = fixture();
    const editor = api.controller();
    try {
      editor.change({ text: 'Submitted version' });
      const submitted = await editor.flush();
      editor.change({ text: 'Typing continued' });
      await editor.committed(submitted);
      expect(editor.snapshot()?.data['text']).toBe('Typing continued');
      await editor.flush();
      expect(api.remote()?.data['text']).toBe('Typing continued');
    } finally {
      editor.dispose();
    }
  });

  it('clears a committed draft after its initial server read settles', async () => {
    let completeRead: (() => void) | undefined;
    const operations: string[] = [];
    const editor = createDraftController({
      identity: { userId: 'alice', organisationId: 'agency' }, id: 'chat:initial', kind: 'chat',
      storage: { get: async () => undefined, put: async () => undefined, remove: async () => undefined },
      request: async (_path, options) => {
        operations.push(options.method ?? 'GET');
        if (options.method === 'DELETE') return {};
        await new Promise<void>(resolvePromise => { completeRead = resolvePromise; });
        throw Object.assign(new Error('Missing draft'), { status: 404 });
      },
    });
    try {
      const restoring = editor.restore();
      await Promise.resolve();
      editor.change({ text: 'Sent during recovery' });
      const clearing = editor.committed(editor.snapshot());
      await Promise.resolve();
      expect(operations).toEqual(['GET']);
      completeRead?.();
      await Promise.all([restoring, clearing]);
      expect(operations).toEqual(['GET', 'DELETE']);
      expect(editor.snapshot()).toBeNull();
    } finally {
      editor.dispose();
    }
  });

  it('hides consumed content across reload and retries cleanup after a failed DELETE', async () => {
    const { api, original, reopened } = editorPair();
    try {
      original.change({ text: 'A successfully committed note' });
      const sent = await original.flush();
      api.failDelete();
      await original.committed(sent);
      expect(original.snapshot()).toBeNull();
      expect(api.remote()?.revision).toBe(sent?.writeId);
      original.dispose();

      expect(await reopened.restore()).toBeNull();
      await reopened.flush();
      expect(api.remote()).toBeNull();
    } finally {
      original.dispose();
      reopened.dispose();
    }
  });

  it('never deletes a newer private draft when retrying cleanup of a consumed version', async () => {
    const { api, original, reopened } = editorPair();
    try {
      original.change({ text: 'A successfully committed note' });
      const sent = await original.flush();
      api.failDelete();
      await original.committed(sent);
      original.dispose();
      expect(await reopened.restore()).toBeNull();

      const newer = { revision: crypto.randomUUID(), baseRevision: null, data: { text: 'A draft from another device' } };
      api.saveRemotely(newer);
      await reopened.flush();
      expect(api.remote()).toEqual(newer);
    } finally {
      original.dispose();
      reopened.dispose();
    }
  });

  it('never claims device persistence when storage rejects the current edit', async () => {
    const statuses: DraftStatus[] = [];
    const editor = createDraftController({
      identity: { userId: 'alice', organisationId: 'agency' }, id: 'chat:blocked', kind: 'chat',
      storage: {
        get: async () => undefined,
        put: async () => { throw new Error('Storage blocked'); },
        remove: async () => undefined,
      },
      request: async () => { throw Object.assign(new Error('Not yet saved'), { status: 404 }); },
      onStatus: status => { statuses.push(status); },
    });
    try {
      editor.change({ text: 'This has not been persisted anywhere' });
      await editor.flush();
      expect(statuses.some(status => status.state === 'local' || status.state === 'saved')).toBe(false);
      expect(statuses.at(-1)?.state).toBe('unavailable');
    } finally {
      editor.dispose();
    }
  });

  it('retains an unsynced edit when the server has another device draft', async () => {
    const api = fixture();
    const editor = api.controller();
    try {
      editor.change({ text: 'This device' });
      await editor.flush();
      const other = { data: { text: 'Other device' }, revision: crypto.randomUUID(), baseRevision: null };
      api.saveRemotely(other);
      editor.change({ text: 'New text on this device' });
      expect((await editor.flush())?.data['text']).toBe('New text on this device');
      expect(api.status.at(-1)).toMatchObject({ state: 'conflict', current: other });
      expect(api.remote()).toEqual(other);
      editor.resolveConflict(other, { text: 'Reviewed and merged' });
      await editor.flush();
      expect(api.remote()?.data['text']).toBe('Reviewed and merged');
    } finally {
      editor.dispose();
    }
  });

  it('expires a local draft after thirty days before considering server recovery', async () => {
    const remove = vi.fn(async () => undefined);
    const editor = createDraftController({
      identity: { userId: 'alice', organisationId: 'agency' }, id: 'chat:expired', kind: 'chat',
      storage: {
        get: async () => ({
          entry: { data: { text: 'Old local copy' }, baseRevision: null, writeId: 'old-write', dirty: true },
          pending: null, pendingRemoval: null, revision: null,
          savedAt: Date.now() - 31 * 24 * 60 * 60 * 1000,
        }),
        put: async () => undefined,
        remove,
      },
      request: async () => { throw Object.assign(new Error('Missing draft'), { status: 404 }); },
    });
    try {
      await expect(editor.restore()).resolves.toBeNull();
      expect(remove).toHaveBeenCalledTimes(2);
    } finally {
      editor.dispose();
    }
  });

  it('recovers a partial v1 row whose optional synchronisation fields are absent', async () => {
    const editor = createDraftController({
      identity: { userId: 'alice', organisationId: 'agency' }, id: 'chat:partial', kind: 'chat',
      storage: {
        get: async () => ({
          entry: { data: { text: 'Recoverable local copy' }, baseRevision: null, writeId: 'partial-write', dirty: true },
          savedAt: Date.now(),
        }),
        put: async () => undefined,
        remove: async () => undefined,
      },
      request: async () => { throw Object.assign(new Error('Missing draft'), { status: 404 }); },
    });
    try {
      await expect(editor.restore()).resolves.toMatchObject({
        data: { text: 'Recoverable local copy' }, writeId: 'partial-write', dirty: true,
      });
    } finally {
      editor.dispose();
    }
  });

  it('removes native composer text while retaining view preferences', () => {
    const local = new MemoryStorage();
    local.setItem('dsh.conversation.one', JSON.stringify({ draft: 'private text', view: 'files' }));
    local.setItem('dsh.conversation.broken', '{');
    local.setItem('unrelated', JSON.stringify({ draft: 'keep this' }));
    vi.stubGlobal('localStorage', local);

    clearNativeComposerDrafts();

    expect(JSON.parse(local.getItem('dsh.conversation.one') ?? 'null')).toEqual({ view: 'files' });
    expect(local.getItem('dsh.conversation.broken')).toBeNull();
    expect(local.getItem('unrelated')).toBe(JSON.stringify({ draft: 'keep this' }));
  });
});
