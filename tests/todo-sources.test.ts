import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../apps/gateway/src/types.js';
import type { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';

vi.mock('../apps/gateway/src/crm-access.js', () => ({ getCrmAccess: vi.fn() }));
vi.mock('../apps/gateway/src/crm-property-store.js', () => ({ crmPropertyGet: vi.fn() }));
import { getCrmAccess } from '../apps/gateway/src/crm-access.js';
import { validateTodoSources } from '../apps/gateway/src/todo-sources.js';
import { resolveTodoWorkspaceSource } from '../apps/gateway/src/todo-workspace-sources.js';

const actor = { userId: 'user-1', organisationId: 'agency-1' };
const access = vi.mocked(getCrmAccess);
const env = (fetch: (request: Request) => Promise<Response>) => ({ CRM: { fetch } }) as unknown as Env;
const denyWorkspace = async () => false;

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
    const owner = {
      calendarRequest: async () => Response.json({ event: { id: 'event-1', calendarId: 'calendar-1' } }),
      artifact: async () => new Response(null, { status: 404 }),
      store: { readEvents: (_id: string, offset: number) => [{ seq: offset, type: offset === 3 ? 'tool/result' : 'user/message' }] } as unknown as WorkspaceStore,
    };
    await expect(resolveTodoWorkspaceSource({ type: 'calendar', id: 'event-1', parentId: 'calendar-1' }, owner)).resolves.toBe(true);
    await expect(resolveTodoWorkspaceSource({ type: 'calendar', id: 'event-1', parentId: 'other' }, owner)).resolves.toBe(false);
    await expect(resolveTodoWorkspaceSource({ type: 'message', id: '2', parentId: 'session-1' }, owner)).resolves.toBe(true);
    await expect(resolveTodoWorkspaceSource({ type: 'message', id: '3', parentId: 'session-1' }, owner)).resolves.toBe(false);
    await expect(resolveTodoWorkspaceSource({ type: 'message', id: '-1', parentId: 'session-1' }, owner)).resolves.toBe(false);
  });
});
