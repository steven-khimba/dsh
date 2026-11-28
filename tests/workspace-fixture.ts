import { vi } from 'vitest';
import { privateWorkspace } from '../apps/gateway/src/db.js';
import { Workspace } from '../apps/gateway/src/workspace.js';
import { database, environment, withSerialTransactions } from './helpers.js';

interface WorkspaceFixtureOptions {
  initialise?: boolean;
  runtimeMocks?: boolean;
}

export async function createWorkspaceFixture({
  initialise = true,
  runtimeMocks = true,
}: WorkspaceFixtureOptions = {}) {
  const fixture = await environment();
  const sql = database();
  const values = new Map<string, unknown>([['epoch', 'current']]);
  let alarm: number | null = null;
  const storage = withSerialTransactions({
    ...sql.storage,
    get: async (key: string | string[]) => typeof key === 'string' ? values.get(key)
      : new Map(key.filter(name => values.has(name)).map(name => [name, values.get(name)])),
    put: async (key: string, value: unknown) => { values.set(key, value); },
    delete: async (key: string) => values.delete(key),
    list: async ({ prefix = '', limit }: { prefix?: string; limit?: number } = {}) => new Map(
      [...values].filter(([key]) => key.startsWith(prefix)).slice(0, limit),
    ),
    ...(runtimeMocks ? {
      getAlarm: vi.fn(async () => alarm),
      setAlarm: vi.fn(async (at: number) => { alarm = at; }),
      deleteAlarm: vi.fn(async () => { alarm = null; }),
      sync: vi.fn(async () => {}),
    } : {}),
  });
  const files = runtimeMocks
    ? { put: vi.fn(async () => {}), delete: vi.fn(async () => {}) }
    : { put: vi.fn(), delete: vi.fn() };
  fixture.env.FILES = files as any;
  const container = { running: false };
  const workspace = new Workspace({
    storage,
    ...(runtimeMocks ? { container } : {}),
  } as any, fixture.env);
  const row = await privateWorkspace(fixture.env, { userId: 'alice', organisationId: 'org-a' });
  if (initialise) await workspace.initialise(row.id);
  return { ...fixture, workspace, values, files, row, container };
}
