import { describe, expect, it } from 'vitest';
import { createDraftController, type DraftRequestOptions, type DraftStatus, type RemoteDraft } from '../apps/gateway/public/private-drafts.js';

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
    onStatus: value => status.push(value),
    request: async (_path: string, options: DraftRequestOptions) => {
      if (options.method === 'PUT') {
        const input = JSON.parse(options.body!) as RemoteDraft & { writeId: string };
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
      if (!remote) throw Object.assign(new Error('Missing draft'), { status: 404 });
      if (options.method === 'DELETE') {
        if (failNextDelete) {
          failNextDelete = false;
          throw new Error('Connection lost during cleanup');
        }
        if (options.headers?.['if-match'] !== remote.revision) throw Object.assign(new Error('Conflict'), { status: 409, code: 'draft_conflict', current: remote });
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

describe('private draft recovery in the browser', () => {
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
      expect(api.remote()?.data.text).toBe('Second version');
      expect(api.status.at(-1)?.state).toBe('saved');
    } finally { editor.dispose(); }
  });

  it('does not clear newer typing when an older shared save completes', async () => {
    const api = fixture();
    const editor = api.controller();
    try {
      editor.change({ text: 'Submitted version' });
      const submitted = await editor.flush();
      editor.change({ text: 'Typing continued' });
      await editor.committed(submitted);
      expect(editor.snapshot()?.data.text).toBe('Typing continued');
      await editor.flush();
      expect(api.remote()?.data.text).toBe('Typing continued');
    } finally { editor.dispose(); }
  });

  it('clears a committed draft after its initial server read settles', async () => {
    let completeRead: (() => void) | undefined;
    const operations: string[] = [];
    const editor = createDraftController({
      identity: { userId: 'alice', organisationId: 'agency' }, id: 'chat:initial', kind: 'chat',
      storage: { get: async () => undefined, put: async () => {}, remove: async () => {} },
      request: async (_path, options) => {
        operations.push(options.method ?? 'GET');
        if (options.method === 'DELETE') return {};
        await new Promise<void>(resolve => { completeRead = resolve; });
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
    } finally { editor.dispose(); }
  });

  it('hides consumed content across reload and retries cleanup after a failed DELETE', async () => {
    const api = fixture();
    const original = api.controller();
    const reopened = api.controller();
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
    } finally { original.dispose(); reopened.dispose(); }
  });

  it('never deletes a newer private draft when retrying cleanup of a consumed version', async () => {
    const api = fixture();
    const original = api.controller();
    const reopened = api.controller();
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
    } finally { original.dispose(); reopened.dispose(); }
  });

  it('never claims device persistence when storage rejects the current edit', async () => {
    const statuses: DraftStatus[] = [];
    const editor = createDraftController({
      identity: { userId: 'alice', organisationId: 'agency' }, id: 'chat:blocked', kind: 'chat',
      storage: {
        get: async () => undefined,
        put: async () => { throw new Error('Storage blocked'); },
        remove: async () => {},
      },
      request: async () => { throw Object.assign(new Error('Not yet saved'), { status: 404 }); },
      onStatus: status => statuses.push(status),
    });
    try {
      editor.change({ text: 'This has not been persisted anywhere' });
      await editor.flush();
      expect(statuses.some(status => status.state === 'local' || status.state === 'saved')).toBe(false);
      expect(statuses.at(-1)?.state).toBe('unavailable');
    } finally { editor.dispose(); }
  });

  it('retains an unsynced edit when the server has another device’s draft', async () => {
    const api = fixture();
    const editor = api.controller();
    try {
      editor.change({ text: 'This device' });
      await editor.flush();
      const other = { data: { text: 'Other device' }, revision: crypto.randomUUID(), baseRevision: null };
      api.saveRemotely(other);
      editor.change({ text: 'New text on this device' });
      expect((await editor.flush())?.data.text).toBe('New text on this device');
      expect(api.status.at(-1)).toMatchObject({ state: 'conflict', current: other });
      expect(api.remote()).toEqual(other);
      editor.resolveConflict(other, { text: 'Reviewed and merged' });
      await editor.flush();
      expect(api.remote()?.data.text).toBe('Reviewed and merged');
    } finally { editor.dispose(); }
  });
});
