import { describe, it, expect, vi } from 'vitest';
import { Workspace } from '../apps/gateway/src/workspace.js';
import { nextScheduleWakeAt } from '../apps/gateway/src/workspace-schedule.js';
import { privateWorkspace } from '../apps/gateway/src/db.js';
import { hash } from '../apps/gateway/src/security.js';
import { database, environment } from './helpers.js';

async function fixture(initialise = true) {
  const f = await environment(); const sql = database();
  const values = new Map<string, unknown>([['epoch', 'current']]);
  let chain: Promise<unknown> = Promise.resolve();
  const storage: any = { ...sql.storage, get: async (key: string) => values.get(key), put: async (key: string, value: unknown) => { values.set(key, value); }, delete: async (key: string) => values.delete(key), setAlarm: vi.fn(async () => {}), deleteAlarm: vi.fn(async () => {}), sync: vi.fn(async () => {}) };
  storage.transaction = (fn: (tx: any) => Promise<unknown>) => { const next = chain.then(() => fn(storage)); chain = next.catch(() => {}); return next; };
  const files = { put: vi.fn(async () => {}), delete: vi.fn(async () => {}) };
  f.env.FILES = files as any;
  const container = { running: false };
  const workspace = new Workspace({ storage, container } as any, f.env);
  const row = await privateWorkspace(f.env, { userId: 'alice', organisationId: 'org-a', email: 'alice@example.com', name: 'Alice', sessionHash: 'unused' });
  if (initialise) await workspace.initialise(row.id);
  const request = (path: string, body: unknown, epoch = 'current') => workspace.runtimeRequest(new Request(`http://office.internal${path}`, { method: 'POST', body: JSON.stringify(body) }), epoch);
  return { ...f, workspace, values, files, request, row, container };
}

