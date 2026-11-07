import { describe, it, expect, vi } from 'vitest';
import { Workspace } from '../apps/gateway/src/workspace.js';
import { privateWorkspace } from '../apps/gateway/src/db.js';
import { database, environment } from './helpers.js';

async function fixture() {
  const f = await environment(); const sql = database();
  const values = new Map<string, unknown>([['epoch', 'current']]);
  let chain: Promise<unknown> = Promise.resolve();
  const storage: any = { ...sql.storage, get: async (key: string) => values.get(key), put: async (key: string, value: unknown) => { values.set(key, value); }, delete: async (key: string) => values.delete(key) };
  storage.transaction = (fn: (tx: any) => Promise<unknown>) => { const next = chain.then(() => fn(storage)); chain = next.catch(() => {}); return next; };
  const files = { put: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
  f.env.FILES = files as any;
  const workspace = new Workspace({ storage } as any, f.env);
  const row = await privateWorkspace(f.env, { userId: 'alice', organisationId: 'org-a', email: 'alice@example.com', name: 'Alice', sessionHash: 'unused' });
  await workspace.initialise(row.id);
  const request = (path: string, body: unknown, epoch = 'current') => workspace.runtimeRequest(new Request(`http://office.internal${path}`, { method: 'POST', body: JSON.stringify(body) }), epoch);
  return { ...f, workspace, values, files, request };
}

describe('workspace lifecycle races', () => {
  it('admits only one simultaneous task and does not let another session release its claim', async () => {
    const { request, values } = await fixture();
    const results = await Promise.all(['a', 'b'].map(sessionId => request('/run/start', { sessionId })));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const winner = (values.get('run') as { sessionId: string }).sessionId;
    await request('/run/end', { sessionId: winner === 'a' ? 'b' : 'a' });
    expect(values.get('run')).toMatchObject({ sessionId: winner });
    await request('/run/end', { sessionId: winner });
    expect(values.has('run')).toBe(false);
  });
  it('removes an R2 upload that completes after its runtime is replaced', async () => {
    const { workspace, values, files } = await fixture();
    let started!: () => void; const uploadStarted = new Promise<void>(resolve => { started = resolve; });
    let finish!: () => void; const upload = new Promise<void>(resolve => { finish = resolve; });
    files.put.mockImplementation(async () => { started(); await upload; });
    const save = workspace.putArtifact('report.txt', new TextEncoder().encode('private report'), 'text/plain', 'generated', 'current');
    const rejection = expect(save).rejects.toThrow('Stale runtime');
    await uploadStarted; values.set('epoch', 'replacement'); finish(); await rejection;
    expect(workspace.listArtifacts()).toEqual([]);
    expect(files.delete).toHaveBeenCalledTimes(1);
  });
  it('keeps a deleted file version deleted when the old runtime retries it', async () => {
    const { workspace, files } = await fixture();
    const bytes = new TextEncoder().encode('private report');
    const file = await workspace.putArtifact('report.txt', bytes, 'text/plain', 'generated', 'current');
    await workspace.deleteArtifact(file.id);
    await expect(workspace.putArtifact('report.txt', bytes, 'text/plain', 'generated', 'current')).rejects.toThrow('deleted');
    expect(workspace.listArtifacts()).toEqual([]);
    expect(files.delete).toHaveBeenCalledTimes(1);
    // An explicit account upload is a new user action and may restore this content.
    await workspace.putArtifact('report.txt', bytes, 'text/plain', 'source');
    expect(workspace.listArtifacts()).toHaveLength(1);
  });
  it('refuses an expired runtime before any model request or task claim', async () => {
    const { request } = await fixture(); const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    expect((await request('/run/start', { sessionId: 'late' }, 'expired')).status).toBe(403);
    expect((await request('/anthropic/v1/messages', {}, 'expired')).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });
});
