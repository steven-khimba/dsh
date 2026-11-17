import { describe, expect, it } from 'vitest';
import { createTodoClient } from '../apps/frontend/src/adapters/todo-client.js';

describe('To-Do recent changes contract', () => {
  it('allows the frontend to read the actual owner response', async () => {
    // Dynamic import keeps the two independently typechecked runtime targets separate.
    const ownerPath = '../apps/gateway/src/todo-proactive.js';
    const owner = await import(ownerPath) as { handleTodoProactiveRequest(request: Request, store: unknown, actor?: { sessionId: string; rootSessionId: string; callId: string; rootCallId: string; turnStartSeq: number }): Promise<Response> };
    const { handleTodoProactiveRequest } = owner;
    const data = new Map<string, string>();
    const store = { todoTransaction<T>(fn: (r: { get(key: string): string | undefined; put(key: string, value: string): void; remove(key: string): void; list(prefix: string): { key: string; value: string }[] }) => T): T {
      return fn({ get: key => data.get(key), put: (key, value) => { data.set(key, value); }, remove: key => { data.delete(key); }, list: prefix => [...data].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) });
    } };
    const requestId = crypto.randomUUID();
    const actor = { sessionId: 'child', rootSessionId: 'root', callId: 'call-1', rootCallId: 'call-1', turnStartSeq: 3 };
    const created = await handleTodoProactiveRequest(new Request('https://office.invalid/todo/proactive', { method: 'POST', body: JSON.stringify({ operation: 'create', requestId, title: 'Call the seller' }) }), store, actor);
    expect(created.status).toBe(201);
    const client = createTodoClient({ request: async <T>(path: string): Promise<T> => {
      const response = await handleTodoProactiveRequest(new Request(`https://office.invalid${path.replace('/api/todo', '/todo')}`), store);
      return await response.json() as T;
    } });
    const changes = await client.recent();
    expect(changes.changes).toEqual([expect.objectContaining({ receiptId: requestId, createdAt: expect.any(String), sessionId: 'child', rootSessionId: 'root' })]);
  });
});
