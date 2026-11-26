import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LaunchContext } from '../packages/hosted-office/src/client/launch-intent.js';
import type { DraftSnapshot, DraftStatus } from '../apps/frontend/src/adapters/private-drafts.js';
import type { DocumentPreviewChat } from '../apps/frontend/src/shared/document-preview.js';
// Keep DOM-dependent browser modules out of the Worker's TypeScript programme.
const browserModule = ['../packages/hosted-office/src/client', 'native-drafts.js'].join('/');
const { captureDocumentPreviewChat, createDraftAction, installNativeDraftRecovery, nativeDraftRequest } = await import(browserModule) as {
  captureDocumentPreviewChat(context: LaunchContext, chatIsActive: () => boolean): DocumentPreviewChat | undefined;
  createDraftAction(label: string, action: () => void): unknown;
  nativeDraftRequest(path: string, options: { organisationId?: string; method?: string; headers?: Record<string, string>; body?: string }): Promise<unknown>;
  installNativeDraftRecovery(
    context: LaunchContext,
    identity: () => { userId: string; organisationId: string } | null,
    subscribe: (listener: () => void) => () => void,
  ): () => void;
};

const doubles = vi.hoisted(() => ({
  factory: vi.fn(), purge: vi.fn(async () => {}),
}));
vi.mock('../apps/frontend/src/adapters/private-drafts.js', () => ({
  createDraftController: doubles.factory,
  purgeExpiredLocalDrafts: doubles.purge,
  clearLocalDrafts: vi.fn(),
  clearNativeComposerDrafts: vi.fn(),
}));

afterEach(() => { vi.unstubAllGlobals(); doubles.factory.mockReset(); });

describe('native draft requests', () => {
  it('sends its organisation and body without requiring an echoed organisation', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ drafts: [] }, { headers: { 'x-office-organisation': 'another-agency' } }));
    vi.stubGlobal('fetch', fetchImpl);
    const body = JSON.stringify({ data: { text: 'Private note' } });

    await expect(nativeDraftRequest('/office-drafts/chat', {
      organisationId: 'agency', method: 'PUT', headers: { 'content-type': 'application/json' }, body,
    })).resolves.toEqual({ drafts: [] });
    const [, options] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(options).toMatchObject({ method: 'PUT', body, credentials: 'same-origin' });
    expect(new Headers(options.headers).get('x-office-organisation')).toBe('agency');
  });

  it('keeps the native draft error fields on an unauthorised response', async () => {
    const current = { revision: 'remote' };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(
      { error: 'Sign in again', code: 'signed_out', current }, { status: 401 },
    )));

    await expect(nativeDraftRequest('/office-drafts/chat', { organisationId: 'agency' }))
      .rejects.toMatchObject({ message: 'Sign in again', status: 401, code: 'signed_out', current });
  });
});

it('creates non-submitting draft actions with their supplied behaviour', () => {
  const action = vi.fn();
  const button = { type: '', textContent: '', onclick: null as (() => void) | null };
  vi.stubGlobal('document', { createElement: vi.fn(() => button) });

  expect(createDraftAction('Use saved draft', action)).toBe(button);
  expect(button).toMatchObject({ type: 'button', textContent: 'Use saved draft' });
  button.onclick?.();
  expect(action).toHaveBeenCalledOnce();
});

it('keeps document quotes in the captured chat and rejects a replaced chat or scope', () => {
  const scopedInput = { insertQuote: vi.fn(() => true), focus: vi.fn() };
  const createChat = (conversationSession: string) => ({
    dataset: { conversationSession },
    querySelector: () => ({ getClientRects: () => [{}] }),
  });
  const originalChat = createChat('valuation-chat');
  let chat = originalChat;
  let active = true;
  const ctx = {
    sessions: { binding: () => ({ ctx: {} }) },
    conversation: { input: { for: () => scopedInput } },
  } as unknown as LaunchContext;
  vi.stubGlobal('document', { querySelectorAll: () => [chat] });
  const target = captureDocumentPreviewChat(ctx, () => active);
  const excerpt = { filename: 'Valuation.docx', page: 2, text: 'A selected passage.' };
  expect(target?.addExcerpt(excerpt)).toBe(true);
  expect(scopedInput.insertQuote).toHaveBeenCalledWith('Valuation.docx · Page 2\n\nA selected passage.', {
    label: 'Document excerpt', title: 'Valuation.docx', detail: 'Page 2', body: excerpt.text,
  });
  chat = createChat('different-chat');
  expect(target?.addExcerpt(excerpt)).toBe(false);
  chat = originalChat;
  active = false;
  expect(target?.addExcerpt(excerpt)).toBe(false);
  target?.focus();
  expect(scopedInput.focus).not.toHaveBeenCalled();
  expect(scopedInput.insertQuote).toHaveBeenCalledOnce();
});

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
  it('clears deleted text only while the composer still represents that conversation', () => {
    const test = fixture();
    test.authenticate();
    const dispose = test.install();
    try {
      const config = doubles.factory.mock.calls[0]?.[0] as { onStatus(status: DraftStatus): void };
      config.onStatus({ state: 'deleted' });
      expect(test.setDraft).toHaveBeenCalledWith('');
      vi.stubGlobal('document', { querySelector: () => null });
      config.onStatus({ state: 'deleted' });
      expect(test.setDraft).toHaveBeenCalledOnce();
    } finally {
      dispose();
      test.finish();
    }
  });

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
