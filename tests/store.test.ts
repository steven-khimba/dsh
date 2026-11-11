import { describe, it, expect } from 'vitest';
import { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';
import { database } from './helpers.js';
describe('ordered durable sessions', () => {
  it('survives reopening and accepts an identical retry without duplicates', () => {
    const db = database(); let store = new WorkspaceStore(db.storage as any); store.createSession({ header: { id: 'a' } });
    const events = [{ seq: 0, type: 'first' }, { seq: 1, type: 'second' }]; store.append('a', events); store.append('a', events);
    store = new WorkspaceStore(db.storage as any); expect(store.readEvents('a')).toEqual(events); expect(store.session('a')?.eventCount).toBe(2);
  });
  it('durably claims prompt request ids and rejects conflicting reuse', () => {
    const db = database(); let store = new WorkspaceStore(db.storage as any); store.createSession({ header: { id: 'a' } });
    const input = { sessionId: 'a', requestId: 'request-1', fingerprint: 'a'.repeat(64), owner: 'runtime-1' };
    expect(store.claimPrompt(input)).toEqual({ state: 'claimed' });
    expect(store.claimPrompt(input)).toEqual({ state: 'pending' });
    expect(store.claimPrompt({ ...input, fingerprint: 'b'.repeat(64) })).toEqual({ state: 'conflict' });
    store.completePrompt({ ...input, status: 200, response: '{"result":{"ok":true}}', contentType: 'application/json' });
    store = new WorkspaceStore(db.storage as any);
    expect(store.claimPrompt({ ...input, owner: 'runtime-2' })).toMatchObject({ state: 'complete', status: 200 });
  });
  it('recovers a claimed prompt after a runtime restart without duplicating persisted input', () => {
    const db = database(); let store = new WorkspaceStore(db.storage as any); store.createSession({ header: { id: 'a' } });
    const input = { sessionId: 'a', requestId: 'request-1', fingerprint: 'a'.repeat(64), owner: 'runtime-1' };
    store.claimPrompt(input);
    store.append('a', [{ seq: 0, type: 'agent/inbox/spliced', data: { inserted: [{ source: { rpcId: 'request-1' } }] } }]);
    store = new WorkspaceStore(db.storage as any);
    expect(store.claimPrompt({ ...input, owner: 'runtime-2' })).toMatchObject({ state: 'complete', status: 200 });
  });
  it('reconciles a lost prompt response from durable input before allowing another submission', () => {
    const store = new WorkspaceStore(database().storage as any); store.createSession({ header: { id: 'a' } });
    const input = { sessionId: 'a', requestId: 'request-1', fingerprint: 'a'.repeat(64), owner: 'runtime-1' };
    expect(store.claimPrompt(input)).toEqual({ state: 'claimed' });
    store.append('a', [{ seq: 0, type: 'agent/inbox/spliced', data: { inserted: [{ source: { rpcId: 'request-1' } }] } }]);
    expect(store.claimPrompt(input)).toMatchObject({ state: 'complete', status: 200 });
    expect(store.readEvents('a')).toHaveLength(1);
  });
  it('refuses gaps, changes to committed history and partial conflicting batches', () => {
    const db = database(); const store = new WorkspaceStore(db.storage as any); store.createSession({ header: { id: 'a' } }); store.append('a', [{ seq: 0 }]);
    expect(() => store.append('a', [{ seq: 2 }])).toThrow('gap'); expect(() => store.append('a', [{ seq: 0, changed: true }])).toThrow('conflict');
    expect(() => store.append('a', [{ seq: 0 }, { seq: 1 }])).toThrow('conflict'); expect(store.session('a')?.eventCount).toBe(1);
  });
  it('rolls back a whole batch when a later event exceeds the size limit', () => {
    const db = database(); const store = new WorkspaceStore(db.storage as any); store.createSession({ header: { id: 'a' } });
    expect(() => store.append('a', [{ seq: 0 }, { seq: 1, text: 'x'.repeat(600000) }])).toThrow(); expect(store.readEvents('a')).toEqual([]);
  });
  it('prevents deleted history from being recreated by a stale runtime', () => {
    const db = database(); const store = new WorkspaceStore(db.storage as any); store.createSession({ header: { id: 'a' } }); store.deleteSession('a');
    expect(store.session('a')).toBeNull(); expect(() => store.createSession({ header: { id: 'a' } })).toThrow('deleted'); expect(() => store.append('a', [{ seq: 0 }])).toThrow();
  });
  it('keeps independent workspace stores isolated', () => {
    const a = new WorkspaceStore(database().storage as any); const b = new WorkspaceStore(database().storage as any);
    a.createSession({ header: { id: 'private' } }); expect(b.listSessions()).toEqual([]);
  });
  it('removes deleted conversation references while preserving the workspace and other conversations', () => {
    const store = new WorkspaceStore(database().storage as any);
    for (const id of ['a', 'b']) store.createSession({ header: { id } });
    store.openUnit({ name: 'workspace', version: 1, tables: ['workspaces'], hasGlobal: true });
    store.mutateUnit('workspace', { op: 'put', table: 'workspaces', key: 'root', value: { title: 'My workspace', path: '/workspace', sessionIds: ['a', 'b'] } });
    store.mutateUnit('workspace', { op: 'global', value: { initialized: true, workspaceIds: ['root'], archivedSessionIds: ['a'], pinnedSessionIds: ['a', 'b'] } });
    store.openUnit({ name: 'session_projcache', version: 1, tables: ['sessions'], hasGlobal: false });
    store.mutateUnit('session_projcache', { op: 'put', table: 'sessions', key: 'a', value: { title: 'Private title' } });
    store.deleteSession('a');
    expect(store.loadUnit('workspace')).toEqual({ tables: { workspaces: { root: { title: 'My workspace', path: '/workspace', sessionIds: ['b'] } } }, global: { initialized: true, workspaceIds: ['root'], archivedSessionIds: [], pinnedSessionIds: ['b'] } });
    expect(store.loadUnit('session_projcache').tables.sessions).toEqual({});
    expect(store.session('b')).not.toBeNull();
  });
  it('limits KV writes to declared tables and requires the current version', () => {
    const store = new WorkspaceStore(database().storage as any); store.openUnit({ name: 'workspaces', version: 1, tables: ['items'], hasGlobal: false });
    store.mutateUnit('workspaces', { op: 'put', table: 'items', key: '__proto__', value: { safe: true } });
    expect(store.loadUnit('workspaces').tables.items?.__proto__).toEqual({ safe: true });
    expect(() => store.mutateUnit('workspaces', { op: 'put', table: 'other', key: 'x', value: 1 })).toThrow();
    expect(() => store.mutateUnit('workspaces', { op: 'global', value: 1 })).toThrow();
    expect(() => store.openUnit({ name: 'workspaces', version: 2, tables: ['items'], hasGlobal: false, compatibleVersions: [1] })).toThrow('version');
  });
});
