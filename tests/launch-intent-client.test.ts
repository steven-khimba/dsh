import { describe, expect, it, vi } from 'vitest';
import {
  beginLaunchIntentRestore,
  createLaunchReceiptStore,
  freshPropertySessionRequest,
  hasNativePropertyBootstrapBoundary,
  NATIVE_PROPERTY_BOOTSTRAP_EVENT_COUNT,
  resolvePrivateWorkspace,
  type LaunchContext,
} from '../packages/hosted-office/src/client/launch-intent.js';

function fixture() {
  const listeners = new Set<() => void>();
  const sessions: { phase: string; byId: Record<string, { updatedAt: number } | undefined> } = { phase: 'loading', byId: {} };
  const mountedListeners = new Set<() => void>();
  let mounted: string | undefined;
  const binding = {};
  let layoutNavigation = new AbortController();
  const selectPanel = vi.fn((_id: string | null) => { layoutNavigation.abort(); });
  const ctx = {
    layout: {
      selectPanel,
      beginNavigation: vi.fn(() => {
        layoutNavigation.abort();
        layoutNavigation = new AbortController();
        return layoutNavigation.signal;
      }),
    },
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
      create: vi.fn(async (options: { workspaceId: string; sessionId?: string }) => {
        const sessionId = options.sessionId ?? 'fresh-session';
        sessions.byId[sessionId] = { updatedAt: Date.now() };
        return sessionId;
      }),
    },
    workspaces: {
      list: {
        getSnapshot: () => ({ phase: 'ready', items: [{ workspaceId: 'workspace', sessionIds: [], createdAt: '2026-01-01' }] }),
        subscribe: () => () => {},
      },
      create: vi.fn(async () => ({ workspaceId: 'workspace', sessionIds: [], createdAt: '2026-01-01' })),
      initializeDefault: vi.fn(async () => undefined),
    },
    uiWorkspace: {
      openSession: vi.fn((id: string) => {
        mounted = id;
        for (const listener of mountedListeners) listener();
      }),
      openWorkspace: vi.fn(async (_id: string, beforeOpen: (id: string) => void) => beforeOpen('new-session')),
    },
    sidebarRight: {
      mounted: {
        getSnapshot: () => mounted,
        subscribe: (listener: () => void) => {
          mountedListeners.add(listener);
          return () => { mountedListeners.delete(listener); };
        },
      },
      openTab: vi.fn(),
    },
    conversation: { input: { requestDraftInitialization: vi.fn<LaunchContext['conversation']['input']['requestDraftInitialization']>(() => 'applied') } },
    accountNavigation: undefined as LaunchContext['accountNavigation'],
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

function mockLostAcknowledgement(fetch: ReturnType<typeof fixture>['fetch']) {
  let acknowledgements = 0;
  fetch.mockImplementation(async (_path: string, options: RequestInit) => {
    if (options.method !== 'DELETE') return Response.json({ intent: { intent: 'new', prompt: 'Pending draft' }, receipt: 'launch-receipt' });
    acknowledgements += 1;
    return acknowledgements === 1 ? Response.json({ error: 'temporary failure' }, { status: 503 }) : new Response(null, { status: 204 });
  });
  return () => acknowledgements;
}

describe('restoring a workspace launch in the browser', () => {
  it('binds the off-file valuation draft privately and keeps an existing composer draft', async () => {
    const { ctx, fetch, ready, receipts, binding } = fixture();
    ready();
    const prompt = '/property-valuation\nUse supplied subject.';
    const launch = { intent: { intent: 'valuation', valuationId: 'case-id', valuationRevision: 3 }, receipt: 'valuation-receipt' };
    ctx.conversation.input.requestDraftInitialization.mockReturnValue('preserved');
    fetch.mockImplementation(async (path, options) => {
      if (options.method === 'DELETE') return new Response(null, { status: 204 });
      const match = /^\/sessions\/([^/]+)\/valuation-binding$/u.exec(path);
      if (match) {
        expect(JSON.parse(String(options.body))).toEqual({ receipt: launch.receipt });
        return Response.json({ sessionId: match[1], prompt });
      }
      return Response.json(launch);
    });
    await expect(beginLaunchIntentRestore(ctx, receipts, undefined).completion).resolves.toBe(true);
    const candidate = ctx.sessions.create.mock.calls[0]?.[0].sessionId;
    expect(candidate).toBeTruthy();
    expect(ctx.conversation.input.requestDraftInitialization).toHaveBeenCalledExactlyOnceWith(binding, { prompt, whenDraftExists: 'keep' });
    expect(ctx.uiWorkspace.openSession).toHaveBeenCalledExactlyOnceWith(candidate);
    expect(ctx.sidebarRight.openTab).not.toHaveBeenCalled();
  });

  it('waits for native workspace hydration before selecting a private workspace', async () => {
    const sessionListeners = new Set<() => void>();
    const workspaceListeners = new Set<() => void>();
    const sessions = { phase: 'loading', byId: {} };
    const workspaces: { phase: string; items: Array<{ workspaceId: string; sessionIds: string[]; createdAt: string }> } = {
      phase: 'loading', items: [],
    };
    const ctx = {
      sessions: {
        list: {
          getSnapshot: () => sessions,
          subscribe: (listener: () => void) => {
            sessionListeners.add(listener);
            return () => { sessionListeners.delete(listener); };
          },
        },
      },
      workspaces: {
        list: {
          getSnapshot: () => workspaces,
          subscribe: (listener: () => void) => {
            workspaceListeners.add(listener);
            return () => { workspaceListeners.delete(listener); };
          },
        },
        create: vi.fn(async () => ({ workspaceId: 'created', sessionIds: [], createdAt: '2026-11-12T00:00:00Z' })),
        initializeDefault: vi.fn(async () => undefined),
      },
    };
    const pending = resolvePrivateWorkspace(ctx, new AbortController().signal);
    await vi.waitFor(() => expect(sessionListeners.size).toBe(1));
    sessions.phase = 'ready';
    for (const listener of sessionListeners) listener();
    await vi.waitFor(() => expect(workspaceListeners.size).toBe(1));
    workspaces.phase = 'ready';
    workspaces.items = [{ workspaceId: 'hydrated', sessionIds: [], createdAt: '2026-11-12T00:00:00Z' }];
    for (const listener of workspaceListeners) listener();

    await expect(pending).resolves.toMatchObject({ workspaceId: 'hydrated' });
    expect(ctx.workspaces.initializeDefault).not.toHaveBeenCalled();
    expect(sessionListeners.size).toBe(0);
    expect(workspaceListeners.size).toBe(0);
  });

  it('initialises a native default only after a hydrated workspace list is genuinely empty', async () => {
    const initialized = { workspaceId: 'native-default', sessionIds: [], createdAt: '2026-11-12T00:00:00Z' };
    const initializeDefault = vi.fn(async () => initialized);
    const ctx = {
      sessions: { list: { getSnapshot: () => ({ phase: 'ready', byId: {} }), subscribe: () => () => {} } },
      workspaces: {
        list: { getSnapshot: () => ({ phase: 'ready', items: [] }), subscribe: () => () => {} },
        create: vi.fn(async () => initialized),
        initializeDefault,
      },
    };

    await expect(resolvePrivateWorkspace(ctx, new AbortController().signal))
      .resolves.toEqual(initialized);
    expect(initializeDefault).toHaveBeenCalledTimes(1);
  });

  it('cancels a private workspace hydration wait without creating a fallback', async () => {
    const initializeDefault = vi.fn(async () => undefined);
    const controller = new AbortController();
    const ctx = {
      sessions: { list: { getSnapshot: () => ({ phase: 'loading', byId: {} }), subscribe: () => () => {} } },
      workspaces: {
        list: { getSnapshot: () => ({ phase: 'loading', items: [] }), subscribe: () => () => {} },
        create: vi.fn(async () => ({ workspaceId: 'created', sessionIds: [], createdAt: '2026-11-12T00:00:00Z' })),
        initializeDefault,
      },
    };
    const pending = resolvePrivateWorkspace(ctx, controller.signal);
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(initializeDefault).not.toHaveBeenCalled();
  });

  it('idempotently resolves the hosted /workspace when native default initialisation is ineligible', async () => {
    const created = { workspaceId: 'registered-workspace', sessionIds: [], createdAt: '2026-11-12T00:00:00Z' };
    const create = vi.fn(async () => created);
    const ctx = {
      sessions: { list: { getSnapshot: () => ({ phase: 'ready', byId: {} }), subscribe: () => () => {} } },
      workspaces: {
        list: { getSnapshot: () => ({ phase: 'ready', items: [] }), subscribe: () => () => {} },
        initializeDefault: vi.fn(async () => undefined),
        create,
      },
    };

    await expect(resolvePrivateWorkspace(ctx, new AbortController().signal)).resolves.toEqual(created);
    expect(create).toHaveBeenCalledExactlyOnceWith({ path: '/workspace' });
  });

  it('forces property starts to create a new native conversation instead of reusing a blank one', () => {
    expect(freshPropertySessionRequest('workspace', () => 'new-property-session'))
      .toEqual({ workspaceId: 'workspace', sessionId: 'new-property-session' });
    expect(NATIVE_PROPERTY_BOOTSTRAP_EVENT_COUNT).toBe(3);
    expect(hasNativePropertyBootstrapBoundary({ boundEventSeq: 3 })).toBe(true);
    expect(hasNativePropertyBootstrapBoundary({ boundEventSeq: 0 })).toBe(false);
  });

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
      method: 'DELETE', headers: expect.objectContaining({
        'x-office-launch-receipt': 'launch-receipt',
        'x-office-launch-claim': expect.stringMatching(/^[0-9a-f-]{36}$/u),
      }),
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
    await expect(beginLaunchIntentRestore(ctx, receipts, undefined).completion).resolves.toBe(true);
    expect(ctx.layout.selectPanel).toHaveBeenCalledExactlyOnceWith(panel);
    expect(fetch.mock.calls[2]?.[1]).toMatchObject({ method: 'DELETE' });
    expect(ctx.uiWorkspace.openWorkspace).not.toHaveBeenCalled();
  });

  it('opens an exact account destination while native stores are loading without creating a conversation', async () => {
    const { ctx, fetch, listeners, receipts } = fixture();
    const open = vi.fn(async (_section: unknown, _destination: unknown, signal: AbortSignal) => {
      signal.throwIfAborted();
      ctx.layout.selectPanel('people');
    });
    ctx.accountNavigation = { open };
    const launch = {
      intent: { intent: 'account', section: 'people', destination: '#people/org-a/person-1' },
      receipt: 'account-panel-receipt',
    };
    fetch.mockImplementation(async (_path: string, options: RequestInit) => options.method === 'DELETE'
      ? new Response(null, { status: 204 })
      : Response.json(launch));

    const restore = beginLaunchIntentRestore(ctx, receipts, undefined);
    await restore.completion;

    expect(open).toHaveBeenCalledExactlyOnceWith('people', '#people/org-a/person-1', expect.any(AbortSignal));
    expect(ctx.layout.selectPanel).toHaveBeenCalledExactlyOnceWith('people');
    expect(listeners.size).toBe(0);
    expect(ctx.sessions.refresh).not.toHaveBeenCalled();
    expect(ctx.sessions.create).not.toHaveBeenCalled();
    expect(ctx.uiWorkspace.openSession).not.toHaveBeenCalled();
    expect(ctx.uiWorkspace.openWorkspace).not.toHaveBeenCalled();
    expect(ctx.conversation.input.requestDraftInitialization).not.toHaveBeenCalled();
  });

  it('fences persisted-session hydration and lets later user navigation supersede the account launch', async () => {
    const { ctx, fetch, ready, receipts } = fixture();
    let selected = 'conversation';
    ctx.layout.selectPanel.mockImplementation((panel: string | null) => { selected = panel ?? 'conversation'; });
    const persistedNavigation = ctx.layout.beginNavigation();
    const hydrateSelection = Promise.resolve().then(async () => {
      await new Promise<void>(resolve => { ctx.sessions.list.subscribe(resolve); });
      if (!persistedNavigation.aborted) selected = 'persisted-conversation';
    });
    ctx.accountNavigation = {
      open: vi.fn(async (_section, _destination, signal) => {
        signal.throwIfAborted();
        ctx.layout.selectPanel('today');
      }),
    };
    const launch = {
      intent: { intent: 'account', section: 'today', destination: '#today' },
      receipt: 'account-hydration-fence',
    };
    fetch.mockImplementation(async (_path: string, options: RequestInit) => options.method === 'DELETE'
      ? new Response(null, { status: 204 })
      : Response.json(launch));

    await beginLaunchIntentRestore(ctx, receipts, undefined).completion;
    expect(selected).toBe('today');
    expect(persistedNavigation.aborted).toBe(true);
    ctx.layout.selectPanel('settings');
    ready();
    await hydrateSelection;

    expect(selected).toBe('settings');
    expect(ctx.sessions.refresh).not.toHaveBeenCalled();
    expect(ctx.sessions.create).not.toHaveBeenCalled();
    expect(ctx.uiWorkspace.openWorkspace).not.toHaveBeenCalled();
  });

  it('does not let delayed account-panel registration override newer user navigation', async () => {
    const { ctx, fetch, receipts } = fixture();
    let releasePanel!: () => void;
    const panelRegistered = new Promise<void>(resolve => { releasePanel = resolve; });
    const open = vi.fn(async (_section: unknown, _destination: unknown, signal: AbortSignal) => {
      await panelRegistered;
      signal.throwIfAborted();
      ctx.layout.selectPanel('today');
    });
    ctx.accountNavigation = { open };
    const launch = {
      intent: { intent: 'account', section: 'today', destination: '#today' },
      receipt: 'delayed-account-panel',
    };
    fetch.mockImplementation(async (_path: string, options: RequestInit) => options.method === 'DELETE'
      ? new Response(null, { status: 204 })
      : Response.json(launch));

    const restore = beginLaunchIntentRestore(ctx, receipts, undefined);
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    ctx.layout.selectPanel('settings');
    releasePanel();

    await expect(restore.completion).resolves.toBe(true);
    expect(ctx.layout.selectPanel).toHaveBeenCalledExactlyOnceWith('settings');
    expect(fetch.mock.calls.some(([, options]) => options.method === 'DELETE')).toBe(true);
  });

  it('reapplies a static account destination after a lost acknowledgement and page reload', async () => {
    const first = fixture();
    first.ready();
    const firstOpen = vi.fn(async () => {});
    first.ctx.accountNavigation = { open: firstOpen };
    let saved: string | null = null;
    const storage = {
      getItem: vi.fn(() => saved),
      setItem: vi.fn((_key: string, value: string) => { saved = value; }),
    };
    let acknowledgements = 0;
    const launch = { intent: { intent: 'account', section: 'settings', destination: '#settings' }, receipt: 'static-ack-receipt' };
    const respond = async (_path: string, options: RequestInit) => {
      if (options.method !== 'DELETE') return Response.json(launch);
      acknowledgements += 1;
      return acknowledgements === 1
        ? Response.json({ error: 'temporary failure' }, { status: 503 })
        : new Response(null, { status: 204 });
    };
    first.fetch.mockImplementation(respond);

    await expect(beginLaunchIntentRestore(first.ctx, createLaunchReceiptStore(storage), undefined).completion).rejects.toThrow('acknowledge');

    const reloaded = fixture();
    reloaded.ready();
    const reloadedOpen = vi.fn(async () => {});
    reloaded.ctx.accountNavigation = { open: reloadedOpen };
    reloaded.fetch.mockImplementation(respond);
    await beginLaunchIntentRestore(reloaded.ctx, createLaunchReceiptStore(storage), undefined).completion;

    expect(firstOpen).toHaveBeenCalledTimes(1);
    expect(reloadedOpen).toHaveBeenCalledExactlyOnceWith('settings', '#settings', expect.any(AbortSignal));
    expect(acknowledgements).toBe(2);
  });

  it('leaves an unavailable account destination pending for safe retry', async () => {
    const { ctx, fetch, ready, receipts } = fixture();
    ready();
    ctx.accountNavigation = { open: vi.fn(async () => { throw new Error('The account destination is unavailable.'); }) };
    const launch = { intent: { intent: 'account', section: 'people', destination: '#people/org-a/person-1' }, receipt: 'denied-panel-receipt' };
    fetch.mockImplementation(async () => Response.json(launch));

    await expect(beginLaunchIntentRestore(ctx, receipts, undefined).completion).rejects.toThrow('unavailable');

    expect(fetch.mock.calls.some(([, options]) => options.method === 'DELETE')).toBe(false);
    expect(ctx.uiWorkspace.openSession).not.toHaveBeenCalled();
    expect(ctx.uiWorkspace.openWorkspace).not.toHaveBeenCalled();
  });

  it('leaves the workspace open for an empty launch', async () => {
    const { ctx, fetch, receipts } = fixture();
    fetch.mockResolvedValueOnce(Response.json({ intent: null }));
    await expect(beginLaunchIntentRestore(ctx, receipts, undefined).completion).resolves.toBe(false);
    expect(ctx.layout.selectPanel).not.toHaveBeenCalled();
    expect(ctx.uiWorkspace.openWorkspace).not.toHaveBeenCalled();
  });

  it('initialises and opens a workspace when a new launch starts from a hydrated empty account', async () => {
    const { ctx, fetch, ready, receipts } = fixture();
    const initialized = { workspaceId: 'native-default', sessionIds: [], createdAt: '2026-11-13T00:00:00Z' };
    ctx.workspaces.list.getSnapshot = () => ({ phase: 'ready', items: [] });
    ctx.workspaces.initializeDefault.mockImplementation(async () => initialized as never);
    ready();

    await beginLaunchIntentRestore(ctx, receipts, undefined).completion;

    expect(ctx.workspaces.initializeDefault).toHaveBeenCalledTimes(1);
    expect(ctx.uiWorkspace.openWorkspace).toHaveBeenCalledExactlyOnceWith('native-default', expect.any(Function));
    expect(fetch.mock.calls.some(([, options]) => options.method === 'DELETE')).toBe(true);
  });

  it('waits for an active server claim and takes over after its bounded lease', async () => {
    vi.useFakeTimers();
    try {
    const { ctx, fetch, ready, receipts } = fixture();
    ready();
    let claimAttempts = 0;
    fetch.mockImplementation(async (_path: string, options: RequestInit) => {
      if (options.method === 'DELETE') return new Response(null, { status: 204 });
      const claimed = new Headers(options.headers).has('x-office-launch-claim');
      if (claimed) claimAttempts += 1;
      return Response.json({
        intent: { intent: 'new', prompt: 'Owned elsewhere' }, receipt: 'shared-receipt',
        ...(claimed ? { claimed: claimAttempts > 1, ...(claimAttempts === 1 ? { retryAfterMs: 1000 } : {}) } : {}),
      });
    });

    const restore = beginLaunchIntentRestore(ctx, receipts, undefined);
    await vi.advanceTimersByTimeAsync(999);
    expect(ctx.uiWorkspace.openWorkspace).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(restore.completion).resolves.toBe(true);

    expect(claimAttempts).toBe(2);
    expect(ctx.uiWorkspace.openWorkspace).toHaveBeenCalledTimes(1);
    expect(ctx.conversation.input.requestDraftInitialization).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels while waiting for another tab claim instead of taking over later', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, fetch, ready, receipts } = fixture();
      ready();
      fetch.mockImplementation(async (_path: string, options: RequestInit) => Response.json({
        intent: { intent: 'new', prompt: 'Owned elsewhere' }, receipt: 'shared-receipt',
        ...(new Headers(options.headers).has('x-office-launch-claim') ? { claimed: false, retryAfterMs: 60_000 } : {}),
      }));
      const restore = beginLaunchIntentRestore(ctx, receipts, undefined);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      restore.dispose();
      await expect(restore.completion).rejects.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ctx.uiWorkspace.openWorkspace).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers a lost acknowledgement after the prior server claim expires without applying twice', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, fetch, ready } = fixture();
      ready();
      let saved: string | null = null;
      const storage = {
        getItem: vi.fn(() => saved),
        setItem: vi.fn((_key: string, value: string) => { saved = value; }),
      };
      let activeClaim: string | undefined;
      let leaseExpired = false;
      let acknowledgements = 0;
      fetch.mockImplementation(async (_path: string, options: RequestInit) => {
        const headers = new Headers(options.headers);
        const claim = headers.get('x-office-launch-claim') ?? undefined;
        if (options.method === 'DELETE') {
          acknowledgements += 1;
          return acknowledgements === 1
            ? Response.json({ error: 'temporary failure' }, { status: 503 })
            : new Response(null, { status: 204 });
        }
        if (!claim) return Response.json({ intent: { intent: 'new', prompt: 'Pending draft' }, receipt: 'launch-receipt' });
        if (!activeClaim || leaseExpired || activeClaim === claim) {
          activeClaim = claim;
          return Response.json({ intent: { intent: 'new', prompt: 'Pending draft' }, receipt: 'launch-receipt', claimed: true });
        }
        return Response.json({
          intent: { intent: 'new', prompt: 'Pending draft' }, receipt: 'launch-receipt', claimed: false, retryAfterMs: 1000,
        });
      });

      await expect(beginLaunchIntentRestore(ctx, createLaunchReceiptStore(storage), undefined).completion)
        .rejects.toThrow('acknowledge');
      expect(ctx.uiWorkspace.openWorkspace).toHaveBeenCalledTimes(1);

      const retry = beginLaunchIntentRestore(ctx, createLaunchReceiptStore(storage), undefined);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(5));
      leaseExpired = true;
      await vi.advanceTimersByTimeAsync(1000);
      await retry.completion;

      expect(ctx.uiWorkspace.openWorkspace).toHaveBeenCalledTimes(1);
      expect(ctx.conversation.input.requestDraftInitialization).toHaveBeenCalledTimes(1);
      expect(acknowledgements).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('creates and binds a fresh native session before opening a property conversation', async () => {
    const { ctx, fetch, ready, receipts, binding } = fixture();
    ready();
    const launch = {
      intent: {
        intent: 'property',
        propertyId: 'property-1', instructionId: 'instruction-1', propertyRevision: 7, instructionRevision: 2,
        prompt: 'Draft the listing.',
      },
      receipt: 'property-launch-receipt',
    };
    fetch.mockImplementation(async (path: string, options: RequestInit) => {
      if (path === '/office-launch-intent' && options.method === 'POST') return Response.json(launch);
      if (path === '/office-launch-intent' && options.method === 'DELETE') return new Response(null, { status: 204 });
      if (path.startsWith('/sessions/') && path.endsWith('/property-binding')) return Response.json({
        sessionId: path.split('/')[2], propertyId: 'property-1', instructionId: 'instruction-1',
        propertyRevision: 7, instructionRevision: 2, boundEventSeq: 3, bindingMode: 'launch',
      });
      return new Response(null, { status: 404 });
    });

    await beginLaunchIntentRestore(ctx, receipts, undefined).completion;

    expect(ctx.sessions.create).toHaveBeenCalledExactlyOnceWith({
      workspaceId: 'workspace', sessionId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
    });
    expect(ctx.uiWorkspace.openWorkspace).not.toHaveBeenCalled();
    const sessionId = ctx.sessions.create.mock.calls[0]![0].sessionId!;
    expect(fetch).toHaveBeenCalledWith(`/sessions/${sessionId}/property-binding`, expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        propertyId: 'property-1', instructionId: 'instruction-1',
        receipt: 'property-launch-receipt', bindingMode: 'launch',
      }),
    }));
    expect(ctx.conversation.input.requestDraftInitialization).toHaveBeenCalledWith(binding, {
      prompt: 'Draft the listing.', whenDraftExists: 'replace',
    });
    expect(ctx.uiWorkspace.openSession).toHaveBeenCalledWith(sessionId);
    expect(ctx.sidebarRight.openTab).toHaveBeenCalledExactlyOnceWith('property-work');
  });

  it('retries a property bind with the same reserved session after a lost response', async () => {
    const { ctx, fetch, ready } = fixture();
    ready();
    let saved: string | null = null;
    const storage = {
      getItem: vi.fn(() => saved),
      setItem: vi.fn((_key: string, value: string) => { saved = value; }),
    };
    const launch = {
      intent: { intent: 'property', propertyId: 'property-1', propertyRevision: 3 },
      receipt: 'property-launch-receipt',
    };
    let binds = 0;
    fetch.mockImplementation(async (path: string, options: RequestInit) => {
      if (path === '/office-launch-intent' && options.method === 'POST') return Response.json(launch);
      if (path === '/office-launch-intent' && options.method === 'DELETE') return new Response(null, { status: 204 });
      if (path.startsWith('/sessions/') && path.endsWith('/property-binding')) {
        binds += 1;
        if (binds === 1) throw new TypeError('connection reset');
        return Response.json({
          sessionId: path.split('/')[2], propertyId: 'property-1', instructionId: null,
          propertyRevision: 3, instructionRevision: null, boundEventSeq: 3, bindingMode: 'launch',
        });
      }
      return new Response(null, { status: 404 });
    });

    await expect(beginLaunchIntentRestore(ctx, createLaunchReceiptStore(storage), undefined).completion).rejects.toThrow('connection reset');
    expect(ctx.sessions.create).toHaveBeenCalledTimes(1);
    await beginLaunchIntentRestore(ctx, createLaunchReceiptStore(storage), undefined).completion;
    expect(ctx.sessions.create).toHaveBeenCalledTimes(1);
    expect(binds).toBe(2);
  });

  it('reuses a reserved native session when create commits but its response is lost', async () => {
    const { ctx, fetch, ready, binding } = fixture();
    ready();
    let saved: string | null = null;
    const storage = {
      getItem: vi.fn(() => saved),
      setItem: vi.fn((_key: string, value: string) => { saved = value; }),
    };
    const receipts = createLaunchReceiptStore(storage);
    const sessions = ctx.sessions.list.getSnapshot().byId;
    ctx.sessions.create.mockImplementationOnce(async options => {
      sessions[options.sessionId!] = { updatedAt: Date.now() };
      throw new TypeError('connection reset after commit');
    });
    fetch.mockImplementation(async (path: string, options: RequestInit) => {
      if (path === '/office-launch-intent' && options.method === 'POST') return Response.json({
        intent: { intent: 'property', propertyId: 'property-1', propertyRevision: 3, prompt: 'One private draft' },
        receipt: 'property-create-receipt',
      });
      if (path === '/office-launch-intent' && options.method === 'DELETE') return new Response(null, { status: 204 });
      if (path.startsWith('/sessions/') && path.endsWith('/property-binding')) {
        const sessionId = path.split('/')[2]!;
        return Response.json({
          sessionId, propertyId: 'property-1', instructionId: null,
          propertyRevision: 3, instructionRevision: null, boundEventSeq: 3, bindingMode: 'launch',
        });
      }
      return new Response(null, { status: 404 });
    });

    await expect(beginLaunchIntentRestore(ctx, receipts, undefined).completion)
      .rejects.toThrow('connection reset after commit');
    const reserved = (JSON.parse(saved!) as Array<{ sessionId: string }>)[0]!.sessionId;
    expect(sessions[reserved]).toBeDefined();

    await beginLaunchIntentRestore(ctx, createLaunchReceiptStore(storage), undefined).completion;

    expect(ctx.sessions.create).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(`/sessions/${reserved}/property-binding`, expect.objectContaining({ method: 'POST' }));
    expect(ctx.conversation.input.requestDraftInitialization).toHaveBeenCalledExactlyOnceWith(binding, {
      prompt: 'One private draft', whenDraftExists: 'replace',
    });
  });

  it('does not seed or open a property chat when the binding receipt cannot be verified', async () => {
    const { ctx, fetch, ready, receipts } = fixture();
    ready();
    fetch.mockImplementation(async (path: string, options: RequestInit) => {
      if (path === '/office-launch-intent' && options.method === 'POST') return Response.json({
        intent: { intent: 'property', propertyId: 'property-1', propertyRevision: 4, prompt: 'Private draft' },
        receipt: 'property-launch-receipt',
      });
      if (path.startsWith('/sessions/') && path.endsWith('/property-binding')) return Response.json({
        sessionId: path.split('/')[2], propertyId: 'another-property', instructionId: null,
        propertyRevision: 4, instructionRevision: null, boundEventSeq: 3, bindingMode: 'launch',
      });
      return new Response(null, { status: 404 });
    });

    await expect(beginLaunchIntentRestore(ctx, receipts, undefined).completion)
      .rejects.toThrow('binding could not be verified');
    expect(ctx.conversation.input.requestDraftInitialization).not.toHaveBeenCalled();
    expect(ctx.uiWorkspace.openSession).not.toHaveBeenCalled();
    expect(ctx.sidebarRight.openTab).not.toHaveBeenCalled();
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
    const acknowledgements = mockLostAcknowledgement(fetch);

    await expect(beginLaunchIntentRestore(ctx, createLaunchReceiptStore(storage)).completion).rejects.toThrow('acknowledge');
    expect(ctx.uiWorkspace.openWorkspace).toHaveBeenCalledTimes(1);
    expect(ctx.conversation.input.requestDraftInitialization).toHaveBeenCalledTimes(1);

    // A new store represents a reload or another tab sharing the same origin.
    await beginLaunchIntentRestore(ctx, createLaunchReceiptStore(storage)).completion;
    expect(ctx.uiWorkspace.openWorkspace).toHaveBeenCalledTimes(1);
    expect(ctx.conversation.input.requestDraftInitialization).toHaveBeenCalledTimes(1);
    expect(acknowledgements()).toBe(2);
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
    const acknowledgements = mockLostAcknowledgement(fetch);

    const storage = [localStorage, sessionStorage];
    await expect(beginLaunchIntentRestore(ctx, createLaunchReceiptStore(storage)).completion).rejects.toThrow('acknowledge');
    expect(sessionValue).not.toBeNull();

    await beginLaunchIntentRestore(ctx, createLaunchReceiptStore(storage)).completion;
    expect(ctx.uiWorkspace.openWorkspace).toHaveBeenCalledTimes(1);
    expect(ctx.conversation.input.requestDraftInitialization).toHaveBeenCalledTimes(1);
    expect(acknowledgements()).toBe(2);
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
