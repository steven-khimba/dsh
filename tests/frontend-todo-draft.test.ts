import { describe, expect, it, vi } from 'vitest';
import { acquireReservedTodoSession, openReservedTodoSession, todoDraftAccepted, todoReservationLease } from '../packages/hosted-office/src/client/todo-draft.js';

describe('To-Do draft commit', () => {
  it('accepts a freshly applied draft or an identical retry', () => {
    expect(todoDraftAccepted('applied', undefined, 'Prepare this')).toBe(true);
    expect(todoDraftAccepted('preserved', { draft: 'Prepare this', phase: 'plain', attachmentIds: [] }, 'Prepare this')).toBe(true);
  });
  it('refuses an intervening edit, attachment or active submission without changing it', () => {
    expect(todoDraftAccepted('preserved', { draft: 'User edits', phase: 'plain', attachmentIds: [] }, 'Prepare this')).toBe(false);
    expect(todoDraftAccepted('preserved', { draft: 'Prepare this', phase: 'plain', attachmentIds: ['file'] }, 'Prepare this')).toBe(false);
    expect(todoDraftAccepted('preserved', { draft: 'Prepare this', phase: 'sending', attachmentIds: [] }, 'Prepare this')).toBe(false);
    expect(todoDraftAccepted('blocked', undefined, 'Prepare this')).toBe(false);
  });
  it('opens only its reserved session and retires the mapping after success', () => {
    const requests = new Map([['request', { sessionId: 'session' }]]); const open = vi.fn();
    expect(openReservedTodoSession(requests, 'request', 'other', open)).toBe(false);
    expect(open).not.toHaveBeenCalled(); expect(requests.has('request')).toBe(true);
    expect(openReservedTodoSession(requests, 'request', 'session', open)).toBe(true);
    expect(open).toHaveBeenCalledWith('session'); expect(requests.has('request')).toBe(false);
    expect(openReservedTodoSession(requests, 'request', 'session', open)).toBe(false);
    expect(open).toHaveBeenCalledOnce();
  });
  it('retains the reservation when opening throws so it can be recovered', () => {
    const release = vi.fn();
    const requests = new Map([['request', { sessionId: 'session', release }]]);
    expect(() => openReservedTodoSession(requests, 'request', 'session', () => { throw new Error('not ready'); })).toThrow('not ready');
    expect(requests.has('request')).toBe(true); expect(release).not.toHaveBeenCalled();
    expect(openReservedTodoSession(requests, 'request', 'session', () => {})).toBe(true);
    expect(release).toHaveBeenCalledOnce();
  });
  it('expires an idle reservation, refreshes on activity and cancels on release', () => {
    vi.useFakeTimers();
    try {
      const release = vi.fn();
      const lease = todoReservationLease(release, 100);
      lease.refresh(); vi.advanceTimersByTime(80); lease.refresh(); vi.advanceTimersByTime(99);
      expect(release).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1); expect(release).toHaveBeenCalledOnce();
      lease.refresh(); lease.cancel(); vi.advanceTimersByTime(100); expect(release).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it('does not mark a reservation durable when discovery fails before creation', async () => {
    const markDurable = vi.fn(); const create = vi.fn(); const retain = vi.fn();
    await expect(acquireReservedTodoSession({
      sessionId: 'session', exists: () => false, refresh: () => Promise.reject(new Error('offline')),
      create, retain, checkpoint: () => undefined, markDurable,
    })).rejects.toThrow('offline');
    expect(markDurable).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled(); expect(retain).not.toHaveBeenCalled();
  });
  it('marks creation ambiguous before dispatch and releases a failed retained generation', async () => {
    const order: string[] = []; const release = vi.fn(); let exists = false;
    const markDurable = vi.fn(() => { order.push('durable'); });
    const create = vi.fn(async () => { order.push('create'); exists = true; return 'session'; });
    const retain = vi.fn(() => ({ ready: Promise.reject(new Error('open failed')), release }));
    await expect(acquireReservedTodoSession({
      sessionId: 'session', exists: () => exists, refresh: async () => { order.push('refresh'); },
      create, retain, checkpoint: () => undefined, markDurable,
    })).rejects.toThrow('open failed');
    expect(order).toEqual(['refresh', 'durable', 'create']);
    expect(markDurable).toHaveBeenCalledBefore(create); expect(release).toHaveBeenCalledOnce();
  });
  it('treats a rejected create acknowledgement as possibly durable', async () => {
    const order: string[] = []; const retain = vi.fn();
    const markDurable = vi.fn(() => { order.push('durable'); });
    const create = vi.fn(async () => { order.push('create'); throw new Error('acknowledgement lost'); });
    await expect(acquireReservedTodoSession({
      sessionId: 'session', exists: () => false, refresh: async () => undefined,
      create, retain, checkpoint: () => undefined, markDurable,
    })).rejects.toThrow('acknowledgement lost');
    expect(order).toEqual(['durable', 'create']); expect(retain).not.toHaveBeenCalled();
  });
  it('reuses an exact durable session without creating another one', async () => {
    const release = vi.fn(); const create = vi.fn(); const refresh = vi.fn(); const markDurable = vi.fn();
    const reference = await acquireReservedTodoSession({
      sessionId: 'session', exists: () => true, refresh, create,
      retain: () => ({ ready: Promise.resolve(), release }), checkpoint: () => undefined, markDurable,
    });
    expect(markDurable).toHaveBeenCalledOnce(); expect(refresh).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled();
    reference.release(); expect(release).toHaveBeenCalledOnce();
  });
});
