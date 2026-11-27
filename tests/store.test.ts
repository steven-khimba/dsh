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
    expect(store.claimPrompt(input)).toEqual({ state: 'claimed' });
    expect(store.claimPrompt({ ...input, fingerprint: 'b'.repeat(64) })).toEqual({ state: 'conflict' });
    store.completePrompt({ ...input, status: 200, response: '{"result":{"ok":true}}', contentType: 'application/json' });
    store = new WorkspaceStore(db.storage as any);
    expect(store.claimPrompt({ ...input, owner: 'runtime-2' })).toMatchObject({ state: 'complete', status: 200 });
  });
  it('lets the same runtime retry an exact prompt after an ambiguous attempt settles', () => {
    const db = database(); let store = new WorkspaceStore(db.storage as any); store.createSession({ header: { id: 'a' } });
    const input = { sessionId: 'a', requestId: 'request-1', fingerprint: 'a'.repeat(64), owner: 'runtime-1' };
    expect(store.claimPrompt(input)).toEqual({ state: 'claimed' });

    // No inbox event or terminal receipt was saved, modelling a lost native
    // response. The bridge has no live operation now, so it may retry the exact
    // native requestId; native admission provides the second idempotency fence.
    store = new WorkspaceStore(db.storage as any);
    expect(store.claimPrompt(input)).toEqual({ state: 'claimed' });
    store.append('a', [{ seq: 0, type: 'agent/inbox/spliced', data: { inserted: [{ source: { rpcId: 'request-1' } }] } }]);
    expect(store.claimPrompt(input)).toMatchObject({ state: 'complete', status: 200 });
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
  it('meters exact prompt receipt changes, retries and release', () => {
    const db = database(); const store = new WorkspaceStore(db.storage as any); store.createSession({ header: { id: 'a' } });
    const used = () => Number(db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get()!.bytes);
    const input = { sessionId: 'a', requestId: 'request-1', fingerprint: 'a'.repeat(64), owner: 'one' };
    const before = used();
    store.claimPrompt(input);
    const claimed = used();
    expect(claimed).toBeGreaterThan(before);
    expect(store.claimPrompt(input)).toEqual({ state: 'claimed' });
    expect(used()).toBe(claimed);

    store.claimPrompt({ ...input, owner: 'a-longer-runtime-owner' });
    expect(used() - claimed).toBe(Buffer.byteLength('a-longer-runtime-owner') - Buffer.byteLength('one'));
    store.completePrompt({ ...input, owner: 'a-longer-runtime-owner', status: 200, response: 'saved response', contentType: 'application/json' });
    expect(used()).toBeGreaterThan(claimed);

    const pending = { sessionId: 'a', requestId: 'request-2', fingerprint: 'b'.repeat(64), owner: 'runtime' };
    const beforePending = used();
    store.claimPrompt(pending);
    expect(used()).toBeGreaterThan(beforePending);
    store.releasePrompt(pending);
    expect(used()).toBe(beforePending);
    store.releasePrompt(pending);
    expect(used()).toBe(beforePending);
  });
  it('reconciles the complete legacy metadata baseline once and preserves quota across restarts', () => {
    const db = database();
    const versions = new Map<string, unknown>();
    const kv = {
      get: (key: string) => versions.get(key),
      put: (key: string, value: unknown) => { versions.set(key, value); },
      delete: (key: string) => versions.delete(key),
    };
    let scans = 0;
    const storage = {
      ...db.storage,
      kv,
      sql: { exec: (query: string, ...bindings: any[]) => {
        if (query.includes('SUM(LENGTH(CAST(header AS BLOB))')) scans += 1;
        return db.storage.sql.exec(query, ...bindings);
      } },
    };
    let store = new WorkspaceStore(db.storage as any); store.createSession({ header: { id: 'a' } });
    const receipt = { sessionId: 'a', requestId: 'request-1', fingerprint: 'a'.repeat(64), owner: 'runtime' };
    store.claimPrompt(receipt);
    store.completePrompt({ ...receipt, status: 200, response: 'durable', contentType: 'application/json' });
    store.append('a', [{ seq: 0, type: 'message', data: { text: 'saved' } }]);
    store.openUnit({ name: 'workspace', version: 1, tables: ['items'], hasGlobal: false });
    store.mutateUnit('workspace', { op: 'put', table: 'items', key: 'one', value: { saved: true } });
    const exact = Number(db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get()!.bytes);

    db.raw.prepare('UPDATE office_metadata_quota SET bytes=1 WHERE id=1').run();
    new WorkspaceStore(storage as any);
    expect(Number(db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get()!.bytes)).toBe(exact);
    store = new WorkspaceStore(storage as any);
    expect(Number(db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get()!.bytes)).toBe(exact);
    expect(scans).toBe(1);

    store.deleteSession('a');
    const afterDeletion = Number(db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get()!.bytes);
    expect(afterDeletion).toBeLessThan(exact);
    store.deleteSession('a');
    expect(Number(db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get()!.bytes)).toBe(afterDeletion);
  });
  it('bounds the number of prompt receipts independently of their payload size', () => {
    const db = database();
    const storage = {
      ...db.storage,
      sql: { exec: (query: string, ...bindings: any[]) => query === 'SELECT COUNT(*) AS count FROM office_prompt_receipts'
        ? { toArray: () => [{ count: 100_000 }] }
        : db.storage.sql.exec(query, ...bindings) },
    };
    const store = new WorkspaceStore(storage as any); store.createSession({ header: { id: 'a' } });
    expect(() => store.claimPrompt({ sessionId: 'a', requestId: 'request-1', fingerprint: 'a'.repeat(64), owner: 'runtime' }))
      .toThrow('prompt receipt limit');
  });
  it('rolls back receipt changes that would exceed the metadata quota', () => {
    const db = database(); const store = new WorkspaceStore(db.storage as any); store.createSession({ header: { id: 'a' } });
    const input = { sessionId: 'a', requestId: 'request-1', fingerprint: 'a'.repeat(64), owner: 'runtime' };
    store.claimPrompt(input);
    db.raw.prepare('UPDATE office_metadata_quota SET bytes=? WHERE id=1').run(256 * 1024 * 1024);
    expect(() => store.completePrompt({ ...input, status: 200, response: 'too much', contentType: 'application/json' }))
      .toThrow('storage limit');
    expect(db.raw.prepare('SELECT state,response FROM office_prompt_receipts WHERE session_id=? AND request_id=?').get('a', 'request-1'))
      .toEqual({ state: 'pending', response: null });
    db.raw.prepare('UPDATE office_metadata_quota SET bytes=? WHERE id=1').run(256 * 1024 * 1024 + 100);
    const overLimit = Number(db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get()!.bytes);
    store.releasePrompt(input);
    expect(Number(db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get()!.bytes)).toBeLessThan(overLimit);
  });
  it('refuses gaps and changed history while accepting an identical committed prefix plus a new suffix', () => {
    const db = database(); const store = new WorkspaceStore(db.storage as any); store.createSession({ header: { id: 'a' } }); store.append('a', [{ seq: 0 }]);
    expect(() => store.append('a', [{ seq: 2 }])).toThrow('gap'); expect(() => store.append('a', [{ seq: 0, changed: true }])).toThrow('conflict');
    store.append('a', [{ seq: 0 }, { seq: 1 }]);
    expect(store.readEvents('a')).toEqual([{ seq: 0 }, { seq: 1 }]);
    expect(() => store.append('a', [{ seq: 1, changed: true }, { seq: 2 }])).toThrow('conflict');
    expect(store.session('a')?.eventCount).toBe(2);
  });
  it('rolls back a whole batch when a later event exceeds the size limit', () => {
    const db = database(); const store = new WorkspaceStore(db.storage as any); store.createSession({ header: { id: 'a' } });
    expect(() => store.append('a', [{ seq: 0 }, { seq: 1, text: 'x'.repeat(600000) }])).toThrow(); expect(store.readEvents('a')).toEqual([]);
  });
  it('reserves one aggregate quota change and inserts a maximum batch within SQLite binding limits', () => {
    const db = database();
    const insertBindings: number[] = [];
    let quotaReservations = 0;
    const storage = {
      ...db.storage,
      sql: { exec: (query: string, ...bindings: any[]) => {
        if (query.startsWith('INSERT INTO office_events')) insertBindings.push(bindings.length);
        if (query.startsWith('UPDATE office_metadata_quota SET bytes=MAX')) quotaReservations += 1;
        return db.storage.sql.exec(query, ...bindings);
      } },
    };
    const store = new WorkspaceStore(storage as any); store.createSession({ header: { id: 'a' } });
    insertBindings.length = 0;
    quotaReservations = 0;

    const events = Array.from({ length: 1000 }, (_, seq) => ({ seq, type: 'message', data: { text: String(seq) } }));
    expect(store.append('a', events)?.eventCount).toBe(1000);
    expect(insertBindings).toHaveLength(32);
    expect(insertBindings.every(count => count <= 96 && count % 3 === 0)).toBe(true);
    expect(quotaReservations).toBe(1);
    expect(store.readEvents('a')).toEqual(events);
  });
  it('rolls back append state when an aggregate quota reservation fails', () => {
    const db = database(); const store = new WorkspaceStore(db.storage as any); store.createSession({ header: { id: 'a' } });
    db.raw.prepare('UPDATE office_metadata_quota SET bytes=? WHERE id=1').run(256 * 1024 * 1024 - 1);
    const before = Number(db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get()!.bytes);

    expect(() => store.append('a', [{ seq: 0, type: 'message' }, { seq: 1, type: 'message' }])).toThrow('storage limit');
    expect(store.readEvents('a')).toEqual([]);
    expect(store.session('a')?.eventCount).toBe(0);
    expect(Number(db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get()!.bytes)).toBe(before);
  });
  it('prevents deleted history from being recreated by a stale runtime', () => {
    const db = database(); const store = new WorkspaceStore(db.storage as any); store.createSession({ header: { id: 'a' } }); store.deleteSession('a');
    expect(store.session('a')).toBeNull(); expect(() => store.createSession({ header: { id: 'a' } })).toThrow('deleted'); expect(() => store.append('a', [{ seq: 0 }])).toThrow();
  });
  it('keeps independent workspace stores isolated', () => {
    const a = new WorkspaceStore(database().storage as any); const b = new WorkspaceStore(database().storage as any);
    a.createSession({ header: { id: 'private' } }); expect(b.listSessions()).toEqual([]);
  });
  it('lists complete session snapshots and latest titles in one database query', () => {
    const db = database();
    let executions = 0;
    const storage = {
      ...db.storage,
      sql: { exec: (query: string, ...bindings: any[]) => { executions += 1; return db.storage.sql.exec(query, ...bindings); } },
    };
    const store = new WorkspaceStore(storage as any);
    store.createSession({ header: { id: 'b', createdAt: 20 }, inheritedEventCount: 2 });
    store.createSession({ header: { id: 'a', createdAt: 10 } });
    store.createSession({ header: { id: 'c', createdAt: 30 } });
    store.append('a', [
      { seq: 0, type: 'session/title', data: { title: 'Earlier title' } },
      { seq: 1, type: 'session/title', data: { title: 42 } },
    ]);
    store.append('b', [{ seq: 0, type: 'message' }]);
    store.append('c', [{ seq: 0, type: 'session/title', data: { title: 'Current title' } }]);

    executions = 0;
    expect(store.listSessions()).toEqual([
      { header: { id: 'a', createdAt: 10 }, inheritedEventCount: 0, eventCount: 2, revision: '2', title: 'Untitled conversation' },
      { header: { id: 'b', createdAt: 20 }, inheritedEventCount: 2, eventCount: 1, revision: '1', title: 'Untitled conversation' },
      { header: { id: 'c', createdAt: 30 }, inheritedEventCount: 0, eventCount: 1, revision: '1', title: 'Current title' },
    ]);
    expect(executions).toBe(1);
  });
  it('additively installs event indexes and uses them for title and replacement lookups', () => {
    const db = database();
    new WorkspaceStore(db.storage as any);
    db.raw.exec('DROP INDEX office_event_titles; DROP INDEX office_event_replacements');
    const store = new WorkspaceStore(db.storage as any);
    store.createSession({ header: { id: 'a' } });
    store.append('a', [
      { seq: 0, type: 'session/title', data: { title: 'Earlier title' } },
      { seq: 1, type: 'message' },
      { seq: 2, type: 'session/title', data: { title: 42 } },
      { seq: 3, type: 'message' },
      { seq: 4, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 } },
    ]);

    const indexes = db.raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'office_event_%' ORDER BY name").all();
    expect(indexes).toEqual([{ name: 'office_event_replacements' }, { name: 'office_event_titles' }]);
    const titlePlan = db.raw.prepare(`EXPLAIN QUERY PLAN SELECT event FROM office_events
      WHERE session_id=? AND json_extract(event,'$.type')='session/title' ORDER BY seq DESC LIMIT 1`).all('a');
    const replacementPlan = db.raw.prepare(`EXPLAIN QUERY PLAN
      SELECT json_extract(event,'$.surfaceOp.startSeq') AS start, json_extract(event,'$.surfaceOp.endSeq') AS end
      FROM office_events WHERE session_id=? AND seq>? AND json_extract(event,'$.surfaceOp.op')='replace'
        AND json_type(event,'$.surfaceOp.startSeq')='integer' AND json_type(event,'$.surfaceOp.endSeq')='integer'
        AND start BETWEEN 0 AND ? AND end>=? AND end>=start AND end<seq ORDER BY start`).all('a', 1, 3, 1);
    expect(titlePlan.some(row => String(row.detail).includes('office_event_titles'))).toBe(true);
    expect(replacementPlan.some(row => String(row.detail).includes('office_event_replacements'))).toBe(true);
    expect(store.sessionSummary('a')?.title).toBe('Untitled conversation');
    expect([...store.replacedMessageSequences('a', [0, 1, 2, 3])]).toEqual([1, 2, 3]);
    db.raw.exec('DROP INDEX office_event_titles; CREATE INDEX office_event_titles ON office_events(seq)');
    expect(() => new WorkspaceStore(db.storage as any)).toThrow('event index is incompatible');
  });
  it('removes deleted conversation references while preserving the workspace and other conversations', () => {
    const store = new WorkspaceStore(database().storage as any);
    for (const id of ['a', 'b']) store.createSession({ header: { id } });
    store.openUnit({ name: 'workspace', version: 1, tables: ['workspaces'], hasGlobal: true });
    store.mutateUnit('workspace', { op: 'put', table: 'workspaces', key: 'root', value: { title: 'My workspace', path: '/workspace', sessionIds: ['a', 'b'] } });
    store.mutateUnit('workspace', { op: 'put', table: 'workspaces', key: 'primitive', value: null });
    store.mutateUnit('workspace', { op: 'global', value: { initialized: true, workspaceIds: ['root'], archivedSessionIds: ['a'], pinnedSessionIds: ['a', 'b'] } });
    store.openUnit({ name: 'session_projcache', version: 1, tables: ['sessions'], hasGlobal: false });
    store.mutateUnit('session_projcache', { op: 'put', table: 'sessions', key: 'a', value: { title: 'Private title' } });
    store.deleteSession('a');
    expect(store.loadUnit('workspace')).toEqual({ tables: { workspaces: { root: { title: 'My workspace', path: '/workspace', sessionIds: ['b'] }, primitive: null } }, global: { initialized: true, workspaceIds: ['root'], archivedSessionIds: [], pinnedSessionIds: ['b'] } });
    expect(store.loadUnit('session_projcache').tables.sessions).toEqual({});
    expect(store.session('b')).not.toBeNull();
  });
  it('preserves schedules that only mention or historically involve a deleted conversation', () => {
    const store = new WorkspaceStore(database().storage as any);
    for (const id of ['a', 'b']) store.createSession({ header: { id } });
    store.openUnit({ name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    const scheduledAt = '2099-01-01T00:00:00.000Z';
    store.mutateUnit('schedule', { op: 'put', table: 'tasks', key: 'retained', value: {
      status: 'active', record: { id: 'retained', title: 'Retained', prompt: 'Review conversation a', scheduledAt },
      target: { kind: 'session', sessionId: 'b' }, involvedSessionIds: ['a', 'b'],
    } });
    store.mutateUnit('schedule', { op: 'put', table: 'tasks', key: 'removed', value: {
      status: 'active', record: { id: 'removed', title: 'Removed', prompt: 'Deliver', scheduledAt },
      target: { kind: 'session', sessionId: 'a' }, involvedSessionIds: ['a'],
    } });
    store.mutateUnit('schedule', { op: 'put', table: 'tasks', key: 'text-only', value: {
      status: 'active', record: { id: 'text-only', title: 'a', prompt: 'a', scheduledAt },
      target: { kind: 'new', create: {} }, involvedSessionIds: [],
    } });
    store.mutateUnit('schedule', { op: 'put', table: 'tasks', key: 'recurring-reservation', value: {
      status: 'active', record: { id: 'recurring-reservation', title: 'Recurring', prompt: 'Run', scheduledAt },
      target: { kind: 'new', create: {} }, involvedSessionIds: [], pendingDelivery: { targetSessionId: 'a' },
    } });

    store.deleteSession('a');

    expect(store.loadUnit('schedule').tables.tasks).toEqual({
      retained: {
        status: 'active', record: { id: 'retained', title: 'Retained', prompt: 'Review conversation a', scheduledAt },
        target: { kind: 'session', sessionId: 'b' }, involvedSessionIds: ['b'],
      },
      'text-only': {
        status: 'active', record: { id: 'text-only', title: 'a', prompt: 'a', scheduledAt },
        target: { kind: 'new', create: {} }, involvedSessionIds: [],
      },
      'recurring-reservation': {
        status: 'active', record: { id: 'recurring-reservation', title: 'Recurring', prompt: 'Run', scheduledAt },
        target: { kind: 'new', create: {} }, involvedSessionIds: [],
      },
    });
  });
  it('cleans session references in bounded record pages', () => {
    const db = database();
    const recordPageQueries: string[] = [];
    const storage = {
      ...db.storage,
      sql: { exec: (query: string, ...bindings: any[]) => {
        if (query.includes('SELECT rowid AS row_id,* FROM office_records')) recordPageQueries.push(query);
        return db.storage.sql.exec(query, ...bindings);
      } },
    };
    const store = new WorkspaceStore(storage as any);
    store.createSession({ header: { id: 'a' } });
    store.openUnit({ name: 'bulk', version: 1, tables: ['items'], hasGlobal: false });
    for (let index = 0; index < 120; index += 1) {
      store.mutateUnit('bulk', { op: 'put', table: 'items', key: String(index), value: { index } });
    }
    store.openUnit({ name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    store.mutateUnit('schedule', { op: 'put', table: 'tasks', key: 'late-task', value: {
      status: 'active', target: { kind: 'session', sessionId: 'a' }, involvedSessionIds: ['a'],
    } });

    store.deleteSession('a');

    expect(store.loadUnit('schedule').tables.tasks).toEqual({});
    expect(store.loadUnit('bulk').tables.items).toHaveProperty('119');
    expect(recordPageQueries.length).toBeGreaterThanOrEqual(2);
    expect(recordPageQueries.every(query => query.includes('LIMIT 16'))).toBe(true);
  });
  it('limits KV writes to declared tables and requires the current version', () => {
    const store = new WorkspaceStore(database().storage as any); store.openUnit({ name: 'workspaces', version: 1, tables: ['items'], hasGlobal: false });
    store.mutateUnit('workspaces', { op: 'put', table: 'items', key: '__proto__', value: { safe: true } });
    expect(store.loadUnit('workspaces').tables.items?.__proto__).toEqual({ safe: true });
    expect(() => store.mutateUnit('workspaces', { op: 'put', table: 'other', key: 'x', value: 1 })).toThrow();
    expect(() => store.mutateUnit('workspaces', { op: 'global', value: 1 })).toThrow();
    expect(() => store.openUnit({ name: 'workspaces', version: 2, tables: ['items'], hasGlobal: false, compatibleVersions: [1] })).toThrow('version');
  });
  it('bounds and meters unit descriptors while preserving populated table shape', () => {
    const db = database(); const store = new WorkspaceStore(db.storage as any);
    const used = () => Number(db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get()!.bytes);
    const before = used();
    store.openUnit({ name: 'workspaces', version: 1, tables: ['items'], hasGlobal: true });
    const opened = used();
    expect(opened).toBeGreaterThan(before);
    store.openUnit({ name: 'workspaces', version: 1, tables: ['items', 'later'], hasGlobal: true });
    expect(used()).toBeGreaterThan(opened);
    store.mutateUnit('workspaces', { op: 'put', table: 'items', key: 'one', value: { saved: true } });
    store.mutateUnit('workspaces', { op: 'global', value: { saved: true } });
    expect(() => store.openUnit({ name: 'workspaces', version: 1, tables: ['later'], hasGlobal: true })).toThrow('saved records');
    expect(() => store.openUnit({ name: 'workspaces', version: 1, tables: ['items', 'later'], hasGlobal: false })).toThrow('saved records');
    expect(store.loadUnit('workspaces')).toMatchObject({ tables: { items: { one: { saved: true } } }, global: { saved: true } });
    expect(() => store.openUnit({ name: 'x'.repeat(65), version: 1, tables: [], hasGlobal: false })).toThrow();
    expect(() => store.openUnit({ name: 'bounded', version: 1, tables: Array.from({ length: 65 }, (_, index) => `table_${index}`), hasGlobal: false })).toThrow();
    expect(() => store.openUnit({ name: 'duplicates', version: 1, tables: ['items', 'items'], hasGlobal: false })).toThrow('unique');
  });
  it('caps the number of storage units', () => {
    const db = database();
    const storage = {
      ...db.storage,
      sql: { exec: (query: string, ...bindings: any[]) => query === 'SELECT COUNT(*) AS count FROM office_units'
        ? { toArray: () => [{ count: 64 }] }
        : db.storage.sql.exec(query, ...bindings) },
    };
    const store = new WorkspaceStore(storage as any);
    expect(() => store.openUnit({ name: 'extra', version: 1, tables: [], hasGlobal: false })).toThrow('unit limit');
  });
});
describe('prompt claim lease and malformed rows', () => {
  it('lists valid sessions when another header is malformed', () => {
    const db = database(); const store = new WorkspaceStore(db.storage as any);
    store.createSession({ header: { id: 'good' } });
    db.raw.prepare("INSERT INTO office_sessions(id,header,inherited,next_seq) VALUES('bad','not-json',0,0)").run();
    expect(store.listSessions().map(session => session.header.id)).toEqual(['good']);
  });
});
