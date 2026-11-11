import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LaunchContext } from '../packages/hosted-office/src/client/launch-intent.js';
import type { DraftSnapshot } from '../apps/gateway/public/private-drafts.js';
// Keep DOM-dependent browser modules out of the Worker's TypeScript programme.
const browserModule = '../packages/hosted-office/src/client/native-drafts.js';
const { installNativeDraftRecovery } = await import(browserModule) as {
  installNativeDraftRecovery(
    context: LaunchContext,
    identity: () => { userId: string; organisationId: string } | null,
    subscribe: (listener: () => void) => () => void,
  ): () => void;
};

type ScheduleEntry = { draft: Record<string, unknown>; initial: Record<string, unknown> };
const scheduleModule = '../packages/hosted-office/src/client/native-schedule-drafts.js';
const { createScheduleDraftManager } = await import(scheduleModule) as {
  createScheduleDraftManager(
    identity: { userId: string; organisationId: string },
    root: { prepend: () => void },
    actions: { setDraft: (key: string, entry: ScheduleEntry) => void; clearDraft: (key: string) => void },
  ): {
    update(store: Record<string, ScheduleEntry>, nativeDefaultWorkspace?: string): void;
    defaultWorkspace(path: string): boolean;
    dispose(): void;
  };
};

const doubles = vi.hoisted(() => ({
  factory: vi.fn(), purge: vi.fn(async () => {}), localDraftIds: vi.fn(async (): Promise<string[]> => []),
}));
vi.mock('../apps/gateway/public/private-drafts.js', () => ({
  createDraftController: doubles.factory,
  purgeExpiredLocalDrafts: doubles.purge,
  localDraftIds: doubles.localDraftIds,
  clearLocalDrafts: vi.fn(),
  clearNativeComposerDrafts: vi.fn(),
}));

afterEach(() => { vi.unstubAllGlobals(); doubles.factory.mockReset(); });

function fixture() {
  const callbacks = new Set<() => void>();
  const sessionCallbacks = new Set<() => void>();
  const inputCallbacks = new Set<() => void>();
  let identity: { userId: string; organisationId: string } | null = null;
  let state = { draft: '', phase: 'plain', attachmentIds: [] };
  let finishFlush: (() => void) | undefined;
  const controller = {
    restore: vi.fn<() => Promise<DraftSnapshot | null>>(async () => null),
    change: vi.fn(), snapshot: vi.fn(() => null), resolveConflict: vi.fn(), committed: vi.fn(async () => {}),
    flush: vi.fn(() => new Promise<void>(resolve => { finishFlush = resolve; })),
    dispose: vi.fn(),
  };
  doubles.factory.mockReturnValue(controller);
  const node = () => ({
    dataset: {}, hidden: false, textContent: '', setAttribute: vi.fn(),
    append: vi.fn(), remove: vi.fn(),
  });
  const seat = node();
  const composer = { dataset: { conversationSession: 'retained-session' }, querySelector: () => seat };
  vi.stubGlobal('document', { body: {}, querySelector: () => composer, createElement: node });
  vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { callback(); return 1; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const subscribe = (listeners: Set<() => void>) => (callback: () => void) => {
    listeners.add(callback);
    return () => { listeners.delete(callback); };
  };
  const scope = {};
  const setDraft = vi.fn();
  const ctx = {
    sessions: { list: { subscribe: subscribe(sessionCallbacks) }, binding: vi.fn(() => ({ ctx: scope })) },
    conversation: {
      input: { for: vi.fn((value: unknown) => {
        expect(value).toBe(scope);
        return { state: { getSnapshot: () => state, subscribe: subscribe(inputCallbacks) }, setDraft };
      }) },
    },
  } as unknown as LaunchContext;
  return {
    controller, callbacks, inputCallbacks, setDraft,
    install: () => installNativeDraftRecovery(ctx, () => identity, subscribe(callbacks)),
    authenticate() {
      identity = { userId: 'alice', organisationId: 'agency' };
      for (const callback of callbacks) callback();
    },
    type(text: string) {
      state = { ...state, draft: text };
      for (const callback of inputCallbacks) callback();
    },
    finish: () => finishFlush?.(),
  };
}

describe('native composer draft lifecycle', () => {
  it('attaches when account context arrives after an existing composer mounted', async () => {
    const test = fixture();
    const dispose = test.install();
    expect(doubles.factory).not.toHaveBeenCalled();
    test.authenticate();
    expect(doubles.factory).toHaveBeenCalledWith(expect.objectContaining({ id: 'chat:retained-session' }));
    await Promise.resolve();
    test.type('A new note');
    expect(test.controller.change).toHaveBeenCalledWith({ text: 'A new note' });
    dispose();
    expect(test.callbacks.size).toBe(0);
    expect(test.inputCallbacks.size).toBe(0);
    test.finish();
  });

  it('does not resurrect saved text when a user types and clears while recovery is pending', async () => {
    const test = fixture();
    let recovered: ((value: DraftSnapshot | null) => void) | undefined;
    test.controller.restore.mockImplementationOnce(() => new Promise(resolve => { recovered = resolve; }));
    test.authenticate();
    const dispose = test.install();
    test.type('Already sent or deliberately cleared');
    test.type('');
    recovered?.({ data: { text: 'Old recovered content' }, revision: crypto.randomUUID(), writeId: crypto.randomUUID(), baseRevision: null, dirty: false });
    await Promise.resolve();
    expect(test.setDraft).not.toHaveBeenCalled();
    dispose();
    test.finish();
  });

  it('flushes the final edit before disposing during navigation', async () => {
    const test = fixture();
    test.authenticate();
    const dispose = test.install();
    await Promise.resolve();
    test.type('Typed immediately before navigation');
    dispose();
    expect(test.controller.flush).toHaveBeenCalledOnce();
    expect(test.controller.dispose).not.toHaveBeenCalled();
    test.finish();
    await vi.waitFor(() => expect(test.controller.dispose).toHaveBeenCalledOnce());
  });
});

function scheduleFixture() {
  const controller = {
    restore: vi.fn<() => Promise<DraftSnapshot | null>>(async () => null),
    change: vi.fn(), snapshot: vi.fn(() => null), committed: vi.fn(async () => {}),
    flush: vi.fn(async () => {}), dispose: vi.fn(),
  };
  doubles.factory.mockReturnValue(controller);
  vi.stubGlobal('document', { createElement: () => ({
    dataset: {}, hidden: false, textContent: '', setAttribute: vi.fn(), remove: vi.fn(),
  }) });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ drafts: [] })));
  const actions = { setDraft: vi.fn(), clearDraft: vi.fn() };
  const manager = createScheduleDraftManager({ userId: 'alice', organisationId: 'agency' }, { prepend() {} }, actions);
  const initial = {
    title: '', prompt: '', frequency: 'once', interval: '1', start: '2026-11-11T10:00:00', timeZone: 'Europe/Dublin',
    rrule: '', dailyTime: '10:00', target: 'new_once', sessionId: '', cwd: '', weekdays: [3], monthDay: 11,
  };
  return { controller, actions, manager, initial };
}

