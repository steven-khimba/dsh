import { describe, it, expect, vi } from 'vitest';
import { hash } from '../apps/gateway/src/security.js';
import type { environment } from './helpers.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

async function fixture(initialise = true) {
  const f = await createWorkspaceFixture({ initialise });
  const { workspace } = f;
  const request = (path: string, body: unknown, epoch = 'current') => workspace.runtimeRequest(new Request(`http://office.internal${path}`, { method: 'POST', body: JSON.stringify(body) }), epoch);
  return { ...f, request };
}

async function createBrowserGrant(db: Awaited<ReturnType<typeof environment>>['db'], workspaceId: string) {
  const sessionHash = await hash('alice');
  const workspaceGrantHash = await hash('workspace-browser-grant');
  db.raw.prepare('INSERT INTO workspace_sessions(token_hash,workspace_id,session_hash,expires_at,launch_intent) VALUES(?,?,?,?,NULL)')
    .run(workspaceGrantHash, workspaceId, sessionHash, Math.floor(Date.now() / 1000) + 3600);
  return { sessionHash, workspaceGrantHash };
}

describe('workspace lifecycle races', () => {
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
    const { sessionHash, workspaceGrantHash } = await createBrowserGrant(db, row.id);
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
    const { sessionHash, workspaceGrantHash } = await createBrowserGrant(db, row.id);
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
    await request('/sessions', { header: { id: 'a', createdAt: 1000 } });
    await request('/sessions', { header: { id: 'b', createdAt: 1000 } });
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
    Object.assign(workspace, { checkpointRuntime: checkpoint, destroy, startAndWaitForPorts: start });

    await expect(workspace.stopWorkspace()).rejects.toThrow('Container control plane unavailable');
    expect(values.has('epoch')).toBe(false);
    expect(container.running).toBe(true);

    await workspace.launch();

    expect(destroy).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenCalledTimes(1);
    expect(checkpoint).toHaveBeenCalledTimes(2);
    expect(checkpoint).toHaveBeenLastCalledWith('http://container/__bridge/ready', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(values.get('epoch')).toEqual(expect.any(String));
    expect(values.has('initialising')).toBe(false);
  });
  it('destroys a failed bootstrap so the next launch can retry cleanly', async () => {
    const { workspace, values } = await fixture();
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    const start = vi.fn().mockResolvedValue(undefined);
    const ready = vi.fn()
      .mockResolvedValueOnce(new Response('Harness exited (1)', { status: 503 }))
      .mockResolvedValueOnce(new Response('ready'));
    const destroy = vi.fn().mockResolvedValue(undefined);
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.assign(workspace, { startAndWaitForPorts: start, checkpointRuntime: ready, destroy });

    await expect(workspace.launch()).rejects.toThrow('Harness runtime did not become ready');
    expect(diagnostic).toHaveBeenCalledWith(JSON.stringify({
      event: 'workspace_runtime_not_ready', status: 503, reason: 'native_exit',
    }));
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(values.has('epoch')).toBe(false);

    await workspace.launch();
    expect(start).toHaveBeenCalledTimes(2);
    expect(ready).toHaveBeenLastCalledWith('http://container/__bridge/ready', expect.objectContaining({
      signal: expect.any(AbortSignal),
    }));
    expect(values.get('epoch')).toEqual(expect.any(String));
    diagnostic.mockRestore();
  });
  it.each([
    ['Native runtime did not provide a launch token', 503, 'missing_launch_token'],
    ['Native authentication exchange failed', 503, 'auth_exchange_failed'],
    ['Gateway timeout', 504, 'timeout'],
    ['unrecognised provider detail', 503, 'upstream_refused'],
  ] as const)('logs a fixed readiness reason for %s', async (body, status, reason) => {
    const { workspace } = await fixture();
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.assign(workspace, {
      startAndWaitForPorts: vi.fn().mockResolvedValue(undefined),
      checkpointRuntime: vi.fn().mockResolvedValue(new Response(body, { status })),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    await expect(workspace.launch()).rejects.toThrow('Harness runtime did not become ready');
    expect(diagnostic).toHaveBeenCalledWith(JSON.stringify({
      event: 'workspace_runtime_not_ready', status, reason,
    }));
    expect(diagnostic.mock.calls.flat().join(' ')).not.toContain(body);
    diagnostic.mockRestore();
  });
  it('classifies the bounded initial readiness timeout without logging its message', async () => {
    const { workspace } = await fixture();
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.assign(workspace, {
      startAndWaitForPorts: vi.fn().mockResolvedValue(undefined),
      checkpointRuntime: vi.fn().mockRejectedValue(new DOMException('provider included a private diagnostic', 'TimeoutError')),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    await expect(workspace.launch()).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(diagnostic).toHaveBeenCalledWith(JSON.stringify({
      event: 'workspace_runtime_not_ready', status: null, reason: 'timeout',
    }));
    expect(diagnostic.mock.calls.flat().join(' ')).not.toContain('private diagnostic');
    diagnostic.mockRestore();
  });
  it('starts a shared-host runtime with the public workspace root and account path', async () => {
    const { workspace, env } = await fixture();
    env.WORKSPACE_ROUTING = 'shared';
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    const readySignal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(readySignal);
    const start = vi.fn().mockResolvedValue(undefined);
    const ready = vi.fn().mockResolvedValue(new Response('ready'));
    const forwarded = vi.fn();
    Object.assign(workspace, {
      startAndWaitForPorts: start,
      checkpointRuntime: ready,
      containerFetch: forwarded,
    });

    await workspace.launch();

    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      startOptions: { envVars: expect.objectContaining({
        OFFICE_PUBLIC_URL: env.APP_ORIGIN,
        OFFICE_ACCOUNT_URL: `${env.APP_ORIGIN}/account`,
      }) },
    }));
    expect(timeout).toHaveBeenCalledWith(120_000);
    expect(ready).toHaveBeenCalledWith('http://container/__bridge/ready', { signal: readySignal });
    expect(forwarded).not.toHaveBeenCalled();
    timeout.mockRestore();
  });
  it('records non-overlapping cold-start stage durations once for a shared launch', async () => {
    const { workspace, request, env } = await fixture();
    env.TRACE_ARCHIVE = {} as R2Bucket;
    await request('/sessions', { header: { id: 'recovering', createdAt: 1 } });
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    let clock = 0;
    const performanceNow = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const originalRecord = (workspace as any).record.bind(workspace);
    vi.spyOn(workspace as any, 'record').mockImplementation(() => {
      clock += 17;
      return originalRecord();
    });
    const diagnostic = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(workspace as any, 'traces').mockResolvedValue({
      recoverInterruptedRequests: vi.fn(async () => { clock += 13; }),
    });
    Object.assign(workspace, {
      scheduleTraceDrain: vi.fn().mockResolvedValue(undefined),
      startAndWaitForPorts: vi.fn(async () => { clock += 30; }),
      checkpointRuntime: vi.fn(async () => { clock += 42; return new Response('ready'); }),
    });

    const first = workspace.launch();
    const shared = workspace.launch();
    await Promise.all([first, shared]);

    const events = diagnostic.mock.calls
      .map(([message]) => JSON.parse(String(message)) as Record<string, unknown>)
      .filter(event => event.event === 'workspace_start_terminal');
    expect(events).toEqual([{
      event: 'workspace_start_terminal', outcome: 'success', mode: 'cold', totalMs: 102,
      preparationMs: 30, containerMs: 30, nativeReadyMs: 42,
    }]);
    expect(Number(events[0]!.preparationMs) + Number(events[0]!.containerMs) + Number(events[0]!.nativeReadyMs))
      .toBe(events[0]!.totalMs);
    diagnostic.mockRestore();
    performanceNow.mockRestore();
  });
  it('bounds trace recovery and completes every session before cold container startup', async () => {
    const { workspace, request, env } = await fixture();
    env.TRACE_ARCHIVE = {} as R2Bucket;
    for (let index = 0; index < 6; index += 1) {
      await request('/sessions', { header: { id: `session-${index}`, createdAt: index } });
    }
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    const events: string[] = [];
    let activeRecoveries = 0;
    let maximumRecoveries = 0;
    let firstRecovery = true;
    let releaseRecoveries!: () => void;
    const recoveriesHeld = new Promise<void>(resolve => { releaseRecoveries = resolve; });
    const recoverInterruptedRequests = vi.fn(async (sessionId: string) => {
      events.push(`recover:${sessionId}:start`);
      activeRecoveries += 1;
      maximumRecoveries = Math.max(maximumRecoveries, activeRecoveries);
      try {
        if (firstRecovery) {
          firstRecovery = false;
          throw new Error('session recovery unavailable');
        }
        await recoveriesHeld;
      } finally {
        activeRecoveries -= 1;
        events.push(`recover:${sessionId}:end`);
      }
    });
    vi.spyOn(workspace as any, 'traces').mockResolvedValue({ recoverInterruptedRequests });
    const scheduleTraceDrain = vi.fn(async () => { events.push('trace-drain'); });
    vi.spyOn(workspace, 'purgeDeleted').mockImplementation(async () => { events.push('purge'); });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const start = vi.fn(async () => { events.push('container-start'); });
    Object.assign(workspace, {
      scheduleTraceDrain,
      startAndWaitForPorts: start,
      checkpointRuntime: vi.fn().mockResolvedValue(new Response('ready')),
    });

    const launch = workspace.launch();
    await vi.waitFor(() => expect(recoverInterruptedRequests).toHaveBeenCalledTimes(5));

    expect(maximumRecoveries).toBe(4);
    expect(activeRecoveries).toBe(4);
    expect(start).not.toHaveBeenCalled();
    releaseRecoveries();
    await expect(launch).resolves.toBeUndefined();

    expect(recoverInterruptedRequests).toHaveBeenCalledTimes(6);
    expect(warning).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledWith(JSON.stringify({ event: 'trace_recovery_pending' }));
    expect(events.filter(event => event.endsWith(':end'))).toHaveLength(6);
    expect(events.slice(-3)).toEqual(['trace-drain', 'purge', 'container-start']);
    warning.mockRestore();
  });
  it('warms in the Durable Object lifetime without waiting and coalesces an overlapping launch', async () => {
    const { workspace } = await fixture();
    let releaseStart!: () => void;
    const heldStart = new Promise<void>(resolve => { releaseStart = resolve; });
    const start = vi.fn(async () => heldStart);
    let background: Promise<unknown> | undefined;
    const waitUntil = vi.fn((promise: Promise<unknown>) => { background = promise; });
    Object.assign((workspace as any).ctx, { waitUntil });
    Object.assign(workspace, {
      startAndWaitForPorts: start,
      checkpointRuntime: vi.fn().mockResolvedValue(new Response('ready')),
    });

    await expect(workspace.warm()).resolves.toBeUndefined();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(background).toBeInstanceOf(Promise);
    const shared = workspace.launch();
    expect(start).toHaveBeenCalledTimes(1);
    releaseStart();

    await expect(shared).resolves.toBeUndefined();
    await expect(background).resolves.toBeUndefined();
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
  });
  it('contains a background warm failure after launch emits its single terminal diagnostic', async () => {
    const { workspace } = await fixture();
    let background: Promise<unknown> | undefined;
    Object.assign((workspace as any).ctx, {
      waitUntil: vi.fn((promise: Promise<unknown>) => { background = promise; }),
    });
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.assign(workspace, {
      startAndWaitForPorts: vi.fn().mockRejectedValue(new Error('private warm failure')),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    await expect(workspace.warm()).resolves.toBeUndefined();
    await expect(background).resolves.toBeUndefined();

    const events = diagnostic.mock.calls
      .map(([message]) => JSON.parse(String(message)) as Record<string, unknown>)
      .filter(event => event.event === 'workspace_start_terminal');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ outcome: 'failure', mode: 'cold', category: 'Error' });
    expect(diagnostic.mock.calls.flat().join(' ')).not.toContain('private warm failure');
    diagnostic.mockRestore();
  });
  it('records a safe terminal failure without exposing the underlying diagnostic', async () => {
    const { workspace } = await fixture();
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped' });
    let clock = 0;
    const performanceNow = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const originalRecord = (workspace as any).record.bind(workspace);
    vi.spyOn(workspace as any, 'record').mockImplementation(() => {
      clock += 11;
      return originalRecord();
    });
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.assign(workspace, {
      startAndWaitForPorts: vi.fn(async () => {
        clock += 23;
        throw new Error('provider included a private startup diagnostic');
      }),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    await expect(workspace.launch()).rejects.toThrow('provider included a private startup diagnostic');

    const events = diagnostic.mock.calls
      .map(([message]) => JSON.parse(String(message)) as Record<string, unknown>)
      .filter(event => event.event === 'workspace_start_terminal');
    expect(events).toEqual([{
      event: 'workspace_start_terminal', outcome: 'failure', mode: 'cold', category: 'Error', totalMs: 34,
      preparationMs: 11, containerMs: 23, nativeReadyMs: 0,
    }]);
    expect(diagnostic.mock.calls.flat().join(' ')).not.toContain('private startup diagnostic');
    diagnostic.mockRestore();
    performanceNow.mockRestore();
  });
  it('drains a stopped runtime onStop before publishing its replacement epoch', async () => {
    const { workspace, values } = await fixture();
    (workspace as any).testPendingStop = true;
    vi.spyOn(workspace as any, 'getState').mockResolvedValue({ status: 'stopped_with_code', exitCode: 0 });
    Object.assign(workspace, {
      // A monitor callback can publish another stopped state after the first
      // drain but before the SDK's start-time drain.
      startAndWaitForPorts: vi.fn(async () => { await workspace.onStop(); }),
      checkpointRuntime: vi.fn().mockResolvedValue(new Response('ready')),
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
    let rechecking!: () => void;
    const atRecheck = new Promise<void>(resolve => { rechecking = resolve; });
    let finish!: () => void;
    const recheck = new Promise<void>(resolve => { finish = resolve; });
    const storage = (workspace as unknown as { ctx: { storage: { get(key: string): Promise<unknown> } } }).ctx.storage;
    const get = storage.get.bind(storage);
    let epochReads = 0;
    vi.spyOn(storage, 'get').mockImplementation(async key => {
      if (key === 'epoch' && ++epochReads === 2) { rechecking(); await recheck; }
      return get(key);
    });

    const stopped = workspace.onStop();
    await atRecheck;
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
    const { sessionHash, workspaceGrantHash } = await createBrowserGrant(db, row.id);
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
    const { sessionHash, workspaceGrantHash } = await createBrowserGrant(db, row.id);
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

    await expect(workspace.deleteArtifact(artifact.id, artifact.version)).rejects.toMatchObject({ name: 'WorkspaceSaveIncompleteError' });
    expect(await workspace.listArtifacts()).toHaveLength(1);
    expect(files.delete).not.toHaveBeenCalled();
    const startRuntime = vi.spyOn(workspace as any, 'startRuntime').mockResolvedValue(undefined);
    await expect(workspace.launch()).resolves.toBeUndefined();
    expect(startRuntime).toHaveBeenCalledOnce();

    flush.mockResolvedValue(new Response('{"ok":true}'));
    await expect(workspace.deleteArtifact(artifact.id, artifact.version)).resolves.toBe(true);
    expect(await workspace.listArtifacts()).toEqual([]);
    expect(files.delete).toHaveBeenCalledTimes(1);
  });
  it('does not delete a newer same-name file through a stale account snapshot', async () => {
    const { workspace, files } = await fixture();
    const first = await workspace.putArtifact('report.txt', new TextEncoder().encode('first'), 'text/plain', 'generated', 'current');
    await workspace.putArtifact('report.txt', new TextEncoder().encode('second'), 'text/plain', 'generated', 'current');

    await expect(workspace.deleteArtifact(first.id, first.version)).resolves.toBe(false);
    expect(await workspace.listArtifacts()).toHaveLength(2);
    expect(files.delete).not.toHaveBeenCalled();

    const restored = await workspace.putArtifact('report.txt', new TextEncoder().encode('first'), 'text/plain', 'generated', 'current');
    expect(restored.id).not.toBe(first.id);
    expect(restored.version).toBeGreaterThan(first.version);
    await expect(workspace.deleteArtifact(first.id, first.version)).resolves.toBe(false);
    expect(await workspace.listArtifacts()).toHaveLength(3);
    expect(files.delete).not.toHaveBeenCalled();

    await expect(workspace.deleteArtifact(restored.id, restored.version)).resolves.toBe(true);
    expect(await workspace.listArtifacts()).toEqual([]);
  });
  it('serialises concurrent destructive file operations and blocks launch until both finish', async () => {
    const { workspace, files } = await fixture();
    const first = await workspace.putArtifact('first.txt', new TextEncoder().encode('first'), 'text/plain', 'generated', 'current');
    const second = await workspace.putArtifact('second.txt', new TextEncoder().encode('second'), 'text/plain', 'generated', 'current');
    let deletionStarted!: () => void;
    let finishDeletion!: () => void;
    const started = new Promise<void>(resolve => { deletionStarted = resolve; });
    const paused = new Promise<void>(resolve => { finishDeletion = resolve; });
    files.delete.mockImplementationOnce(async () => { deletionStarted(); await paused; });
    const startRuntime = vi.spyOn(workspace as any, 'startRuntime').mockResolvedValue(undefined);

    const firstDeletion = workspace.deleteArtifact(first.id, first.version);
    await started;
    const secondDeletion = workspace.deleteArtifact(second.id, second.version);
    await Promise.resolve();

    expect(files.delete).toHaveBeenCalledTimes(1);
    await expect(workspace.launch()).rejects.toThrow('Workspace is unavailable');
    expect(startRuntime).not.toHaveBeenCalled();

    finishDeletion();
    await expect(Promise.all([firstDeletion, secondDeletion])).resolves.toEqual([true, true]);
    expect(files.delete).toHaveBeenCalledTimes(2);
    expect(await workspace.listArtifacts()).toEqual([]);
    await expect(workspace.launch()).resolves.toBeUndefined();
  });
  it('does not delete conversation attachments through the account file API', async () => {
    const { workspace, files } = await fixture();
    const attachment = await workspace.putArtifact('__attachments__/chat.txt', new TextEncoder().encode('private chat file'), 'text/plain', 'attachment');

    await expect(workspace.deleteArtifact(attachment.id, attachment.version)).resolves.toBe(false);
    expect(await workspace.listArtifacts()).toContainEqual(expect.objectContaining({ id: attachment.id, kind: 'attachment' }));
    expect(files.delete).not.toHaveBeenCalled();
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
    expect(await workspace.listArtifacts()).toEqual([]);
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
    expect(await workspace.listArtifacts()).toEqual([]);
    expect(files.delete).toHaveBeenCalledTimes(1);
  });
  it('creates an immutable artifact version when reverting to earlier bytes', async () => {
    const { workspace, files } = await fixture();
    const save = (text: string) => workspace.putArtifact('draft.txt', new TextEncoder().encode(text), 'text/plain');
    const original = await save('first');
    const updated = await save('second');
    const restored = await save('first');
    expect(restored.id).not.toBe(original.id);
    expect(restored.version).toBeGreaterThan(updated.version);
    expect((await workspace.listArtifacts()).map(file => file.id)).toEqual([restored.id, updated.id, original.id]);
    expect(files.put).toHaveBeenCalledTimes(3);
  });
  it('keeps a pinned exact preview readable across same-MIME overwrite and revert until explicit deletion', async () => {
    const { workspace, request } = await fixture();
    const objects = new Map<string, Uint8Array>();
    const put = vi.fn(async (key: string, value: Uint8Array) => { objects.set(key, value.slice()); });
    const removeObject = vi.fn(async (key: string) => { objects.delete(key); });
    (workspace as any).env.FILES = { put,
      get: vi.fn(async (key: string) => objects.has(key) ? { body: new Blob([objects.get(key)!]).stream() } : null),
      delete: removeObject };
    const sessionId = 'reverted-result-chat', filename = 'result.txt';
    await request('/sessions', { header: { id: sessionId, createdAt: 1000 } });
    await request('/run/start', { sessionId });
    const original = await workspace.putArtifact(filename, new TextEncoder().encode('first'), 'text/plain', 'generated', 'current');
    const event = { seq: 0, time: 2000, type: 'deliverables/presented',
      data: { turn: 1, callId: 'pin-original', files: [{ path: `/workspace/${filename}`, exact: true }] } };
    expect((await request('/result-refs/present', { sessionId, event, artifacts: [{
      artifactId: original.id, filename, contentType: original.contentType, bytes: original.bytes,
      digest: original.digest, artifactVersion: original.version,
    }] })).status).toBe(200);
    await workspace.putArtifact(filename, new TextEncoder().encode('second'), 'text/plain', 'generated', 'current');
    const restored = await workspace.putArtifact(filename, new TextEncoder().encode('first'), 'text/plain', 'generated', 'current');
    expect(restored.id).not.toBe(original.id);
    const reference = (await workspace.propertyResults(sessionId))[0]!;
    const preview = await workspace.propertyResult(sessionId, reference.referenceId);
    expect(await preview.text()).toBe('first');
    const removed = await workspace.runtimeRequest(new Request(`http://office.internal/files/${restored.id}`, {
      method: 'DELETE', headers: { 'x-file-version': String(restored.version) },
    }), 'current');
    expect(await removed.json()).toEqual({ deleted: true });
    expect(await workspace.listArtifacts()).toEqual([]);
    expect((await workspace.propertyResult(sessionId, reference.referenceId)).status).toBe(404);
    expect(removeObject).toHaveBeenCalledTimes(3);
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
    expect(await workspace.listArtifacts()).toHaveLength(1);
  });
  it('isolates MIME and kind identities while sharing only an identical tuple', async () => {
    const { workspace, files, env } = await fixture();
    const bytes = new TextEncoder().encode('same report');
    env.MAX_STORAGE_BYTES = String(bytes.length * 2);
    const generated = await workspace.putArtifact('report.txt', bytes, 'text/plain', 'generated');
    expect(await workspace.putArtifact('report.txt', bytes, 'text/plain', 'generated')).toEqual(generated);
    const source = await workspace.putArtifact('report.txt', bytes, 'text/plain', 'source');
    expect(source.id).not.toBe(generated.id);
    await expect(workspace.putArtifact('report.txt', bytes, 'text/csv', 'generated')).rejects.toThrow('storage limit');
    expect(files.put).toHaveBeenCalledTimes(2);
    expect(await workspace.listArtifacts()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: generated.id, kind: 'generated', content_type: 'text/plain' }),
      expect.objectContaining({ id: source.id, kind: 'source', content_type: 'text/plain' }),
    ]));
  });
  it('enforces the private attachment namespace in both directions', async () => {
    const { workspace } = await fixture();
    const bytes = new TextEncoder().encode('attachment');
    await expect(workspace.putArtifact('report.txt', bytes, 'text/plain', 'attachment')).rejects.toThrow('Reserved file name');
    await expect(workspace.putArtifact('__attachments__/report.txt', bytes, 'text/plain', 'generated')).rejects.toThrow('Reserved file name');
    await expect(workspace.putArtifact('__attachments__/report.txt', bytes, 'text/plain', 'attachment')).resolves.toMatchObject({
      filename: '__attachments__/report.txt', contentType: 'text/plain',
    });
  });
  it('keeps visualization artefacts internal while allowing versioned runtime cleanup', async () => {
    const { workspace, files } = await fixture();
    const bytes = new TextEncoder().encode('<main>Private chart</main>');
    await expect(workspace.putArtifact('chart.html', bytes, 'text/html', 'visualization')).rejects.toThrow('Reserved file name');
    await expect(workspace.putArtifact('__visualizations__/chart.html', bytes, 'text/html', 'generated')).rejects.toThrow('Reserved file name');
    const visual = await workspace.putArtifact('__visualizations__/chart.html', bytes, 'text/html', 'visualization', 'current');
    await expect(workspace.deleteArtifact(visual.id, visual.version)).resolves.toBe(false);
    expect(files.delete).not.toHaveBeenCalled();
    const stale = await workspace.runtimeRequest(new Request(`http://office.internal/files/${visual.id}`, {
      method: 'DELETE', headers: { 'x-file-version': String(visual.version - 1) },
    }), 'current');
    expect(await stale.json()).toEqual({ deleted: false });
    const removed = await workspace.runtimeRequest(new Request(`http://office.internal/files/${visual.id}`, {
      method: 'DELETE', headers: { 'x-file-version': String(visual.version) },
    }), 'current');
    expect(await removed.json()).toEqual({ deleted: true });
    expect(await workspace.listArtifacts()).toEqual([]);
    expect(files.delete).toHaveBeenCalledTimes(1);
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
    expect(await workspace.listArtifacts()).toEqual([]);
    expect(files.delete).toHaveBeenCalledTimes(3);
    await save('second');
    expect(await workspace.listArtifacts()).toHaveLength(1);
  });
  it('keeps a deleted file version deleted when the old runtime retries it', async () => {
    const { workspace, files } = await fixture();
    const bytes = new TextEncoder().encode('private report');
    const file = await workspace.putArtifact('report.txt', bytes, 'text/plain', 'generated', 'current');
    await workspace.deleteArtifact(file.id, file.version);
    await expect(workspace.putArtifact('report.txt', bytes, 'text/plain', 'generated', 'current')).rejects.toThrow('Stale runtime');
    expect(await workspace.listArtifacts()).toEqual([]);
    expect(files.delete).toHaveBeenCalledTimes(1);
    // An explicit account upload is a new user action and may restore this content.
    await workspace.putArtifact('report.txt', bytes, 'text/plain', 'source');
    expect(await workspace.listArtifacts()).toHaveLength(1);
  });
  it('refuses an expired runtime before any model request or task claim', async () => {
    const { request } = await fixture(); const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    expect((await request('/run/start', { sessionId: 'late' }, 'expired')).status).toBe(403);
    expect((await request('/anthropic/v1/messages', {}, 'expired')).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });
});
