import { describe, expect, it, vi } from 'vitest';
import { WorkspaceStore, type SqlDatabase } from '../apps/gateway/src/workspace-store.js';
import { database } from './helpers.js';

const sourceId = 'original';
const conversationId = `ios-${'A'.repeat(43)}`;
const marker = (seq: number, time: number) => ({ type: 'session/end-seed', seq, time, data: { inherited: true } });
const turnEvents = [
  { seq: 0, type: 'turn/start', time: 1 },
  { seq: 1, type: 'turn/end', time: 2 },
  { seq: 2, type: 'session/title', time: 3, data: { title: 'Réunion' } },
  { seq: 3, type: 'user/message', time: 4, surfaceOp: 'replace' },
  { seq: 4, type: 'user/message', time: 5, surfaceOp: 'append' },
  { seq: 5, type: 'turn/start', time: 6 },
];

function fixture(sourceHeader: Record<string, unknown> = {}, events: unknown[] = turnEvents) {
  const db = database();
  const store = new WorkspaceStore(db.storage as unknown as SqlDatabase);
  store.createSession({ header: {
    version: 4, id: sourceId, createdAt: 1, cwd: '/workspace/Projets', isSeeded: false,
    parentSession: 'legacy-parent', agentPreset: 'original-preset', ...sourceHeader,
  } });
  store.append(sourceId, events);
  const request = { conversationId, sourceId, expectedRevision: String(events.length), inheritedEventCount: 4,
    suffix: [marker(4, 4)], agentPreset: 'resolved-preset' };
  const used = () => Number(db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get()?.bytes);
  return { db, store, request, used };
}

describe('native atomic conversation forks', () => {
  it('copies the closed prefix and charges exact metadata bytes without inheriting the property binding', () => {
    const { db, store, request, used } = fixture();
    db.raw.prepare('UPDATE office_sessions SET property_id=?,instruction_id=?,binding_mode=?,result_refs_json=? WHERE id=?')
      .run('property-a', 'instruction-a', 'manual', '[{"opaque":"parent"}]', sourceId);
    const before = used();
    const result = store.commitNativeFork(request);
    expect(result).toMatchObject({ state: 'committed', summary: {
      header: { id: conversationId, version: 4, isSeeded: true, cwd: '/workspace/Projets', agentPreset: 'resolved-preset' },
      inheritedEventCount: 4, eventCount: 5, revision: '5', title: 'Réunion',
    } });
    const child = store.session(conversationId);
    expect(child?.header).not.toHaveProperty('parentSession');
    expect(store.readEvents(conversationId)).toEqual([...turnEvents.slice(0, 4), marker(4, 4)]);
    expect(db.raw.prepare('SELECT property_id,instruction_id,binding_mode,result_refs_json FROM office_sessions WHERE id=?')
      .get(conversationId)).toEqual({ property_id: null, instruction_id: null, binding_mode: null, result_refs_json: '[]' });
    const childBytes = Number(db.raw.prepare(`SELECT LENGTH(CAST(header AS BLOB)) +
      (SELECT SUM(LENGTH(CAST(event AS BLOB))) FROM office_events WHERE session_id=?) AS bytes
      FROM office_sessions WHERE id=?`).get(conversationId, conversationId)?.bytes);
    expect(used() - before).toBe(childBytes);
    expect(store.readEvents(sourceId)).toEqual(turnEvents);
  });

  it('acknowledges an exact durable retry after source changes, but respects a deleted child', () => {
    const { store, request, used } = fixture();
    expect(store.commitNativeFork(request).state).toBe('committed');
    store.append(sourceId, [{ seq: 6, type: 'turn/end', time: 7 }]);
    store.deleteSession(sourceId);
    store.append(conversationId, [{ seq: 5, type: 'turn/start', time: 8 }]);
    const before = used();
    expect(store.commitNativeFork(request)).toMatchObject({ state: 'committed', summary: { revision: '6' } });
    expect(store.commitNativeFork({ ...request, suffix: [marker(4, 50)] })).toEqual({ state: 'conflict' });
    expect(used()).toBe(before);
    store.deleteSession(conversationId);
    expect(store.commitNativeFork(request)).toEqual({ state: 'deleted' });
    expect(store.session(conversationId)).toBeNull();
  });

  it.each(['turn/start', 'agent/inbox/spliced'] as const)('cuts before %s following the latest completed turn', cutoff => {
    const { store, request } = fixture({}, [...turnEvents.slice(0, 3), { seq: 3, type: cutoff, time: 4 }]);
    expect(store.commitNativeFork({ ...request, inheritedEventCount: 3, suffix: [marker(3, 3)] })).toMatchObject({
      state: 'committed', summary: { inheritedEventCount: 3, eventCount: 4 },
    });
  });

  it('rejects unavailable, stale and invalid seed requests before writing a child', () => {
    const { store, request, used } = fixture();
    const before = used();
    expect(store.commitNativeFork({ ...request, sourceId: 'absent' })).toEqual({ state: 'source_unavailable' });
    expect(store.commitNativeFork({ ...request, expectedRevision: '5' })).toEqual({ state: 'conflict' });
    expect(store.commitNativeFork({ ...request, inheritedEventCount: 3, suffix: [marker(3, 3)] })).toEqual({ state: 'fork_unavailable' });
    expect(store.commitNativeFork({ ...request, suffix: [marker(4, 2)] })).toEqual({ state: 'fork_unavailable' });
    expect(store.commitNativeFork({ ...request, suffix: [marker(4, 4), { seq: 5, type: 'turn/end' }] })).toEqual({ state: 'fork_unavailable' });
    expect(used()).toBe(before);
    expect(store.session(conversationId)).toBeNull();

    const hidden = fixture({ origin: 'subagent' });
    expect(hidden.store.commitNativeFork(hidden.request)).toEqual({ state: 'source_unavailable' });
    const incomplete = fixture({}, [turnEvents[0]]);
    expect(incomplete.store.commitNativeFork(incomplete.request)).toEqual({ state: 'fork_unavailable' });
  });

  it('does not reserve bytes or leave partial events if a fork exceeds either storage limit', () => {
    const { db, store, request, used } = fixture();
    const before = used();
    const atCapacity = vi.spyOn(store, 'sessionCapacityReached').mockReturnValueOnce(true);
    expect(store.commitNativeFork(request)).toEqual({ state: 'capacity' });
    expect(used()).toBe(before);
    atCapacity.mockRestore();

    db.raw.exec('UPDATE office_metadata_quota SET bytes=268435455 WHERE id=1');
    expect(store.commitNativeFork(request)).toEqual({ state: 'capacity' });
    expect(used()).toBe(268435455);
    expect(store.session(conversationId)).toBeNull();
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM office_events WHERE session_id=?')
      .get(conversationId)).toEqual({ count: 0 });
  });

  it('rolls back the copied prefix, child header and quota if writing the seed marker fails', () => {
    const { db, store, request, used } = fixture();
    const before = used();
    db.raw.exec(`CREATE TRIGGER reject_fork_marker BEFORE INSERT ON office_events
      WHEN NEW.session_id GLOB 'ios-*' AND NEW.seq=4
      BEGIN SELECT RAISE(ABORT,'interrupted fork'); END`);
    expect(() => store.commitNativeFork(request)).toThrow('interrupted fork');
    expect(used()).toBe(before);
    expect(store.session(conversationId)).toBeNull();
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM office_events WHERE session_id=?')
      .get(conversationId)).toEqual({ count: 0 });
    db.raw.exec('DROP TRIGGER reject_fork_marker');
    expect(store.commitNativeFork(request).state).toBe('committed');
  });
});
