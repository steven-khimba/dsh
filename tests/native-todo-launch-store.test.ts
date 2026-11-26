import { describe, expect, it } from 'vitest';
import { commitNativeTodoLaunch, readNativeTodoLaunch } from '../apps/gateway/src/native-todo-launch-store.js';
import { WorkspaceStore, type SqlDatabase } from '../apps/gateway/src/workspace-store.js';
import { database } from './helpers.js';

const requestId = '11111111-1111-4111-8111-111111111111';
const taskId = '22222222-2222-4222-8222-222222222222';
const conversationId = `ios-${'A'.repeat(43)}`;
const contextFingerprint = 'a'.repeat(64);

function fixture() {
  const db = database();
  const store = new WorkspaceStore(db.storage as unknown as SqlDatabase);
  const task = { id: taskId, title: 'Call owner', revision: 1, archived: false, conversations: [], updatedAt: '2026-11-24T10:00:00.000Z' };
  store.todoTransaction(records => records.put(`task:${taskId}`, JSON.stringify(task)));
  const body = { header: { id: conversationId, version: 4, createdAt: 1, cwd: '/workspace' } };
  const input = { requestId, taskId, expectedRevision: 1, conversationId, contextFingerprint };
  return { db, store, task, body, input };
}

describe('native To-Do launch storage owner', () => {
  it('atomically creates, binds and links a Session without changing the board revision', () => {
    const { store, body, input } = fixture();
    const property = { propertyId: 'crm-property-1', propertyRevision: 7 };
    const result = commitNativeTodoLaunch(store, body, { ...input, property });
    expect(result).toMatchObject({ state: 'committed', sessionId: conversationId, contextFingerprint,
      task: { revision: 2, conversations: [conversationId] } });
    expect(store.session(conversationId)).toMatchObject({ inheritedEventCount: 0, eventCount: 0 });
    expect(store.sessionBinding(conversationId)).toMatchObject({ ...property, sessionId: conversationId,
      bindingMode: 'launch', boundEventSeq: 0 });
    expect(store.todoTransaction(records => records.get('boardRevision'))).toBeUndefined();
    const receipt = JSON.parse(store.todoTransaction(records => records.get(`conversation-receipt:${requestId}`))!);
    expect(receipt).toMatchObject({ native: true, taskId, sessionId: conversationId, conversationId,
      expectedRevision: 1, state: 'linked', contextFingerprint, ...property });
    expect(JSON.stringify(receipt)).not.toContain('prompt');
  });

  it('returns the current linked task on exact retry and lets an unprepared read recover the fingerprint', () => {
    const { store, body, input } = fixture();
    expect(commitNativeTodoLaunch(store, body, input).state).toBe('committed');
    store.todoTransaction(records => {
      const current = JSON.parse(records.get(`task:${taskId}`)!);
      records.put(`task:${taskId}`, JSON.stringify({ ...current, title: 'Updated', revision: 3 }));
    });
    expect(commitNativeTodoLaunch(store, body, input)).toMatchObject({ state: 'committed', task: { title: 'Updated', revision: 3 } });
    expect(readNativeTodoLaunch(store, { requestId, taskId, expectedRevision: 1, conversationId }))
      .toMatchObject({ state: 'committed', contextFingerprint, task: { revision: 3 } });
    expect(store.sessionCapacityReached()).toBe(false);
  });

  it('rejects request collisions and changed launch context without creating another Session', () => {
    const { store, body, input } = fixture();
    expect(commitNativeTodoLaunch(store, body, input).state).toBe('committed');
    expect(commitNativeTodoLaunch(store, body, { ...input, contextFingerprint: 'b'.repeat(64) }).state).toBe('request_conflict');
    expect(readNativeTodoLaunch(store, { requestId, taskId, expectedRevision: 1, conversationId,
      propertyId: 'other-property' }).state).toBe('request_conflict');
    expect(store.listSessions()).toHaveLength(1);
  });

  it('acknowledges the original session after a later manual property link without reusing its old draft context', () => {
    const { store, body, input } = fixture();
    expect(commitNativeTodoLaunch(store, body, input).state).toBe('committed');
    store.bindPropertySession({
      sessionId: conversationId, propertyId: 'new-property', propertyRevision: 1,
      receipt: 'confirmed-by-user', bindingMode: 'manual',
    });
    expect(readNativeTodoLaunch(store, { requestId, taskId, expectedRevision: 1, conversationId }))
      .toMatchObject({ state: 'committed', contextMatchesBinding: false, sessionId: conversationId });
  });

  it('rejects stale revisions, existing Sessions and tombstones without orphaning task links', () => {
    const stale = fixture();
    expect(commitNativeTodoLaunch(stale.store, stale.body, { ...stale.input, expectedRevision: 2 }))
      .toMatchObject({ state: 'revision_conflict', task: { revision: 1 } });
    expect(stale.store.session(conversationId)).toBeNull();
    expect(JSON.parse(stale.store.todoTransaction(records => records.get(`task:${taskId}`))!).conversations).toEqual([]);

    const existing = fixture();
    existing.store.createSession(existing.body);
    expect(commitNativeTodoLaunch(existing.store, existing.body, existing.input).state).toBe('session_conflict');

    const deleted = fixture();
    deleted.store.createSession(deleted.body);
    deleted.store.deleteSession(conversationId);
    expect(commitNativeTodoLaunch(deleted.store, deleted.body, deleted.input).state).toBe('session_deleted');
  });

  it('rolls back the Session, task and receipt when the task write fails', () => {
    const { db, store, body, input } = fixture();
    const before = Number(db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get()?.bytes);
    db.raw.exec(`CREATE TRIGGER reject_native_task_update BEFORE UPDATE ON office_records
      WHEN OLD.record_key='task:${taskId}' BEGIN SELECT RAISE(ABORT,'interrupted native launch'); END`);
    expect(() => commitNativeTodoLaunch(store, body, input)).toThrow('interrupted native launch');
    expect(store.session(conversationId)).toBeNull();
    expect(store.todoTransaction(records => records.get(`conversation-receipt:${requestId}`))).toBeUndefined();
    expect(JSON.parse(store.todoTransaction(records => records.get(`task:${taskId}`))!).conversations).toEqual([]);
    expect(Number(db.raw.prepare('SELECT bytes FROM office_metadata_quota WHERE id=1').get()?.bytes)).toBe(before);
  });
});
