import { describe, expect, it } from 'vitest';
import {
  createTodoCreateRecovery,
  TodoCreateRecoveryError,
  TODO_CREATE_ATTEMPT_LEASE_MS,
  TODO_CREATE_RETRY_WINDOW_MS,
  type TodoCreateStorage,
} from '../apps/frontend/src/adapters/todo-create-recovery.js';

class MemoryStorage implements TodoCreateStorage {
  readonly values = new Map<string, string>();
  get length() { return this.values.size; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}

const identity = { userId: 'user-one', organisationId: 'org-one', workspaceId: 'workspace-one' };
const id = '11111111-1111-4111-8111-111111111111';

describe('durable To-Do create recovery', () => {
  it('restores the exact payload and request identity after reload', () => {
    const storage = new MemoryStorage();
    let now = 1_000;
    const first = createTodoCreateRecovery(identity, { storage, now: () => now, randomUUID: () => id });
    const receipt = first.reserve({ title: 'Call vendor', sources: [{ type: 'property', id: 'property-1' }] }, null);
    first.beginAttempt(receipt.requestId);
    now += TODO_CREATE_ATTEMPT_LEASE_MS;
    const restored = createTodoCreateRecovery(identity, { storage, now: () => now }).inspect();
    expect(restored).toMatchObject({ state: 'retryable', receipt: { requestId: id, payload: { title: 'Call vendor', sources: [{ type: 'property', id: 'property-1' }] } } });
  });

  it('isolates records by user, organisation and workspace', () => {
    const storage = new MemoryStorage();
    createTodoCreateRecovery(identity, { storage, now: () => 1_000, randomUUID: () => id }).reserve({ title: 'Private' }, null);
    expect(createTodoCreateRecovery({ ...identity, userId: 'user-two' }, { storage }).inspect()).toEqual({ state: 'none' });
    expect(createTodoCreateRecovery({ ...identity, organisationId: 'org-two' }, { storage }).inspect()).toEqual({ state: 'none' });
    expect(createTodoCreateRecovery({ ...identity, workspaceId: 'workspace-two' }, { storage }).inspect()).toEqual({ state: 'none' });
  });

  it('fails closed before dispatch when storage cannot save', () => {
    const storage: TodoCreateStorage = { getItem: () => null, setItem: () => { throw new Error('quota'); }, removeItem: () => undefined };
    const recovery = createTodoCreateRecovery(identity, { storage, now: () => 1_000, randomUUID: () => id });
    expect(() => recovery.reserve({ title: 'Never sent' }, null)).toThrow(TodoCreateRecoveryError);
  });

  it('uses a safety margin and rejects clock rollback', () => {
    const storage = new MemoryStorage();
    let now = 1_000;
    const recovery = createTodoCreateRecovery(identity, { storage, now: () => now, randomUUID: () => id });
    recovery.reserve({ title: 'Age safely' }, null);
    now += 20 * 24 * 60 * 60 * 1000;
    expect(recovery.inspect().state).toBe('retryable');
    now = 1_000 + 19 * 24 * 60 * 60 * 1000;
    expect(recovery.inspect()).toMatchObject({ state: 'review', reason: 'clock' });
    // The wall clock is still ahead of the last observation, but the client
    // margin stops before the owner's 30-day receipt cleanup boundary.
    now = 1_000 + TODO_CREATE_RETRY_WINDOW_MS;
    expect(recovery.inspect()).toMatchObject({ state: 'review', reason: 'expired' });
    now = 1_000 + 20 * 24 * 60 * 60 * 1000;
    expect(recovery.inspect()).toMatchObject({ state: 'review', reason: 'expired' });
  });

  it('does not mint a replacement request from a stale mounted surface', () => {
    const storage = new MemoryStorage();
    const now = 1_000;
    const a = createTodoCreateRecovery(identity, { storage, now: () => now, randomUUID: () => id });
    const receipt = a.reserve({ title: 'Exactly once' }, null);
    const b = createTodoCreateRecovery(identity, { storage, now: () => now });
    b.confirm(receipt.requestId);
    expect(() => a.reserve(receipt.payload, receipt.requestId)).toThrow(/completed or discarded/u);
    expect(storage.length).toBe(0);
  });

  it('does not let a stale empty surface adopt an existing same-payload receipt', () => {
    const storage = new MemoryStorage();
    const stale = createTodoCreateRecovery(identity, { storage, now: () => 1_000, randomUUID: () => id });
    expect(stale.inspect()).toEqual({ state: 'none' });
    createTodoCreateRecovery(identity, { storage, now: () => 1_000, randomUUID: () => id }).reserve({ title: 'Same words' }, null);
    expect(() => stale.reserve({ title: 'Same words' }, null)).toThrow(/changed in another view/u);
  });

  it('holds a cross-surface attempt lease until the bounded transport settles', () => {
    const storage = new MemoryStorage();
    let now = 1_000;
    const a = createTodoCreateRecovery(identity, { storage, now: () => now, randomUUID: () => id });
    const receipt = a.reserve({ title: 'Still sending' }, null);
    a.beginAttempt(receipt.requestId);
    const b = createTodoCreateRecovery(identity, { storage, now: () => now });
    expect(b.discard(receipt.requestId)).toBe(false);
    expect(() => b.beginAttempt(receipt.requestId)).toThrow(/still being sent/u);
    now += TODO_CREATE_ATTEMPT_LEASE_MS;
    expect(b.discard(receipt.requestId)).toBe(true);
  });

  it('lets only the exact leased attempt clear a proven definitive failure', () => {
    const storage = new MemoryStorage();
    const recovery = createTodoCreateRecovery(identity, { storage, now: () => 1_000, randomUUID: () => id });
    const leased = recovery.beginAttempt(recovery.reserve({ title: 'Rejected safely' }, null).requestId);
    expect(recovery.discard(leased.requestId)).toBe(false);
    recovery.failDefinitive(leased.requestId, leased.leaseId!);
    expect(storage.length).toBe(0);
  });
});
