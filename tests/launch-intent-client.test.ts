import { describe, expect, it, vi } from 'vitest';
import { beginLaunchIntentRestore, createLaunchReceiptStore, type LaunchContext } from '../packages/hosted-office/src/client/launch-intent.js';

function fixture() {
  const listeners = new Set<() => void>();
  const sessions = { phase: 'loading', byId: {} };
  const binding = {};
  const ctx = {
    layout: { selectPanel: vi.fn() },
    sessions: {
      list: {
        getSnapshot: () => sessions,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      },
      binding: vi.fn(() => binding),
      refresh: vi.fn(async () => {}),
    },
    workspaces: {
      list: {
        getSnapshot: () => ({ phase: 'ready', items: [{ workspaceId: 'workspace', sessionIds: [], createdAt: '2026-01-01' }] }),
        subscribe: () => () => {},
      },
    },
    uiWorkspace: {
      openSession: vi.fn(),
      openWorkspace: vi.fn(async (_id: string, beforeOpen: (id: string) => void) => beforeOpen('new-session')),
    },
    conversation: { input: { requestDraftInitialization: vi.fn<LaunchContext['conversation']['input']['requestDraftInitialization']>(() => 'applied') } },
  } satisfies LaunchContext;
  const fetch = vi.fn(async (_path: string, options: RequestInit) => options.method === 'DELETE'
    ? new Response(null, { status: 204 })
    : Response.json({ intent: { intent: 'new', prompt: 'Pending draft' }, receipt: 'launch-receipt' }));
  vi.stubGlobal('fetch', fetch);
  const receipts = createLaunchReceiptStore();
  const ready = () => {
    sessions.phase = 'ready';
    for (const listener of listeners) listener();
  };
  return { ctx, fetch, ready, listeners, binding, receipts };
}

