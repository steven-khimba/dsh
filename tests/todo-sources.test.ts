import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../apps/gateway/src/types.js';
import { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';
import { database } from './helpers.js';

vi.mock('../apps/gateway/src/crm-access.js', () => ({ getCrmAccess: vi.fn() }));
vi.mock('../apps/gateway/src/crm-property-store.js', () => ({ crmPropertyGet: vi.fn() }));
import { getCrmAccess } from '../apps/gateway/src/crm-access.js';
import { validateTodoSources } from '../apps/gateway/src/todo-sources.js';
import { resolveTodoWorkspaceSource } from '../apps/gateway/src/todo-workspace-sources.js';

const actor = { userId: 'user-1', organisationId: 'agency-1' };
const access = vi.mocked(getCrmAccess);
const env = (fetch: (request: Request) => Promise<Response>) => ({ CRM: { fetch } }) as unknown as Env;
const denyWorkspace = async () => false;

function messageStore(events: unknown[]) {
  const store = new WorkspaceStore(database().storage as unknown as ConstructorParameters<typeof WorkspaceStore>[0]);
  store.createSession({ header: { id: 'session-1' } });
  store.append('session-1', events);
  return store;
}

beforeEach(() => { vi.clearAllMocks(); access.mockResolvedValue({ crmScope: 'full', crmPeopleEnabled: true }); });

describe('To-Do source ownership', () => {
  it('validates a CRM task against both its exact property and owner response', async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(request.headers.get('x-crm-agency-id')).toBe(actor.organisationId);
      expect(await request.json()).toEqual({ input: { propertyId: 'property-1', targets: [{ kind: 'task', id: 'task-1' }] } });
      return Response.json({ result: { propertyId: 'property-1', authorised: [{ kind: 'task', id: 'task-1' }] } });
    });
    await expect(validateTodoSources(env(fetch), actor, [{ type: 'crm_task', id: 'task-1', parentId: 'property-1' }], denyWorkspace)).resolves.toBeUndefined();
    await expect(validateTodoSources(env(async () => Response.json({ result: { propertyId: 'other', authorised: [{ kind: 'task', id: 'task-1' }] } })), actor, [{ type: 'crm_task', id: 'task-1', parentId: 'property-1' }], denyWorkspace)).rejects.toThrow();
  });
  it('fails closed when People access is revoked or the source is unsupported', async () => {
    access.mockResolvedValue({ crmScope: 'full', crmPeopleEnabled: false });
    const fetch = vi.fn(async () => Response.json({ result: { record: { id: 'person-1' } } }));
    await expect(validateTodoSources(env(fetch), actor, [{ type: 'person', id: 'person-1' }], denyWorkspace)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    await expect(validateTodoSources(env(fetch), actor, [{ type: 'email', id: 'unsupported' }], denyWorkspace)).rejects.toThrow();
  });
  it('checks calendar owner, and exact sequence within an existing private conversation', async () => {
    const store = messageStore(Array.from({ length: 4 }, (_, seq) => ({
      seq, type: seq === 3 ? 'tool/result' : 'user/message', surfaceOp: 'append',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello' }] },
    })));
    const owner = {
      calendarRequest: async () => Response.json({ event: { id: 'event-1', calendarId: 'calendar-1' } }),
      artifact: async () => new Response(null, { status: 404 }),
      store,
    };
    await expect(resolveTodoWorkspaceSource({ type: 'calendar', id: 'event-1', parentId: 'calendar-1' }, owner)).resolves.toBe(true);
    await expect(resolveTodoWorkspaceSource({ type: 'calendar', id: 'event-1', parentId: 'other' }, owner)).resolves.toBe(false);
    await expect(resolveTodoWorkspaceSource({ type: 'message', id: '2', parentId: 'session-1' }, owner)).resolves.toBe(true);
    await expect(resolveTodoWorkspaceSource({ type: 'message', id: '3', parentId: 'session-1' }, owner)).resolves.toBe(false);
    await expect(resolveTodoWorkspaceSource({ type: 'message', id: '2', parentId: 'missing-session' }, owner)).resolves.toBe(false);
    await expect(resolveTodoWorkspaceSource({ type: 'message', id: '-1', parentId: 'session-1' }, owner)).resolves.toBe(false);
  });
  it('only accepts append-surface human and assistant text messages', async () => {
    const cases: unknown[] = [
      { seq: 0, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Please call' }] } },
      { seq: 1, type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'I will call' }] } } },
      { seq: 2, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'inject' }, content: [{ type: 'text', text: 'Secret injection' }] } },
      { seq: 3, type: 'user/message', surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Replacement' }] } },
      { seq: 4, type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'tool-call', text: 'Hidden' }] } } },
      { seq: 5, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Missing surface op' }] } },
    ];
    const owner = {
      calendarRequest: async () => new Response(null, { status: 404 }), artifact: async () => new Response(null, { status: 404 }),
      store: messageStore(cases),
    };
    await expect(resolveTodoWorkspaceSource({ type: 'message', id: '1', parentId: 'session-1' }, owner)).resolves.toBe(true);
    for (const seq of [0, 2, 3, 4, 5]) await expect(resolveTodoWorkspaceSource({ type: 'message', id: String(seq), parentId: 'session-1' }, owner)).resolves.toBe(false);
  });
});
