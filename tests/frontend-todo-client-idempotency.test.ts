import { describe, expect, it, vi } from 'vitest';
import { createTodoClient } from '../apps/frontend/src/adapters/todo-client.js';
import { OfficeRequestError } from '../apps/frontend/src/adapters/office-client.js';

describe('To-Do mutation retries', () => {
  it('reuses a receipt key after an uncertain completion and replaces it after success', async () => {
    const ids: string[] = [];
    let attempt = 0;
    const client = createTodoClient({ request: async <T>(_path: string, init?: RequestInit): Promise<T> => {
      const headers = new Headers(init?.headers);
      ids.push(headers.get('idempotency-key') ?? '');
      attempt += 1;
      if (attempt === 1) throw new OfficeRequestError('Connection lost', 0);
      return { boardRevision: 2 } as T;
    } });
    await expect(client.complete('task-one', 1)).rejects.toMatchObject({ code: 'todo_uncertain' });
    await client.complete('task-one', 1);
    await client.complete('task-one', 1);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/u);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[1]);
  });

  it('never sends an uncertain retry after its receipt window, including a backwards clock', async () => {
    vi.useFakeTimers();
    try {
      const start = Date.UTC(2026, 0, 1);
      vi.setSystemTime(start);
      const request = vi.fn().mockRejectedValue(new OfficeRequestError('Connection lost', 0));
      const client = createTodoClient({ request } as never);
      await expect(client.complete('task-one', 1)).rejects.toMatchObject({ code: 'todo_uncertain' });
      vi.setSystemTime(start + 30 * 24 * 60 * 60 * 1000 - 1);
      await expect(client.complete('task-one', 1)).rejects.toMatchObject({ code: 'todo_uncertain' });
      expect(request).toHaveBeenCalledTimes(2);
      vi.setSystemTime(start + 30 * 24 * 60 * 60 * 1000);
      await expect(client.complete('task-one', 1)).rejects.toMatchObject({ code: 'todo_retry_expired' });
      vi.setSystemTime(start - 1);
      await expect(client.complete('task-one', 1)).rejects.toMatchObject({ code: 'todo_retry_expired' });
      expect(request).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('does not replace an uncertain externally supplied request identity', async () => {
    const request = vi.fn().mockRejectedValue(new OfficeRequestError('Connection lost', 0));
    const client = createTodoClient({ request } as never);
    await expect(client.create('Call', [], 'first-id')).rejects.toMatchObject({ code: 'todo_uncertain' });
    await expect(client.create('Call', [], 'second-id')).rejects.toMatchObject({ code: 'todo_uncertain' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('keeps the same create receipt after the local organisation response fence', async () => {
    const ids: string[] = [];
    let attempts = 0;
    const client = createTodoClient({ request: async <T>(_path: string, init?: RequestInit): Promise<T> => {
      ids.push(new Headers(init?.headers).get('idempotency-key') ?? '');
      attempts += 1;
      if (attempts === 1) throw new OfficeRequestError('The organisation changed after the request.', 409, 'organisation_changed');
      return { task: { id: '11111111-1111-4111-8111-111111111111', title: 'Call', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [], archived: false, revision: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } } as T;
    } } as never);
    await expect(client.create('Call', undefined, '11111111-1111-4111-8111-111111111111')).rejects.toMatchObject({ code: 'todo_uncertain' });
    await client.create('Call', undefined, '11111111-1111-4111-8111-111111111111');
    expect(ids).toEqual(['11111111-1111-4111-8111-111111111111', '11111111-1111-4111-8111-111111111111']);
  });

  it('ages an externally supplied capture identity without resetting it on retry', async () => {
    vi.useFakeTimers();
    try {
      const start = Date.UTC(2026, 0, 1);
      vi.setSystemTime(start);
      const request = vi.fn().mockRejectedValue(new OfficeRequestError('Connection lost', 0));
      const client = createTodoClient({ request } as never);
      await expect(client.create('Call', [], 'first-id')).rejects.toMatchObject({ code: 'todo_uncertain' });
      vi.setSystemTime(start + 29 * 24 * 60 * 60 * 1000);
      await expect(client.create('Call', [], 'first-id')).rejects.toMatchObject({ code: 'todo_uncertain' });
      vi.setSystemTime(start + 30 * 24 * 60 * 60 * 1000);
      await expect(client.create('Call', [], 'first-id')).rejects.toMatchObject({ code: 'todo_retry_expired' });
      expect(request).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('keeps an explicitly expired server receipt fenced on subsequent attempts', async () => {
    const request = vi.fn().mockRejectedValue(new OfficeRequestError('Expired', 409, 'request_expired'));
    const client = createTodoClient({ request } as never);
    await expect(client.complete('task-one', 1)).rejects.toMatchObject({ code: 'todo_retry_expired' });
    await expect(client.complete('task-one', 1)).rejects.toMatchObject({ code: 'todo_retry_expired' });
    expect(request).toHaveBeenCalledTimes(1);
  });
});