describe('native schedule draft lifecycle', () => {
  it('ignores the native seed and automatic workspace but saves an explicit workspace change', () => {
    const { controller, manager, initial } = scheduleFixture();
    try {
      manager.update({ new: { initial, draft: initial } }, '/workspace');
      manager.update({ new: { initial, draft: { ...initial, cwd: '/workspace' } } }, '/workspace');
      expect(manager.defaultWorkspace('/workspace/current')).toBe(true);
      manager.update({ new: { initial, draft: { ...initial, cwd: '/workspace/current' } } }, '/workspace');
      expect(doubles.factory).not.toHaveBeenCalled();

      // Returning to the native default is an explicit edit after the wrapper chose another workspace.
      const chosen = { initial, draft: { ...initial, cwd: '/workspace' } };
      manager.update({ new: chosen }, '/workspace');
      expect(controller.change).toHaveBeenCalledExactlyOnceWith(chosen, null);
      manager.update({});
      expect(controller.committed).toHaveBeenCalledOnce();
    } finally { manager.dispose(); }
  });

  it('retains a time-only edit without a title or instructions', () => {
    const { controller, manager, initial } = scheduleFixture();
    try {
      expect(manager.defaultWorkspace('/workspace/current')).toBe(true);
      const timed = { initial, draft: { ...initial, cwd: '/workspace/current', start: '2026-11-11T12:00:00' } };
      manager.update({ new: timed }, '/workspace');
      expect(controller.change).toHaveBeenCalledExactlyOnceWith(timed, null);
      expect(manager.defaultWorkspace('/workspace/current')).toBe(false);
    } finally { manager.dispose(); }
  });

  it('restores an existing draft even if workspace setup already populated the native editor', async () => {
    doubles.localDraftIds.mockResolvedValueOnce(['schedule:new']);
    const { controller, actions, manager, initial } = scheduleFixture();
    try {
      const stored = { initial, draft: { ...initial, title: 'A recovered schedule', cwd: '/workspace/other' } };
      controller.restore.mockResolvedValueOnce({ data: stored, revision: 'revision', writeId: 'write-id', baseRevision: null, dirty: false });
      expect(manager.defaultWorkspace('/workspace/current')).toBe(true);
      manager.update({ new: { initial, draft: { ...initial, cwd: '/workspace/current' } } }, '/workspace');
      expect(controller.change).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(actions.setDraft).toHaveBeenCalledExactlyOnceWith('new', stored));
      expect(manager.defaultWorkspace('/workspace/current')).toBe(false);
    } finally { manager.dispose(); }
  });
});