describe('workspace lifecycle races', () => {
  it('serves fictional plugin mail only to the current authorised runtime', async () => {
    const { workspace, db } = await fixture();
    const request = () => new Request('http://office.internal/email-demo/v0/inboxes/inbox%40estate-demo.example.com/messages');
    expect((await workspace.runtimeRequest(request(), 'stale')).status).toBe(403);
    const response = await workspace.runtimeRequest(request(), 'current');
    expect(response.status).toBe(200);
    expect((await response.json() as any).messages).toHaveLength(12);
    db.raw.exec("UPDATE memberships SET status='inactive' WHERE user_id='alice'");
    await expect(workspace.runtimeRequest(request(), 'current')).rejects.toThrow();
  });
  it('shows recently active chats and their saved presented files without starting the workspace', async () => {
    const { workspace, request } = await fixture();
    await request('/sessions', { header: { id: 'first', createdAt: 1000 } });
    await request('/sessions', { header: { id: 'second', createdAt: 2000 } });
    const file = await workspace.putArtifact('output/report.pdf', new TextEncoder().encode('report'), 'application/pdf', 'generated', 'current');
    await request('/sessions/first/append', [
      { seq: 0, time: 3000, type: 'session/title', data: { title: 'Prepare report' } },
      { seq: 1, time: 4000, type: 'deliverables/presented', data: { files: [{ path: '/workspace/output/report.pdf' }] } },
    ]);
    const launch = vi.spyOn(workspace, 'launch');
    expect(await workspace.todayWork()).toEqual([
      { id: 'first', title: 'Prepare report', updatedAt: 4000, files: [{ id: file.id, filename: 'output/report.pdf' }] },
      { id: 'second', title: 'Untitled chat', updatedAt: 2000, files: [] },
    ]);
    expect(launch).not.toHaveBeenCalled();
  });

  it('finds the earliest active native schedule occurrence', () => {
    expect(nextScheduleWakeAt({ tables: { tasks: {
      paused: { status: 'paused', record: { scheduledAt: '2026-01-01T00:00:00.000Z' } },
      later: { status: 'active', record: { scheduledAt: '2099-02-01T00:00:00.000Z' } },
      missingStatus: { record: { scheduledAt: '2099-01-01T00:00:00.000Z' } },
      invalid: { status: 'active', record: { scheduledAt: 'not-a-date' } },
    } } })).toBe(Date.parse('2099-02-01T00:00:00.000Z'));
    expect(nextScheduleWakeAt({ tables: { tasks: {} } })).toBeUndefined();
  });
  it('arms, advances and removes the durable wake-up with schedule mutations', async () => {
    const { workspace, request } = await fixture();
    await request('/units/open', { name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    const first = new Date(Date.now() + 120_000).toISOString();
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'one', value: { status: 'active', record: { scheduledAt: first } } });
    expect(await workspace.listSchedules('wakeScheduledTask')).toHaveLength(1);
    expect((await workspace.listSchedules('wakeScheduledTask'))[0]!.time * 1000).toBeGreaterThanOrEqual(Date.parse(first) - 1000);

    const second = new Date(Date.now() + 240_000).toISOString();
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'one', value: { status: 'active', record: { scheduledAt: second } } });
    expect(await workspace.listSchedules('wakeScheduledTask')).toHaveLength(1);
    expect((await workspace.listSchedules('wakeScheduledTask'))[0]!.time * 1000).toBeGreaterThanOrEqual(Date.parse(second) - 1000);

    await Promise.all([
      request('/units/schedule', { op: 'put', table: 'tasks', key: 'two', value: { status: 'active', record: { scheduledAt: first } } }),
      request('/units/schedule', { op: 'put', table: 'tasks', key: 'three', value: { status: 'active', record: { scheduledAt: second } } }),
    ]);
    expect(await workspace.listSchedules('wakeScheduledTask')).toHaveLength(1);

    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'one', value: { status: 'paused', record: { scheduledAt: second } } });
    await request('/units/schedule', { op: 'delete', table: 'tasks', keys: ['two', 'three'] });
    expect(await workspace.listSchedules('wakeScheduledTask')).toEqual([]);
  });
  it('starts an authorised workspace for an overdue schedule and leaves a retry watchdog', async () => {
    const { workspace, request } = await fixture();
    await request('/units/open', { name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'due', value: { status: 'active', record: { scheduledAt: '2026-01-01T00:00:00.000Z' } } });
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    await workspace.wakeScheduledTask();
    expect(launch).toHaveBeenCalledTimes(1);
    const watchdog = await workspace.listSchedules('wakeScheduledTask');
    expect(watchdog).toHaveLength(1);
    expect(watchdog[0]!.time * 1000).toBeGreaterThanOrEqual(Date.now() + 58_000);
  });
  it('does not start the Container when a stale alarm sees only a future task', async () => {
    const { workspace, request } = await fixture();
    await request('/units/open', { name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    const scheduledAt = new Date(Date.now() + 120_000).toISOString();
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'future', value: { status: 'active', record: { scheduledAt } } });
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    await workspace.wakeScheduledTask({ scheduledAt: '2026-01-01T00:00:00.000Z' });
    expect(launch).not.toHaveBeenCalled();
    const wake = await workspace.listSchedules('wakeScheduledTask');
    expect(wake).toHaveLength(1);
    expect(wake[0]!.time * 1000).toBeGreaterThanOrEqual(Date.parse(scheduledAt) - 1000);
  });
  it('drops a due wake-up after workspace access is revoked', async () => {
    const { workspace, request, db } = await fixture();
    await request('/units/open', { name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'due', value: { status: 'active', record: { scheduledAt: '2026-01-01T00:00:00.000Z' } } });
    db.raw.prepare("UPDATE memberships SET status='inactive' WHERE organisation_id='org-a' AND user_id='alice'").run();
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();
    await workspace.wakeScheduledTask();
    expect(launch).not.toHaveBeenCalled();
    expect(await workspace.listSchedules('wakeScheduledTask')).toEqual([]);
  });
  it('retries a due wake-up after a transient workspace lookup failure', async () => {
    const { workspace, request, env } = await fixture();
    await request('/units/open', { name: 'schedule', version: 2, tables: ['tasks'], hasGlobal: false });
    await request('/units/schedule', { op: 'put', table: 'tasks', key: 'due', value: { status: 'active', record: { scheduledAt: '2026-01-01T00:00:00.000Z' } } });
    const originalPrepare = env.DB.prepare.bind(env.DB);
    let failLookup = true;
    env.DB.prepare = ((query: string) => {
      const statement = originalPrepare(query);
      if (!query.startsWith('SELECT w.* FROM workspaces')) return statement;
      return { bind: (...values: unknown[]) => {
        const bound = statement.bind(...values);
        return { ...bound, first: async () => {
          if (failLookup) { failLookup = false; throw new Error('D1 temporarily unavailable'); }
          return bound.first();
        } };
      } };
    }) as typeof env.DB.prepare;
    const launch = vi.spyOn(workspace, 'launch').mockResolvedValue();

    await workspace.wakeScheduledTask();

    expect(launch).not.toHaveBeenCalled();
    const retry = await workspace.listSchedules('wakeScheduledTask');
    expect(retry).toHaveLength(1);
    expect(retry[0]!.time * 1000).toBeGreaterThanOrEqual(Date.now() + 58_000);
  });
  it('registers and selects the named office outbound handler through the SDK registry', async () => {
    const { workspace } = await fixture();
    const params = { workspaceId: 'a'.repeat(32), epoch: 'e'.repeat(20) };
    await workspace.setOutboundByHost('office.internal', 'office', params);
    const selected = (workspace as any).selectedOutboundByHost('office.internal');
    expect(selected).toMatchObject({ method: 'office', params });
    expect(selected?.handler).toBeTypeOf('function');
  });
  it('routes the authenticated Estate Agents surface through the workspace boundary', async () => {
    const { workspace } = await fixture();
    const response = await workspace.runtimeRequest(new Request('http://office.internal/estate-agents/properties'), 'current');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'Estate Agents is not enabled for this agency. Enable it in Properties before creating a brochure.',
      code: 'estate_not_enabled',
      actionUrl: 'https://office.example.com/#properties',
    });
  });
  it('refuses direct Durable Object fetches without a live gateway session hash', async () => {
    const { workspace } = await fixture();
    expect((await workspace.fetch(new Request('https://workspace.internal/'))).status).toBe(401);
    expect((await workspace.fetch(new Request('https://workspace.internal/', { headers: { 'x-office-session-hash': 'spoofed' } }))).status).toBe(401);
    expect((await workspace.fetch(new Request('https://workspace.internal/', { headers: { 'x-office-session-hash': 'x'.repeat(43) } }))).status).toBe(401);
  });
  it('binds a live browser transport to its workspace grant, current organisation and active membership', async () => {
    const { workspace, row, db } = await fixture();
    const sessionHash = await hash('alice'); const workspaceGrantHash = await hash('workspace-browser-grant');
    db.raw.prepare('INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,NULL)')
      .run(workspaceGrantHash, row.id, sessionHash, Math.floor(Date.now() / 1000) + 3600);
    vi.spyOn(workspace, 'launch').mockResolvedValue();
    const forward = vi.fn().mockResolvedValue(new Response('native'));
    Object.assign(workspace, { containerFetch: forward });
    const proxy = () => workspace.proxy(new Request('https://workspace.example.com/'), sessionHash, workspaceGrantHash);

    expect((await proxy()).status).toBe(200);
    db.raw.prepare("UPDATE sessions SET organisation_id='org-b' WHERE token_hash=?").run(sessionHash);
    expect((await proxy()).status).toBe(401);
    db.raw.prepare("UPDATE sessions SET organisation_id='org-a' WHERE token_hash=?").run(sessionHash);
    db.raw.prepare("UPDATE memberships SET status='inactive' WHERE organisation_id='org-a' AND user_id='alice'").run();
    expect((await proxy()).status).toBe(401);
    db.raw.prepare("UPDATE memberships SET status='active' WHERE organisation_id='org-a' AND user_id='alice'").run();
    db.raw.prepare('DELETE FROM workspace_sessions WHERE token_hash=?').run(workspaceGrantHash);
    expect((await proxy()).status).toBe(401);
    expect(forward).toHaveBeenCalledTimes(1);
  });
  it('does not publish a Container response when browser authority changes during forwarding', async () => {
    const { workspace, row, db } = await fixture();
    const sessionHash = await hash('alice'); const workspaceGrantHash = await hash('workspace-browser-grant');
    db.raw.prepare('INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,NULL)')
      .run(workspaceGrantHash, row.id, sessionHash, Math.floor(Date.now() / 1000) + 3600);
    vi.spyOn(workspace, 'launch').mockResolvedValue();
    const forward = vi.fn(async () => {
      db.raw.prepare("UPDATE sessions SET organisation_id='org-b' WHERE token_hash=?").run(sessionHash);
      return new Response('private workspace response');
    });
    Object.assign(workspace, { containerFetch: forward });

    const response = await workspace.proxy(new Request('https://workspace.example.com/'), sessionHash, workspaceGrantHash);

    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain('private workspace response');
    expect(forward).toHaveBeenCalledOnce();
  });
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
  it('keeps a running workspace retriable when its save barrier returns 503', async () => {
    const { workspace, values, container } = await fixture();
    container.running = true;
    values.set('run', { sessionId: 'active', startedAt: 1 });
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'healthy' });
    const flush = vi.fn().mockResolvedValue(new Response('Save incomplete', { status: 503 }));
    const destroy = vi.fn().mockResolvedValue(undefined);
    Object.assign(workspace, { checkpointRuntime: flush, destroy });

    await expect(workspace.stopWorkspace()).rejects.toMatchObject({
      name: 'WorkspaceSaveIncompleteError',
      message: 'Workspace save is incomplete. Retry this operation before leaving.',
    });
    expect(flush).toHaveBeenCalledWith('http://container/__bridge/stop', expect.objectContaining({ method: 'POST' }));
    expect(values.get('run')).toMatchObject({ sessionId: 'active' });
    expect(destroy).not.toHaveBeenCalled();

    flush.mockResolvedValue(new Response('{"ok":true}'));
    await workspace.stopWorkspace();
    expect(values.has('run')).toBe(false);
    expect(destroy).toHaveBeenCalledTimes(1);
  });
  it('replaces a quiesced runtime after its first destroy attempt fails', async () => {
    const { workspace, values, container } = await fixture();
    container.running = true;
    values.set('run', { sessionId: 'active', startedAt: 1 });
    const checkpoint = vi.fn().mockResolvedValue(new Response('{"ok":true}'));
    const destroy = vi.fn()
      .mockRejectedValueOnce(new Error('Container control plane unavailable'))
      .mockImplementationOnce(async () => { container.running = false; });
    const start = vi.fn(async () => { container.running = true; });
    const ready = vi.fn().mockResolvedValue(new Response('ready'));
    Object.assign(workspace, { checkpointRuntime: checkpoint, destroy, startAndWaitForPorts: start, containerFetch: ready });

    await expect(workspace.stopWorkspace()).rejects.toThrow('Container control plane unavailable');
    expect(values.has('epoch')).toBe(false);
    expect(container.running).toBe(true);

    await workspace.launch();

    expect(destroy).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenCalledTimes(1);
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(values.get('epoch')).toEqual(expect.any(String));
    expect(values.has('initialising')).toBe(false);
  });
  it('destroys a failed bootstrap so the next launch can retry cleanly', async () => {
    const { workspace, values } = await fixture();
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    const start = vi.fn().mockResolvedValue(undefined);
    const ready = vi.fn()
      .mockResolvedValueOnce(new Response('native failed', { status: 503 }))
      .mockResolvedValueOnce(new Response('ready'));
    const destroy = vi.fn().mockResolvedValue(undefined);
    Object.assign(workspace, { startAndWaitForPorts: start, containerFetch: ready, destroy });

    await expect(workspace.launch()).rejects.toThrow('Harness runtime did not become ready');
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(values.has('epoch')).toBe(false);

    await workspace.launch();
    expect(start).toHaveBeenCalledTimes(2);
    expect(values.get('epoch')).toEqual(expect.any(String));
  });
  it('starts a shared-host runtime with the public workspace root and account path', async () => {
    const { workspace, env } = await fixture();
    env.WORKSPACE_ROUTING = 'shared';
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    const start = vi.fn().mockResolvedValue(undefined);
    Object.assign(workspace, {
      startAndWaitForPorts: start,
      containerFetch: vi.fn().mockResolvedValue(new Response('ready')),
    });

    await workspace.launch();

    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      startOptions: { envVars: expect.objectContaining({
        OFFICE_PUBLIC_URL: env.APP_ORIGIN,
        OFFICE_ACCOUNT_URL: `${env.APP_ORIGIN}/account`,
      }) },
    }));
  });
  it('drains a stopped runtime onStop before publishing its replacement epoch', async () => {
    const { workspace, values } = await fixture();
    (workspace as any).testPendingStop = true;
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped_with_code', exitCode: 0 });
    Object.assign(workspace, {
      // A monitor callback can publish another stopped state after the first
      // drain but before the SDK's start-time drain.
      startAndWaitForPorts: vi.fn(async () => { await workspace.onStop(); }),
      containerFetch: vi.fn().mockResolvedValue(new Response('ready')),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    await workspace.launch();

    expect((workspace as any).testPendingStop).toBe(false);
    expect(values.get('epoch')).toEqual(expect.any(String));
    expect(values.get('epoch')).not.toBe('current');
    expect(values.has('initialising')).toBe(false);
  });
  it('does not signal a physically running runtime when persisted SDK state is stale', async () => {
    const { workspace, values, container } = await fixture();
    container.running = true;
    (workspace as any).testPendingStop = true;
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped_with_code', exitCode: 0 });
    Object.assign(workspace, { checkpointRuntime: vi.fn().mockResolvedValue(new Response('ready')) });

    await workspace.launch();

    expect((workspace as any).testPendingStop).toBe(true);
    expect(values.get('epoch')).toBe('current');
  });
  it('does not let an old onStop callback erase a replacement epoch', async () => {
    const { workspace, values } = await fixture();
    let revoking!: () => void;
    const atRevoke = new Promise<void>(resolve => { revoking = resolve; });
    let finish!: () => void;
    const revoke = new Promise<void>(resolve => { finish = resolve; });
    vi.spyOn(workspace, 'revokeBrowserSessions').mockImplementation(async () => { revoking(); await revoke; });

    const stopped = workspace.onStop();
    await atRevoke;
    values.set('epoch', 'replacement');
    values.set('run', { sessionId: 'replacement', startedAt: 1 });
    finish();
    await stopped;

    expect(values.get('epoch')).toBe('replacement');
    expect(values.get('run')).toMatchObject({ sessionId: 'replacement' });
  });
  it('preserves an established runtime when its readiness probe has a transient transport failure', async () => {
    const { workspace, values, container } = await fixture();
    container.running = true;
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'healthy' });
    const destroy = vi.fn().mockResolvedValue(undefined);
    Object.assign(workspace, { checkpointRuntime: vi.fn().mockRejectedValue(new Error('transient bridge timeout')), destroy });

    await expect(workspace.launch()).rejects.toThrow('transient bridge timeout');
    expect(destroy).not.toHaveBeenCalled();
    expect(values.get('epoch')).toBe('current');
  });
  it('preserves an established runtime when the SDK synthesizes a non-ready response', async () => {
    const { workspace, values, container } = await fixture();
    container.running = true;
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'healthy' });
    const destroy = vi.fn().mockResolvedValue(undefined);
    Object.assign(workspace, { checkpointRuntime: vi.fn().mockResolvedValue(new Response('No instance', { status: 503 })), destroy });

    await expect(workspace.launch()).rejects.toThrow('Harness runtime did not become ready');
    expect(destroy).not.toHaveBeenCalled();
    expect(values.get('epoch')).toBe('current');
  });
  it('rejects a new task claim while the runtime checkpoint is draining', async () => {
    const { workspace, request, container } = await fixture();
    container.running = true;
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'healthy' });
    let release!: () => void;
    const draining = new Promise<Response>(resolve => { release = () => resolve(new Response('{"ok":true}')); });
    const bridge = vi.fn(() => draining);
    Object.assign(workspace, { checkpointRuntime: bridge, destroy: vi.fn().mockResolvedValue(undefined) });

    const stop = workspace.stopWorkspace();
    expect((await request('/run/start', { sessionId: 'late' })).status).toBe(409);
    release();
    await stop;
  });
  it('lets an admitted proxy request leave when stop begins during its authority check', async () => {
    const { workspace, env, db, row } = await fixture();
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    const sessionHash = await hash('alice'); const workspaceGrantHash = await hash('workspace-browser-grant');
    db.raw.prepare('INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,NULL)')
      .run(workspaceGrantHash, row.id, sessionHash, Math.floor(Date.now() / 1000) + 3600);
    const originalPrepare = env.DB.prepare.bind(env.DB);
    let recordStarted!: () => void;
    const atRecord = new Promise<void>(resolve => { recordStarted = resolve; });
    let releaseRecord!: () => void;
    const recordGate = new Promise<void>(resolve => { releaseRecord = resolve; });
    env.DB.prepare = ((query: string) => {
      const statement = originalPrepare(query);
      if (!query.startsWith('SELECT w.* FROM workspaces')) return statement;
      return { bind: (...values: unknown[]) => {
        const bound = statement.bind(...values);
        return { ...bound, first: async () => { recordStarted(); await recordGate; return bound.first(); } };
      } };
    }) as typeof env.DB.prepare;
    const forward = vi.fn().mockResolvedValue(new Response('native'));
    Object.assign(workspace, { containerFetch: forward });

    const proxy = workspace.proxy(new Request('https://workspace.example.com/'), sessionHash, workspaceGrantHash);
    await atRecord;
    const stop = workspace.stopWorkspace();
    releaseRecord();

    expect((await proxy).status).toBe(409);
    await stop;
    expect(forward).not.toHaveBeenCalled();
  });
  it('waits for an ordinary response body to finish before stopping the runtime', async () => {
    const { workspace, row, db, container } = await fixture();
    container.running = true;
    const sessionHash = await hash('alice'); const workspaceGrantHash = await hash('workspace-browser-grant');
    db.raw.prepare('INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,NULL)')
      .run(workspaceGrantHash, row.id, sessionHash, Math.floor(Date.now() / 1000) + 3600);
    vi.spyOn(workspace, 'launch').mockResolvedValue();
    let finishBody!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('part'));
        finishBody = () => controller.close();
      },
    });
    const checkpoint = vi.fn().mockResolvedValue(new Response('{"ok":true}'));
    const destroy = vi.fn().mockResolvedValue(undefined);
    Object.assign(workspace, {
      containerFetch: vi.fn().mockResolvedValue(new Response(body, { headers: { 'content-type': 'application/octet-stream' } })),
      checkpointRuntime: checkpoint,
      destroy,
    });

    const response = await workspace.proxy(new Request('https://workspace.example.com/download'), sessionHash, workspaceGrantHash);
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('part');
    const stop = workspace.stopWorkspace();
    await Promise.resolve();
    expect(checkpoint).not.toHaveBeenCalled();

    finishBody();
    expect((await reader.read()).done).toBe(true);
    await stop;
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });
  it('keeps an active run alive until its deadline and retries an incomplete idle save', async () => {
    const { workspace, values } = await fixture();
    const stop = vi.spyOn(workspace, 'stopWorkspace').mockResolvedValue();
    const renew = vi.spyOn(workspace, 'renewActivityTimeout');
    values.set('run', { sessionId: 'active', startedAt: Math.floor(Date.now() / 1000) });

    await workspace.onActivityExpired();
    expect(stop).not.toHaveBeenCalled();
    expect(renew).toHaveBeenCalledTimes(1);

    values.set('run', { sessionId: 'expired', startedAt: 1 });
    stop.mockRejectedValueOnce(new Error('save failed'));
    await workspace.onActivityExpired();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(renew).toHaveBeenCalledTimes(2);
  });
  it('preserves the workspace when the save barrier cannot be reached', async () => {
    const { workspace, values, container } = await fixture();
    container.running = true;
    values.set('run', { sessionId: 'active', startedAt: 1 });
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'running' });
    const destroy = vi.fn().mockResolvedValue(undefined);
    Object.assign(workspace, { checkpointRuntime: vi.fn().mockRejectedValue(new Error('bridge unavailable')), destroy });

    await expect(workspace.stopWorkspace()).rejects.toMatchObject({ name: 'WorkspaceSaveIncompleteError' });
    expect(values.get('run')).toMatchObject({ sessionId: 'active' });
    expect(destroy).not.toHaveBeenCalled();
  });
  it('does not implicitly restart a physically stopped runtime during stop', async () => {
    const { workspace, values } = await fixture();
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'healthy' });
    const checkpoint = vi.fn();
    const destroy = vi.fn();
    Object.assign(workspace, { checkpointRuntime: checkpoint, destroy });

    await workspace.stopWorkspace();

    expect(checkpoint).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(values.has('epoch')).toBe(false);
  });
  it('lets access revocation force an in-progress ordinary stop after save failure', async () => {
    const { workspace, values, container } = await fixture();
    container.running = true;
    values.set('run', { sessionId: 'active', startedAt: 1 });
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'healthy' });
    let finishSave!: (response: Response) => void;
    const save = new Promise<Response>(resolve => { finishSave = resolve; });
    const destroy = vi.fn().mockResolvedValue(undefined);
    Object.assign(workspace, { checkpointRuntime: vi.fn(() => save), destroy });

    const ordinaryStop = workspace.stopWorkspace();
    const forcedStop = workspace.stopWorkspace(true);
    finishSave(new Response('Save incomplete', { status: 503 }));
    await Promise.all([ordinaryStop, forcedStop]);

    expect(values.has('run')).toBe(false);
    expect(destroy).toHaveBeenCalledTimes(1);
  });
  it('does not delete an artifact until the running workspace saves successfully', async () => {
    const { workspace, values, files, container } = await fixture();
    container.running = true;
    values.set('run', { sessionId: 'active', startedAt: 1 });
    const artifact = await workspace.putArtifact('report.txt', new TextEncoder().encode('private report'), 'text/plain', 'generated', 'current');
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'healthy' });
    const flush = vi.fn().mockResolvedValue(new Response('Save incomplete', { status: 503 }));
    Object.assign(workspace, { checkpointRuntime: flush, destroy: vi.fn().mockResolvedValue(undefined) });

    await expect(workspace.deleteArtifact(artifact.id)).rejects.toMatchObject({ name: 'WorkspaceSaveIncompleteError' });
    expect(workspace.listArtifacts()).toHaveLength(1);
    expect(files.delete).not.toHaveBeenCalled();

    flush.mockResolvedValue(new Response('{"ok":true}'));
    await workspace.deleteArtifact(artifact.id);
    expect(workspace.listArtifacts()).toEqual([]);
    expect(files.delete).toHaveBeenCalledTimes(1);
  });
  it('deletes a workspace that has never been initialised', async () => {
    const { workspace, values, row, db } = await fixture(false);

    await workspace.deleteWorkspace(row.id);

    expect(values.get('workspaceId')).toBe(row.id);
    expect(values.get('deleted')).toBe(true);
    expect(values.has('deletionPending')).toBe(false);
    expect(db.raw.prepare('SELECT deleted_at FROM workspaces WHERE id=?').get(row.id)).toMatchObject({ deleted_at: expect.any(Number) });
  });
  it('keeps deletion resumable until every artifact is removed', async () => {
    const { workspace, values, files, row, db } = await fixture();
    await workspace.putArtifact('report.txt', new TextEncoder().encode('private report'), 'text/plain');
    files.delete.mockRejectedValueOnce(new Error('R2 unavailable'));

    await expect(workspace.deleteWorkspace(row.id)).rejects.toThrow('R2 unavailable');
    expect(values.get('deletionPending')).toMatchObject({ workspaceId: row.id });
    expect(values.has('deleted')).toBe(false);
    expect(db.raw.prepare('SELECT deleted_at FROM workspaces WHERE id=?').get(row.id)).toEqual({ deleted_at: null });

    files.delete.mockResolvedValue(undefined);
    expect(await workspace.resumeWorkspaceDeletion()).toBe(true);
    expect(values.get('deleted')).toBe(true);
    expect(values.has('deletionPending')).toBe(false);
    expect(db.raw.prepare('SELECT deleted_at FROM workspaces WHERE id=?').get(row.id)).toMatchObject({ deleted_at: expect.any(Number) });
    expect(workspace.listArtifacts()).toEqual([]);
    values.set('deletionPending', { workspaceId: row.id });
    expect(await workspace.resumeWorkspaceDeletion()).toBe(false);
    expect(values.has('deletionPending')).toBe(false);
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
  it('restores a reverted version without rewriting or duplicating its bytes', async () => {
    const { workspace, files } = await fixture();
    const save = (text: string) => workspace.putArtifact('draft.txt', new TextEncoder().encode(text), 'text/plain');
    const original = await save('first');
    const updated = await save('second');
    const restored = await save('first');
    expect(restored.id).toBe(original.id);
    expect(restored.version).toBeGreaterThan(updated.version);
    expect(workspace.listArtifacts().map(file => file.id)).toEqual([original.id, updated.id]);
    expect(files.put).toHaveBeenCalledTimes(2);
  });
  it('shares storage and quota for concurrent identical saves', async () => {
    const { workspace, files, env } = await fixture();
    const bytes = new TextEncoder().encode('same report');
    env.MAX_STORAGE_BYTES = String(bytes.length);
    files.put.mockImplementation(async () => { await new Promise<void>(resolve => { setTimeout(resolve, 20); }); });
    const save = () => workspace.putArtifact('report.txt', bytes, 'text/plain');
    const [first, second] = await Promise.all([save(), save()]);
    expect(second).toEqual(first);
    expect(files.put).toHaveBeenCalledTimes(1);
    expect(workspace.listArtifacts()).toHaveLength(1);
  });
  it('only accepts native removal for the current saved version and allows recreation', async () => {
    const { workspace, files } = await fixture();
    const save = (text: string) => workspace.putArtifact('draft.txt', new TextEncoder().encode(text), 'text/plain', 'generated', 'current');
    const remove = ({ id, version }: { id: string; version: number }) => workspace.runtimeRequest(new Request(`http://office.internal/files/${id}`, {
      method: 'DELETE', headers: { 'x-file-version': String(version) },
    }), 'current');
    const first = await save('first');
    await save('second');
    expect(await (await remove(first)).json()).toEqual({ deleted: false });
    const restored = await save('first');
    expect(await (await remove(first)).json()).toEqual({ deleted: false });
    expect(files.delete).not.toHaveBeenCalled();
    expect(await (await remove(restored)).json()).toEqual({ deleted: true });
    expect(workspace.listArtifacts()).toEqual([]);
    expect(files.delete).toHaveBeenCalledTimes(2);
    await save('second');
    expect(workspace.listArtifacts()).toHaveLength(1);
  });
  it('keeps a deleted file version deleted when the old runtime retries it', async () => {
    const { workspace, files } = await fixture();
    const bytes = new TextEncoder().encode('private report');
    const file = await workspace.putArtifact('report.txt', bytes, 'text/plain', 'generated', 'current');
    await workspace.deleteArtifact(file.id);
    await expect(workspace.putArtifact('report.txt', bytes, 'text/plain', 'generated', 'current')).rejects.toThrow('Stale runtime');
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
