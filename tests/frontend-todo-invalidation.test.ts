import { describe, expect, it, vi } from 'vitest';
import { createTodoClient } from '../apps/frontend/src/adapters/todo-client.js';
import { installTodoInvalidationForwarder, receiveTodoInvalidation, subscribeTodoInvalidation } from '../apps/frontend/src/adapters/todo-invalidation.js';

describe('To-Do invalidation', () => {
  it('forwards successful changes, never failed changes, and does not relay incoming invalidations', async () => {
    const local = vi.fn();
    const forward = vi.fn();
    const stop = subscribeTodoInvalidation(local);
    const disconnect = installTodoInvalidationForwarder(forward);
    try {
      const task = { id: '1', title: 'Call', notes: '', dueDate: null, priority: 'normal', status: 'todo', checklist: [], sources: [], conversations: [], archived: false, revision: 1, createdAt: 'now', updatedAt: 'now' };
      const request = vi.fn().mockResolvedValueOnce({ task }).mockRejectedValueOnce(new Error('unavailable'));
      const client = createTodoClient({ request } as never);
      await client.create('Call', undefined, 'c96a2bec-2f85-4219-bbd2-8be28932300c');
      expect(request.mock.calls[0]![1].headers['idempotency-key']).toBe('c96a2bec-2f85-4219-bbd2-8be28932300c');
      expect(local).toHaveBeenCalledTimes(1);
      expect(forward).toHaveBeenCalledTimes(1);
      await expect(client.create('Call')).rejects.toThrow('Could not confirm the change');
      expect(forward).toHaveBeenCalledTimes(1);
      receiveTodoInvalidation();
      expect(local).toHaveBeenCalledTimes(2);
      expect(forward).toHaveBeenCalledTimes(1);
    } finally { stop(); disconnect(); }
  });
});
