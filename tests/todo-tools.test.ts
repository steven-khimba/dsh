import { describe, expect, it, vi } from 'vitest';
import { todoTools } from '../packages/hosted-office/src/todo-tools.js';

const byName = (name: string, request: any) => {
  const tool = todoTools(request).find(candidate => candidate.name === name);
  if (!tool) throw new Error(`Missing ${name}`);
  return tool as any;
};
const execution = { agent: { id: 'child-session' }, signal: new AbortController().signal } as any;

describe('personal To-Do agent tools', () => {
  it('passes the trusted agent identity and the revision to the shared owner', async () => {
    const request = vi.fn().mockResolvedValue({ item: { id: 'item-1', revision: 3 } });
    await byName('todo_update', request).execute({ task_id: 'item-1', expected_revision: 2, request_id: 'operation-id', status: 'done' }, execution);
    expect(request).toHaveBeenCalledWith('/todo/tasks/item-1', expect.objectContaining({ method: 'PATCH', sessionId: 'child-session', requestId: 'operation-id', body: { expectedRevision: 2, status: 'done' } }));
  });
  it('rejects calls with no live agent identity', async () => {
    const request = vi.fn();
    await expect(byName('todo_list', request).execute({}, { signal: execution.signal })).rejects.toThrow('live private conversation');
    expect(request).not.toHaveBeenCalled();
  });
  it('passes a stable create request ID to the transport', async () => {
    const request = vi.fn().mockResolvedValue({ task: { id: 'task-1' } });
    await byName('todo_create', request).execute({ title: 'Call seller', request_id: 'operation-id' }, execution);
    expect(request).toHaveBeenCalledWith('/todo/tasks', expect.objectContaining({ requestId: 'operation-id', sessionId: 'child-session', body: { title: 'Call seller' } }));
  });
  it('links the server-derived current conversation without a model-provided session ID', async () => {
    const request = vi.fn().mockResolvedValue({ task: { id: 'task-1' } });
    await byName('todo_link_conversation', request).execute({ task_id: 'task-1', expected_revision: 2, request_id: 'operation-id' }, execution);
    expect(request).toHaveBeenCalledWith('/todo/tasks/task-1/current-conversation', expect.objectContaining({ sessionId: 'child-session', body: { requestId: 'operation-id', expectedRevision: 2 } }));
  });
});