describe('restoring a workspace launch in the browser', () => {
  it('waits for slow startup and acknowledges only after the draft is prepared', async () => {
    const { ctx, fetch, ready, listeners, binding, receipts } = fixture();
    const { completion } = beginLaunchIntentRestore(ctx, receipts);
    await vi.waitFor(() => expect(listeners.size).toBe(1));
    expect(ctx.uiWorkspace.openWorkspace).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    ready();
    await completion;
    expect(ctx.conversation.input.requestDraftInitialization).toHaveBeenCalledWith(binding, { prompt: 'Pending draft', whenDraftExists: 'replace' });
    expect(fetch).toHaveBeenLastCalledWith('/office-launch-intent', expect.objectContaining({
      method: 'DELETE', headers: { 'x-office-launch-receipt': 'launch-receipt' },
    }));
    expect(listeners.size).toBe(0);
  });

  it('keeps restoration pending beyond one minute of native-store hydration', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, ready, receipts } = fixture();
      let lockRequests = 0;
      const locks = { async request<T>(_name: string, _options: { signal: AbortSignal }, callback: () => Promise<T>): Promise<T> { lockRequests += 1; return callback(); } };
      const restore = beginLaunchIntentRestore(ctx, receipts, locks);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(ctx.uiWorkspace.openWorkspace).not.toHaveBeenCalled();
      expect(lockRequests).toBe(0);
      ready();
      await restore.completion;
      expect(lockRequests).toBe(1);
      expect(ctx.uiWorkspace.openWorkspace).toHaveBeenCalledTimes(1);
      expect(ctx.conversation.input.requestDraftInitialization).toHaveBeenCalledTimes(1);
      restore.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([['schedule', 'schedules'], ['properties', 'estate-properties'], ['email', 'dsh-email.workbench']])('opens the %s panel without waiting for native stores', async (intent, panel) => {
    const { ctx, fetch, receipts } = fixture();
    const launch = { intent: { intent }, receipt: 'panel-receipt' };
    fetch.mockResolvedValueOnce(Response.json(launch));
    fetch.mockResolvedValueOnce(Response.json(launch));
    await beginLaunchIntentRestore(ctx, receipts, undefined).completion;
    expect(ctx.layout.selectPanel).toHaveBeenCalledExactlyOnceWith(panel);
    expect(fetch.mock.calls[2]?.[1]).toMatchObject({ method: 'DELETE' });
    expect(ctx.uiWorkspace.openWorkspace).not.toHaveBeenCalled();
  });

  it('leaves the workspace open for an empty launch', async () => {
    const { ctx, fetch, receipts } = fixture();
    fetch.mockResolvedValueOnce(Response.json({ intent: null }));
    await beginLaunchIntentRestore(ctx, receipts, undefined).completion;
    expect(ctx.layout.selectPanel).not.toHaveBeenCalled();
    expect(ctx.uiWorkspace.openWorkspace).not.toHaveBeenCalled();
  });

  it('rechecks a replaced browser-session receipt under the lock before applying', async () => {
    const { ctx, fetch, ready, receipts } = fixture();
    let reads = 0;
    fetch.mockImplementation(async (_path: string, options: RequestInit) => {
      if (options.method === 'DELETE') return new Response(null, { status: 204 });
      reads += 1;
      if (reads === 1) return Response.json({ intent: { intent: 'new', prompt: 'Old draft' }, receipt: 'old-receipt' });
      return Response.json({ intent: { intent: 'new', prompt: 'Replacement draft' }, receipt: 'new-receipt' });
    });
    let lockRequests = 0;
    const locks = { async request<T>(_name: string, _options: { signal: AbortSignal }, callback: () => Promise<T>): Promise<T> { lockRequests += 1; return callback(); } };
    const restore = beginLaunchIntentRestore(ctx, receipts, locks);
    ready();
    await restore.completion;
    expect(lockRequests).toBe(2);
    expect(ctx.conversation.input.requestDraftInitialization).toHaveBeenCalledTimes(1);
    expect(ctx.conversation.input.requestDraftInitialization).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ prompt: 'Replacement draft' }));
  });

  it('leaves the launch pending if draft preparation is blocked or navigation is superseded', async () => {
    const { ctx, fetch, ready, receipts } = fixture();
    ready();
    ctx.conversation.input.requestDraftInitialization.mockReturnValueOnce('blocked');
    await expect(beginLaunchIntentRestore(ctx, receipts).completion).rejects.toThrow('Could not prepare');
    ctx.uiWorkspace.openWorkspace.mockResolvedValueOnce(undefined);
    await expect(beginLaunchIntentRestore(ctx, receipts).completion).rejects.toThrow('superseded');
    expect(fetch.mock.calls.some(([, options]) => options.method === 'DELETE')).toBe(false);
  });

  it('retries a lost acknowledgement without applying the draft twice', async () => {
    const { ctx, fetch, ready } = fixture();
    ready();
    let saved: string | null = null;
    const storage = {
      getItem: vi.fn(() => saved),
      setItem: vi.fn((_key: string, value: string) => { saved = value; }),
    };
    let acknowledgements = 0;
    fetch.mockImplementation(async (_path: string, options: RequestInit) => {
      if (options.method !== 'DELETE') return Response.json({ intent: { intent: 'new', prompt: 'Pending draft' }, receipt: 'launch-receipt' });
      acknowledgements += 1;
      return acknowledgements === 1 ? Response.json({ error: 'temporary failure' }, { status: 503 }) : new Response(null, { status: 204 });
    });

    await expect(beginLaunchIntentRestore(ctx, createLaunchReceiptStore(storage)).completion).rejects.toThrow('acknowledge');
    expect(ctx.uiWorkspace.openWorkspace).toHaveBeenCalledTimes(1);
    expect(ctx.conversation.input.requestDraftInitialization).toHaveBeenCalledTimes(1);

    // A new store represents a reload or another tab sharing the same origin.
    await beginLaunchIntentRestore(ctx, createLaunchReceiptStore(storage)).completion;
    expect(ctx.uiWorkspace.openWorkspace).toHaveBeenCalledTimes(1);
    expect(ctx.conversation.input.requestDraftInitialization).toHaveBeenCalledTimes(1);
    expect(acknowledgements).toBe(2);
  });

  it('falls back to session storage when local storage accepts reads but rejects writes', async () => {
    const { ctx, fetch, ready } = fixture();
    ready();
    let sessionValue: string | null = null;
    const localStorage = {
      getItem: vi.fn(() => null),
      setItem: vi.fn(() => { throw new Error('Quota exceeded'); }),
    };
    const sessionStorage = {
      getItem: vi.fn(() => sessionValue),
      setItem: vi.fn((_key: string, value: string) => { sessionValue = value; }),
    };
    let acknowledgements = 0;
    fetch.mockImplementation(async (_path: string, options: RequestInit) => {
      if (options.method !== 'DELETE') return Response.json({ intent: { intent: 'new', prompt: 'Pending draft' }, receipt: 'launch-receipt' });
      acknowledgements += 1;
      return acknowledgements === 1 ? Response.json({ error: 'temporary failure' }, { status: 503 }) : new Response(null, { status: 204 });
    });

    const storage = [localStorage, sessionStorage];
    await expect(beginLaunchIntentRestore(ctx, createLaunchReceiptStore(storage)).completion).rejects.toThrow('acknowledge');
    expect(sessionValue).not.toBeNull();

    await beginLaunchIntentRestore(ctx, createLaunchReceiptStore(storage)).completion;
    expect(ctx.uiWorkspace.openWorkspace).toHaveBeenCalledTimes(1);
    expect(ctx.conversation.input.requestDraftInitialization).toHaveBeenCalledTimes(1);
    expect(acknowledgements).toBe(2);
  });

  it('bounds and expires opaque applied-receipt storage', () => {
    let now = 1_800_000_000_000;
    let saved = '[]';
    const storage = { getItem: vi.fn(() => saved), setItem: vi.fn((_key: string, value: string) => { saved = value; }) };
    const receipts = createLaunchReceiptStore(storage, () => now);
    for (let index = 0; index < 40; index += 1) receipts.mark(`receipt-${String(index).padStart(3, '0')}`);
    expect(JSON.parse(saved)).toHaveLength(16);
    expect(receipts.has('receipt-039')).toBe(true);
    now += 25 * 60 * 60 * 1000;
    expect(receipts.has('receipt-039')).toBe(false);
  });
});
