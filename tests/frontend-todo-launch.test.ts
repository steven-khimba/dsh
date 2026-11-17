import { describe, expect, it, vi } from 'vitest';
import { createTodoLaunchReceipts, requireSettledSourceReads, reserveTodoLaunch, todoConversationPrompt, todoPromptFingerprint, TodoLaunchReviewRequired, TODO_LAUNCH_RETRY_WINDOW_MS } from '../apps/frontend/src/adapters/todo-launch-receipts.js';
import { OfficeRequestError } from '../apps/frontend/src/adapters/office-client.js';
import type { TodoSource, TodoTask } from '../apps/frontend/src/adapters/todo-client.js';

const task: TodoTask = { id: 'task-1', title: 'Follow up', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [], archived: false, revision: 1, createdAt: 'now', updatedAt: 'now' };

describe('To-Do conversation context', () => {
  it('includes parent identities for each authorised linked type and excludes unavailable references', () => {
    const types = ['property', 'person', 'email', 'calendar', 'file', 'message', 'marketing', 'enquiry', 'crm_task'];
    const sources: TodoSource[] = types.map(type => ({ type, id: `${type}-id`, parentId: `${type}-parent` }));
    const prompt = todoConversationPrompt(task, sources, 1);
    for (const type of types) expect(prompt).toContain(JSON.stringify({ type, id: `${type}-id`, parentId: `${type}-parent` }));
    expect(prompt).toContain('1 linked item is unavailable');
    expect(prompt).not.toContain('withdrawn-id');
  });
  it('does not mistake temporary source failures for unavailable links', () => {
    expect(() => requireSettledSourceReads([{ status: 'rejected', reason: new OfficeRequestError('unavailable', 503) }])).toThrow('unavailable');
    expect(() => requireSettledSourceReads([{ status: 'rejected', reason: new TypeError('network') }])).toThrow('network');
    expect(() => requireSettledSourceReads([{ status: 'rejected', reason: new OfficeRequestError('revoked', 403) }])).not.toThrow();
  });

  it('retries an unchanged draft but reserves a fresh session when access, content or property changes', async () => {
    const values = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } });
    try {
      const receipts = createTodoLaunchReceipts('user', 'org');
      const before = todoConversationPrompt(task, [{ type: 'property', id: 'old-property' }], 0);
      const oldHash = await todoPromptFingerprint(before);
      const first = reserveTodoLaunch(receipts, task.id, 1, oldHash, 'old-property');
      expect(reserveTodoLaunch(receipts, task.id, 1, oldHash, 'old-property').sessionId).toBe(first.sessionId);
      const after = todoConversationPrompt(task, [], 1);
      const drafts = new Map([[first.sessionId, 'User-edited draft']]);
      const abandon = vi.fn();
      const replacement = reserveTodoLaunch(receipts, task.id, 2, await todoPromptFingerprint(after), undefined, abandon);
      expect(replacement.sessionId).not.toBe(first.sessionId);
      expect(abandon).toHaveBeenCalledWith(expect.objectContaining({ requestId: first.requestId, sessionId: first.sessionId }));
      expect(drafts.get(first.sessionId)).toBe('User-edited draft');
      expect(after).not.toContain('old-property');
      receipts.remove(task.id);
      expect(reserveTodoLaunch(receipts, task.id, 3, oldHash, 'old-property').sessionId).not.toBe(first.sessionId);
    } finally { vi.unstubAllGlobals(); }
  });
  it('never silently replaces expired, future-dated, or corrupt launch receipts, including cached ones', () => {
    const values = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const receipts = createTodoLaunchReceipts('user', 'org');
      const first = reserveTodoLaunch(receipts, task.id, 1, 'a'.repeat(64));
      vi.advanceTimersByTime(24 * 60 * 60 * 1000);
      expect(receipts.get(task.id)).toMatchObject({ requestId: first.requestId, sessionId: first.sessionId });
      vi.setSystemTime(Date.now() - 1000);
      expect(() => receipts.get(task.id)).toThrow(TodoLaunchReviewRequired);
      expect(() => createTodoLaunchReceipts('user', 'org').get(task.id)).toThrow(TodoLaunchReviewRequired);
      vi.setSystemTime(first.savedAt);
      vi.advanceTimersByTime(TODO_LAUNCH_RETRY_WINDOW_MS - 1);
      expect(receipts.get(task.id)).toMatchObject({ requestId: first.requestId, sessionId: first.sessionId });
      vi.advanceTimersByTime(1);
      expect(() => reserveTodoLaunch(receipts, task.id, 1, 'a'.repeat(64))).toThrow(TodoLaunchReviewRequired);
      expect(() => createTodoLaunchReceipts('user', 'org').get(task.id)).toThrow(TodoLaunchReviewRequired);
      expect(createTodoLaunchReceipts('user', 'org').recoveryIdentity(task.id)).toEqual({ requestId: first.requestId, sessionId: first.sessionId });
      expect(createTodoLaunchReceipts('other', 'org').get(task.id)).toBeUndefined();
      vi.setSystemTime(first.savedAt - 1);
      expect(() => receipts.get(task.id)).toThrow(TodoLaunchReviewRequired);
      values.set('dsh.todo.launch.user.org.corrupt', '{');
      expect(() => createTodoLaunchReceipts('user', 'org').get('corrupt')).toThrow(TodoLaunchReviewRequired);
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });
  it('refuses to start a new launch if recovery information cannot be saved', () => {
    vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => { throw new Error('blocked'); }, removeItem: () => {} });
    try { expect(() => reserveTodoLaunch(createTodoLaunchReceipts('user', 'org'), task.id, 1, 'a'.repeat(64))).toThrow('cannot save its recovery information'); }
    finally { vi.unstubAllGlobals(); }
  });
  it('requires review rather than replacing a possibly linked session when context changes', () => {
    const values = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } });
    try {
      const receipts = createTodoLaunchReceipts('user', 'org');
      const first = reserveTodoLaunch(receipts, task.id, 1, 'a'.repeat(64));
      receipts.put(task.id, { ...first, linkAttempted: true });
      const abandon = vi.fn();
      expect(() => reserveTodoLaunch(receipts, task.id, 2, 'b'.repeat(64), undefined, abandon)).toThrow(TodoLaunchReviewRequired);
      expect(abandon).not.toHaveBeenCalled();
      expect(receipts.get(task.id)).toMatchObject({ requestId: first.requestId, sessionId: first.sessionId, linkAttempted: true });
      expect(reserveTodoLaunch(receipts, task.id, 2, 'a'.repeat(64)).requestId).toBe(first.requestId);
    } finally { vi.unstubAllGlobals(); }
  });
  it('treats legacy receipts without an attempt marker as potentially linked', () => {
    const values = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } });
    try {
      const receipts = createTodoLaunchReceipts('user', 'org');
      const first = reserveTodoLaunch(receipts, task.id, 1, 'a'.repeat(64));
      const { linkAttempted: _linkAttempted, ...legacy } = first;
      values.set(`dsh.todo.launch.user.org.${task.id}`, JSON.stringify(legacy));
      const afterReload = createTodoLaunchReceipts('user', 'org');
      expect(afterReload.get(task.id)?.linkAttempted).toBe(true);
      expect(() => reserveTodoLaunch(afterReload, task.id, 2, 'b'.repeat(64))).toThrow(TodoLaunchReviewRequired);
    } finally { vi.unstubAllGlobals(); }
  });
  it('budgets long notes and checklists without truncating source JSON or hiding omitted references', () => {
    const sources = Array.from({ length: 20 }, (_, index) => ({ type: 'file', id: `${String(index)}${'x'.repeat(511)}`, parentId: 'y'.repeat(512) }));
    const longTask: TodoTask = { ...task, title: 't'.repeat(200), notes: 'n'.repeat(10000), checklist: Array.from({ length: 100 }, (_, index) => ({ id: String(index), title: 'c'.repeat(300), done: false })) };
    const prompt = todoConversationPrompt(longTask, sources, 0);
    expect(prompt.length).toBeLessThanOrEqual(4000);
    const referenceLines = prompt.split('\n').filter(line => line.startsWith('- {'));
    expect(referenceLines.length).toBeGreaterThan(0);
    for (const line of referenceLines) expect(sources).toContainEqual(JSON.parse(line.slice(2)));
    expect(prompt).toMatch(/\[\d+ linked items were omitted\./u);
    expect(prompt).toContain('[Notes truncated.');
    expect(prompt).toMatch(/\[\d+ checklist items were omitted\./u);
  });
});
