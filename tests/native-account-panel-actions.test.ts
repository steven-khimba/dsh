import { readdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { transform } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';
import { parsePropertyBridgeRequest } from '../packages/hosted-office/src/client/account-navigation.js';

type Receive = (event: { readonly origin: string; readonly source: unknown; readonly data: unknown }) => void;

const clientSourceDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '../packages/hosted-office/src/client');
const accountPanelSourcePath = resolve(clientSourceDirectory, 'account-panel.ts');
const propertyWorkSourcePath = resolve(clientSourceDirectory, 'property-work-tab.ts');

describe('native hosted-office slot contracts', () => {
  it('does not register an incompatible sidebar guide chain override', async () => {
    const paths = (await readdir(clientSourceDirectory)).filter(name => name.endsWith('.ts'));
    const sources = await Promise.all(paths.map(name => readFile(resolve(clientSourceDirectory, name), 'utf8')));
    const registrations = sources.flatMap(source => [...source.matchAll(/ctx\.slots\.register\(\{(?<options>[\s\S]{0,500}?name:\s*'sidebar\.right\.tab\.guide'[\s\S]{0,500}?)\},/gu)]);
    for (const registration of registrations) {
      expect(registration.groups?.['options']).toContain('select:');
    }
  });
});

async function loadActualAccountPanelReceive(): Promise<(args: Record<string, unknown>) => Receive> {
  const source = await readFile(accountPanelSourcePath, 'utf8');
  const startMarker = 'const receive = (event: MessageEvent<unknown>) => {';
  const endMarker = "window.addEventListener('message', receive);";
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error('Account panel message receiver could not be extracted');
  const receiver = source.slice(start, end);
  const compiled = await transform(`
    function createReceive(args: any) {
      const {
        origin, frame, ctx, panelId, section, context, clearNativeComposerDrafts, clearLocalDrafts,
        window, isAppearance, contextStore, pendingExternalDestinations, resolveExactAccountNavigation,
        canAccessPeople, publishPanelDestination, linkRequestIds, parsePropertyBridgeRequest,
        propertyChatStartAbort, setAssistantRequest, setPropertyChats, setPropertyChatsStatus,
        setPropertyChatsError, setPropertyChatsLoading, setPendingPropertySession, setLinkRequest,
        setSelectedSessionId, setLinkConfirmed, setLinkStatus, setLinkError, setReadySession,
      } = args;
      const shared = { pendingSignOut: args.pendingSignOut, pendingSignOutTimer: args.pendingSignOutTimer };
${receiver}
      return receive;
    }
    createReceive;
  `, { loader: 'ts', format: 'cjs', target: 'es2022' });
  return runInNewContext(compiled.code) as (args: Record<string, unknown>) => Receive;
}

async function loadActualPrivateChatCompletion(): Promise<(args: Record<string, unknown>) => {
  completePrivateChat(action: 'link' | 'start' | 'resume', sessionId: string, selectionGeneration: number): void;
  openReadySession(): void;
}> {
  const source = await readFile(accountPanelSourcePath, 'utf8');
  const startMarker = "const completePrivateChat = (action: 'link' | 'start' | 'resume'";
  const endMarker = 'const closeLink = () => {';
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error('Private chat completion handler could not be extracted');
  const completion = source.slice(start, end);
  const compiled = await transform(`
    function createCompletion(args: any) {
      const {
        ctx, panelId, panelSelectionGeneration, readySession, setReadySession, setLinkStatus,
        setPropertyChatsStatus, setLinkRequest, setSelectedSessionId, setLinkConfirmed, setLinkError,
        setAssistantRequest, setPropertyChats, setPendingPropertySession,
      } = args;
${completion}
      return { completePrivateChat, openReadySession };
    }
    createCompletion;
  `, { loader: 'ts', format: 'cjs', target: 'es2022' });
  return runInNewContext(compiled.code) as (args: Record<string, unknown>) => {
    completePrivateChat(action: 'link' | 'start' | 'resume', sessionId: string, selectionGeneration: number): void;
    openReadySession(): void;
  };
}

async function loadActualAccountPanel(): Promise<(args: Record<string, unknown>) =>
  (ctx: Record<string, unknown>, panelId: string, section: string, label: string) => () => unknown> {
  const source = await readFile(accountPanelSourcePath, 'utf8');
  const startMarker = 'function AccountPanel(';
  const endMarker = '\n  return AccountPanel;';
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error('Account panel component could not be extracted');
  const component = source.slice(start, end);
  const compiled = await transform(`
    function createAccountPanel(args: any) {
      const {
        React, contextStore, panelDestinations, subscribeEmptyAccountSessions, getEmptyAccountSessions,
        profileRefreshListeners, panelDestinationListeners, pendingExternalDestinations, h, Modal, URL,
      } = args;
${component}
      return AccountPanel;
    }
    createAccountPanel;
  `, { loader: 'ts', format: 'cjs', target: 'es2022' });
  return runInNewContext(compiled.code) as (args: Record<string, unknown>) =>
    (ctx: Record<string, unknown>, panelId: string, section: string, label: string) => () => unknown;
}

async function loadActualPropertyWorkTab(): Promise<(args: Record<string, unknown>) =>
  (ctx: Record<string, unknown>) => (props: Record<string, unknown>) => unknown> {
  const source = await readFile(propertyWorkSourcePath, 'utf8');
  const startMarker = 'function PropertyWorkTab(';
  const endMarker = '\n  return PropertyWorkTab;';
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error('Property work component could not be extracted');
  const component = source.slice(start, end);
  const compiled = await transform(`
    function createPropertyWorkTab(args: any) {
      const { React, contextStore, h, Modal, URL, propertyAccountDestination } = args;
${component}
      return PropertyWorkTab;
    }
    createPropertyWorkTab;
  `, { loader: 'ts', format: 'cjs', target: 'es2022' });
  return runInNewContext(compiled.code) as (args: Record<string, unknown>) =>
    (ctx: Record<string, unknown>) => (props: Record<string, unknown>) => unknown;
}

async function createHarness() {
  const origin = 'https://account.example.test';
  const panelId = 'estate-properties';
  let activePanelId = 'office-today';
  const posts: Array<{ readonly message: unknown; readonly targetOrigin: string }> = [];
  const panelWindow = {
    postMessage: (message: unknown, targetOrigin: string) => { posts.push({ message, targetOrigin }); },
  };
  const effects = {
    startSession: vi.fn(),
    clearNativeComposerDrafts: vi.fn(),
    clearLocalDrafts: vi.fn(async () => undefined),
    setAssistantRequest: vi.fn(),
    setPropertyChats: vi.fn(),
    setPropertyChatsStatus: vi.fn(),
    setPropertyChatsError: vi.fn(),
    setPropertyChatsLoading: vi.fn(),
    setPendingPropertySession: vi.fn(),
    setLinkRequest: vi.fn(),
    setSelectedSessionId: vi.fn(),
    setLinkConfirmed: vi.fn(),
    setLinkStatus: vi.fn(),
    setLinkError: vi.fn(),
    setReadySession: vi.fn(),
    dispatchEvent: vi.fn(),
  };
  const linkRequestIds = { current: [] as string[] };
  const createReceive = await loadActualAccountPanelReceive();
  const receive = createReceive({
    origin,
    frame: { current: { contentWindow: panelWindow } },
    ctx: {
      layout: {
        panelInfo: { getSnapshot: () => ({ activePanelId }) },
        selectPanel: vi.fn(),
      },
      uiWorkspace: { startSession: effects.startSession },
    },
    panelId,
    section: 'properties',
    context: { userId: 'proof-user' },
    pendingSignOut: false,
    pendingSignOutTimer: undefined,
    window: { clearTimeout: vi.fn(), dispatchEvent: effects.dispatchEvent },
    isAppearance: () => true,
    contextStore: { getSnapshot: () => null },
    pendingExternalDestinations: new Map(),
    resolveExactAccountNavigation: vi.fn(() => null),
    canAccessPeople: () => false,
    publishPanelDestination: vi.fn(),
    linkRequestIds,
    parsePropertyBridgeRequest,
    propertyChatStartAbort: { current: null },
    ...effects,
  });
  const message = (type: string, value?: unknown, trusted = true, trustedOrigin = true) => receive({
    origin: trustedOrigin ? origin : 'https://untrusted.example.test',
    source: trusted ? panelWindow : {},
    data: { type, value },
  });
  return {
    effects,
    linkRequestIds,
    message,
    origin,
    panelId,
    posts,
    setActive: (active: boolean) => { activePanelId = active ? panelId : 'office-today'; },
  };
}

describe('native retained account panel actions', () => {
  it('ignores queued hidden-frame actions before consuming request IDs and accepts them from the active panel', async () => {
    const harness = await createHarness();
    const linkRequest = { propertyId: 'property-1', requestId: '6b85b45b-ce50-43c6-b97d-c3854c9b8262' };
    const newChatRequest = { propertyId: 'property-2', requestId: '4439aede-005d-47d8-9ed3-f72820cc5280' };

    harness.message('dsh-office:new-task', 'Prepare the brochure');
    harness.message('dsh-office:link-private-chat', linkRequest);
    harness.message('dsh-office:new-property-chat', newChatRequest);
    expect(harness.effects.startSession).not.toHaveBeenCalled();
    expect(harness.effects.setLinkRequest).not.toHaveBeenCalled();
    expect(harness.effects.setAssistantRequest).not.toHaveBeenCalled();
    expect(harness.linkRequestIds.current).toEqual([]);

    harness.setActive(true);
    harness.message('dsh-office:new-task', 'Untrusted source', false);
    harness.message('dsh-office:new-task', 'Untrusted origin', true, false);
    expect(harness.effects.startSession).not.toHaveBeenCalled();

    harness.message('dsh-office:new-task', 'Prepare the brochure');
    expect(harness.effects.startSession).toHaveBeenCalledWith(undefined, {
      prompt: 'Prepare the brochure', whenDraftExists: 'replace',
    });
    harness.message('dsh-office:link-private-chat', linkRequest);
    expect(harness.effects.setLinkRequest).toHaveBeenCalledWith(linkRequest);
    expect(harness.linkRequestIds.current).toEqual([linkRequest.requestId]);
    harness.message('dsh-office:new-property-chat', newChatRequest);
    expect(harness.effects.setAssistantRequest).toHaveBeenCalledWith(newChatRequest);
    expect(harness.linkRequestIds.current).toEqual([linkRequest.requestId, newChatRequest.requestId]);
  });

  it('keeps trusted sign-out cleanup available to a hidden retained panel', async () => {
    const harness = await createHarness();
    const nonce = '0f3958e2-6771-4a8c-a2c9-5d238a99c16a';

    harness.message('dsh-office:signed-out', nonce, false);
    expect(harness.effects.clearNativeComposerDrafts).not.toHaveBeenCalled();
    harness.message('dsh-office:signed-out', nonce);
    expect(harness.effects.clearNativeComposerDrafts).toHaveBeenCalledOnce();
    expect(harness.effects.clearLocalDrafts).toHaveBeenCalledWith({ userId: 'proof-user' });
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.posts).toContainEqual({
      message: { type: 'dsh-office:signed-out-ack', value: nonce }, targetOrigin: harness.origin,
    });
  });

  it('defers all three completed chat navigations after a panel switch and leaves an explicit ready action', async () => {
    const createCompletion = await loadActualPrivateChatCompletion();
    const panelId = 'estate-properties';
    for (const action of ['link', 'start', 'resume'] as const) {
      let activePanelId = panelId;
      const openSession = vi.fn();
      const setReadySession = vi.fn();
      const effects = {
        setReadySession,
        setLinkStatus: vi.fn(),
        setPropertyChatsStatus: vi.fn(),
        setLinkRequest: vi.fn(),
        setSelectedSessionId: vi.fn(),
        setLinkConfirmed: vi.fn(),
        setLinkError: vi.fn(),
        setAssistantRequest: vi.fn(),
        setPropertyChats: vi.fn(),
        setPendingPropertySession: vi.fn(),
      };
      const completion = createCompletion({
        ctx: {
          layout: { panelInfo: { getSnapshot: () => ({ activePanelId }) } },
          uiWorkspace: { openSession },
        },
        panelId,
        panelSelectionGeneration: { current: 4 },
        readySession: null,
        ...effects,
      });
      completion.completePrivateChat(action, `${action}-active-session`, 4);
      expect(openSession, `${action} active completion`).toHaveBeenCalledWith(`${action}-active-session`);
      openSession.mockClear();
      setReadySession.mockClear();

      activePanelId = 'office-today';
      completion.completePrivateChat(action, `${action}-session`, 4);
      expect(openSession, `${action} hidden completion`).not.toHaveBeenCalled();
      expect(setReadySession).toHaveBeenCalledWith({ action, sessionId: `${action}-session` });

      activePanelId = panelId;
      setReadySession.mockClear();
      completion.completePrivateChat(action, `${action}-returned-session`, 3);
      expect(openSession, `${action} leave-return completion`).not.toHaveBeenCalled();
      expect(setReadySession).toHaveBeenCalledWith({ action, sessionId: `${action}-returned-session` });

      const returned = createCompletion({
        ctx: {
          layout: { panelInfo: { getSnapshot: () => ({ activePanelId }) } },
          uiWorkspace: { openSession },
        },
        panelId,
        panelSelectionGeneration: { current: 4 },
        readySession: { action, sessionId: `${action}-returned-session` },
        ...effects,
      });
      returned.openReadySession();
      expect(openSession).toHaveBeenCalledWith(`${action}-returned-session`);
    }
  });

  it('subscribes to and reads native sessions only while the Properties link chooser is open', async () => {
    const createAccountPanel = await loadActualAccountPanel();
    const render = (section: 'today' | 'properties', linkOpen: boolean, active = true) => {
      const sessionSubscribe = vi.fn(() => () => undefined);
      const sessionSnapshot = {
        phase: 'ready',
        byId: { 'session-1': { updatedAt: 1, displayTitle: 'Private chat', blank: false } },
      };
      const sessionGetSnapshot = vi.fn(() => sessionSnapshot);
      let nullState = 0;
      const React = {
        Fragment: 'fragment',
        useSyncExternalStore: (subscribe: (listener: () => void) => () => void, getSnapshot: () => unknown) => {
          subscribe(() => undefined);
          return getSnapshot();
        },
        useRef: <T>(value: T) => ({ current: value }),
        useMemo: <T>(factory: () => T) => factory(),
        useState: <T>(value: T | (() => T)): [T, (next: T | ((current: T) => T)) => void] => {
          let current = typeof value === 'function' ? (value as () => T)() : value;
          if (current === null) {
            nullState += 1;
            if (nullState === 1 && linkOpen) current = {
              propertyId: 'property-1', requestId: '826f731d-2a09-43ad-845e-67a807a972fc',
            } as T;
          }
          return [current, () => undefined];
        },
        useEffect: () => undefined,
      };
      const emptySessions = { phase: 'idle', byId: {} };
      const AccountPanel = createAccountPanel({
        React,
        contextStore: {
          subscribe: () => () => undefined,
          getSnapshot: () => ({
            accountURL: 'https://account.example.test', workspaceId: 'workspace-1', userId: 'proof-user',
            organisationId: 'proof-org', theme: { appearance: 'system' },
          }),
        },
        panelDestinations: new Map(),
        subscribeEmptyAccountSessions: () => () => undefined,
        getEmptyAccountSessions: () => emptySessions,
        profileRefreshListeners: new Set(),
        panelDestinationListeners: new Map(),
        pendingExternalDestinations: new Map(),
        h: () => undefined,
        Modal: 'modal',
        URL,
      });
      const component = AccountPanel({
        layout: {
          panelInfo: { subscribe: () => () => undefined, getSnapshot: () => ({ activePanelId: active ? 'estate-properties' : 'office-calendar' }) },
        },
        sessions: {
          list: { subscribe: sessionSubscribe, getSnapshot: sessionGetSnapshot },
        },
      }, 'estate-properties', section, section);
      component();
      return { sessionGetSnapshot, sessionSubscribe };
    };

    const nonProperty = render('today', false);
    expect(nonProperty.sessionSubscribe).not.toHaveBeenCalled();
    expect(nonProperty.sessionGetSnapshot).not.toHaveBeenCalled();
    const closedProperty = render('properties', false);
    expect(closedProperty.sessionSubscribe).not.toHaveBeenCalled();
    expect(closedProperty.sessionGetSnapshot).not.toHaveBeenCalled();
    const hiddenOpenProperty = render('properties', true, false);
    expect(hiddenOpenProperty.sessionSubscribe).not.toHaveBeenCalled();
    expect(hiddenOpenProperty.sessionGetSnapshot).not.toHaveBeenCalled();
    const openProperty = render('properties', true);
    expect(openProperty.sessionSubscribe).toHaveBeenCalledOnce();
    expect(openProperty.sessionGetSnapshot).toHaveBeenCalledOnce();
  });

  it('changes the actual account iframe key for capability downgrades but not an equivalent context refresh', async () => {
    const createAccountPanel = await loadActualAccountPanel();
    const iframeKey = (context: Record<string, unknown>): string => {
      let key: string | undefined;
      const React = {
        Fragment: 'fragment',
        useSyncExternalStore: (_subscribe: (listener: () => void) => () => void, getSnapshot: () => unknown) => getSnapshot(),
        useRef: <T>(value: T) => ({ current: value }),
        useMemo: <T>(factory: () => T) => factory(),
        useState: <T>(value: T | (() => T)): [T, (next: T | ((current: T) => T)) => void] => [
          typeof value === 'function' ? (value as () => T)() : value,
          () => undefined,
        ],
        useEffect: () => undefined,
      };
      const emptySessions = { phase: 'idle', byId: {} };
      const AccountPanel = createAccountPanel({
        React,
        contextStore: {
          subscribe: () => () => undefined,
          getSnapshot: () => context,
        },
        panelDestinations: new Map(),
        subscribeEmptyAccountSessions: () => () => undefined,
        getEmptyAccountSessions: () => emptySessions,
        profileRefreshListeners: new Set(),
        panelDestinationListeners: new Map(),
        pendingExternalDestinations: new Map(),
        h: (type: unknown, props: Record<string, unknown> | null) => {
          if (type === 'iframe' && typeof props?.['key'] === 'string') key = props['key'];
          return undefined;
        },
        Modal: 'modal',
        URL,
      });
      AccountPanel({
        layout: {
          panelInfo: { subscribe: () => () => undefined, getSnapshot: () => ({ activePanelId: 'estate-properties' }) },
        },
        sessions: { list: { subscribe: vi.fn(), getSnapshot: vi.fn() } },
      }, 'estate-properties', 'properties', 'Properties')();
      if (key === undefined) throw new Error('Account iframe key was not rendered');
      return key;
    };
    const context = {
      accountURL: 'https://account.example.test',
      accountName: 'Proof agency',
      workspaceId: 'workspace-1',
      userId: 'proof-user',
      organisationId: 'proof-org',
      crmScope: 'full',
      crmPeopleEnabled: true,
      websiteEnabled: true,
      estateAgents: { enabled: true, voiceEnabled: true },
      agencyExperience: true,
      theme: { appearance: 'light' },
    };
    const authorisedKey = iframeKey(context);
    expect(iframeKey({
      ...context,
      accountName: 'Renamed agency',
      estateAgents: { ...context.estateAgents, voiceEnabled: false },
      theme: { appearance: 'dark' },
    })).toBe(authorisedKey);
    expect(iframeKey({ ...context, crmScope: 'catalogue_demo' })).not.toBe(authorisedKey);
    expect(iframeKey({ ...context, crmPeopleEnabled: false })).not.toBe(authorisedKey);
    expect(iframeKey({ ...context, websiteEnabled: false })).not.toBe(authorisedKey);
    expect(iframeKey({ ...context, estateAgents: { enabled: false, voiceEnabled: true } })).not.toBe(authorisedKey);
    expect(iframeKey({ ...context, agencyExperience: false })).not.toBe(authorisedKey);
  });

  it('reveals an account iframe only after the matching authority-scoped document has loaded', async () => {
    const createAccountPanel = await loadActualAccountPanel();
    let activePanelId = 'estate-properties';
    let context: Record<string, unknown> = {
      accountURL: 'https://account.example.test',
      accountName: 'Proof agency',
      workspaceId: 'workspace-1',
      userId: 'proof-user',
      organisationId: 'proof-org',
      crmScope: 'full',
      crmPeopleEnabled: true,
      estateAgents: { enabled: true, voiceEnabled: true },
      agencyExperience: true,
      theme: { appearance: 'light' },
    };
    let stateCursor = 0;
    let refCursor = 0;
    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    let iframeProps: Record<string, unknown> | undefined;
    const React = {
      Fragment: 'fragment',
      useSyncExternalStore: (_subscribe: (listener: () => void) => () => void, getSnapshot: () => unknown) => getSnapshot(),
      useRef: <T>(value: T) => {
        const index = refCursor++;
        if (!refs[index]) refs[index] = { current: value };
        return refs[index] as { current: T };
      },
      useMemo: <T>(factory: () => T) => factory(),
      useState: <T>(value: T | (() => T)): [T, (next: T | ((current: T) => T)) => void] => {
        const index = stateCursor++;
        if (!(index in states)) states[index] = typeof value === 'function' ? (value as () => T)() : value;
        return [states[index] as T, next => {
          states[index] = typeof next === 'function' ? (next as (current: T) => T)(states[index] as T) : next;
        }];
      },
      useEffect: () => undefined,
    };
    const emptySessions = { phase: 'idle', byId: {} };
    const AccountPanel = createAccountPanel({
      React,
      contextStore: { subscribe: () => () => undefined, getSnapshot: () => context },
      panelDestinations: new Map(),
      subscribeEmptyAccountSessions: () => () => undefined,
      getEmptyAccountSessions: () => emptySessions,
      profileRefreshListeners: new Set(),
      panelDestinationListeners: new Map(),
      pendingExternalDestinations: new Map(),
      h: (type: unknown, props: Record<string, unknown> | null) => {
        if (type === 'iframe' && props) iframeProps = props;
        return undefined;
      },
      Modal: 'modal',
      URL,
    });
    const component = AccountPanel({
      layout: {
        panelInfo: {
          subscribe: () => () => undefined,
          getSnapshot: () => ({ activePanelId }),
        },
      },
      sessions: { list: { subscribe: () => () => undefined, getSnapshot: () => emptySessions } },
    }, 'estate-properties', 'properties', 'Properties');
    const render = () => {
      stateCursor = 0;
      refCursor = 0;
      iframeProps = undefined;
      component();
      if (!iframeProps) throw new Error('Account iframe was not rendered');
      return iframeProps;
    };

    const initial = render();
    const initialKey = initial['key'];
    expect(initial['style']).toEqual({ opacity: 0, visibility: 'hidden' });
    (initial['onLoad'] as () => void)();
    expect(render()['style']).toEqual({ opacity: 1, visibility: 'visible' });

    activePanelId = 'office-today';
    expect(render()['style']).toEqual({ opacity: 1, visibility: 'visible' });
    activePanelId = 'estate-properties';
    context = {
      ...context,
      accountName: 'Renamed agency',
      estateAgents: { enabled: true, voiceEnabled: false },
      theme: { appearance: 'dark' },
    };
    const equivalent = render();
    expect(equivalent['key']).toBe(initialKey);
    expect(equivalent['style']).toEqual({ opacity: 1, visibility: 'visible' });

    context = { ...context, crmScope: 'catalogue_demo' };
    const downgraded = render();
    expect(downgraded['key']).not.toBe(initialKey);
    expect(downgraded['style']).toEqual({ opacity: 0, visibility: 'hidden' });
    (initial['onLoad'] as () => void)();
    expect(render()['style']).toEqual({ opacity: 0, visibility: 'hidden' });
    (downgraded['onLoad'] as () => void)();
    expect(render()['style']).toEqual({ opacity: 1, visibility: 'visible' });
  });

  it('hides native chat portals with Properties and reopens them with the same pending workflow state', async () => {
    const createAccountPanel = await loadActualAccountPanel();
    for (const dialog of ['link', 'property'] as const) {
      let active = false;
      let stateCursor = 0;
      let refCursor = 0;
      let nullState = 0;
      const states: unknown[] = [];
      const refs: Array<{ current: unknown }> = [];
      const request = {
        propertyId: 'property-1',
        requestId: dialog === 'link' ? '8154ee2b-163c-4be8-aa10-aab00ee1bdda' : '0957a96e-f79e-4ac3-b0b2-5829c24133d2',
      };
      let modalOpen = new Map<string, boolean>();
      const React = {
        Fragment: 'fragment',
        useSyncExternalStore: (_subscribe: (listener: () => void) => () => void, getSnapshot: () => unknown) => getSnapshot(),
        useRef: <T>(value: T) => {
          const index = refCursor++;
          if (!refs[index]) refs[index] = { current: value };
          return refs[index] as { current: T };
        },
        useMemo: <T>(factory: () => T) => factory(),
        useState: <T>(value: T | (() => T)): [T, (next: T | ((current: T) => T)) => void] => {
          const index = stateCursor++;
          if (!(index in states)) {
            let initial = typeof value === 'function' ? (value as () => T)() : value;
            if (initial === null) {
              nullState += 1;
              if (dialog === 'link' && nullState === 1 || dialog === 'property' && nullState === 2) initial = request as T;
            }
            states[index] = initial;
          }
          return [states[index] as T, next => {
            states[index] = typeof next === 'function' ? (next as (current: T) => T)(states[index] as T) : next;
          }];
        },
        useEffect: () => undefined,
      };
      const emptySessions = { phase: 'idle', byId: {} };
      const AccountPanel = createAccountPanel({
        React,
        contextStore: {
          subscribe: () => () => undefined,
          getSnapshot: () => ({
            accountURL: 'https://account.example.test', workspaceId: 'workspace-1', userId: 'proof-user',
            organisationId: 'proof-org', theme: { appearance: 'system' },
          }),
        },
        panelDestinations: new Map(),
        subscribeEmptyAccountSessions: () => () => undefined,
        getEmptyAccountSessions: () => emptySessions,
        profileRefreshListeners: new Set(),
        panelDestinationListeners: new Map(),
        pendingExternalDestinations: new Map(),
        h: (type: unknown, props: Record<string, unknown> | null) => {
          if (type === 'modal' && typeof props?.['title'] === 'string') modalOpen.set(props['title'], props['open'] === true);
          return undefined;
        },
        Modal: 'modal',
        URL,
      });
      const component = AccountPanel({
        layout: {
          panelInfo: {
            subscribe: () => () => undefined,
            getSnapshot: () => ({ activePanelId: active ? 'estate-properties' : 'office-today' }),
          },
        },
        sessions: {
          list: { subscribe: () => () => undefined, getSnapshot: () => emptySessions },
        },
      }, 'estate-properties', 'properties', 'Properties');
      const render = () => {
        stateCursor = 0;
        refCursor = 0;
        modalOpen = new Map();
        component();
        return modalOpen;
      };
      const title = dialog === 'link' ? 'Link an existing private chat' : 'Private property chats';
      expect(render().get(title)).toBe(false);
      expect(states).toContain(request);
      active = true;
      expect(render().get(title)).toBe(true);
      expect(states).toContain(request);
    }
  });

  it('hides the retained Property Work file-review portal without clearing its workflow state', async () => {
    const createPropertyWorkTab = await loadActualPropertyWorkTab();
    let visible = false;
    let stateCursor = 0;
    let refCursor = 0;
    let booleanState = 0;
    const states: unknown[] = [];
    const refs: Array<{ current: unknown }> = [];
    let reviewOpen: boolean | undefined;
    const React = {
      Fragment: 'fragment',
      useSyncExternalStore: (_subscribe: (listener: () => void) => () => void, getSnapshot: () => unknown) => getSnapshot(),
      useRef: <T>(value: T) => {
        const index = refCursor++;
        if (!refs[index]) refs[index] = { current: value };
        return refs[index] as { current: T };
      },
      useState: <T>(value: T | (() => T)): [T, (next: T | ((current: T) => T)) => void] => {
        const index = stateCursor++;
        if (!(index in states)) {
          let initial = typeof value === 'function' ? (value as () => T)() : value;
          if (typeof initial === 'object' && initial !== null && (initial as { phase?: unknown }).phase === 'loading') {
            initial = {
              phase: 'ready',
              binding: {
                sessionId: 'session-1', propertyId: 'property-1', instructionId: null,
                bindingMode: 'manual', propertyRevision: 1, instructionRevision: null,
                boundAt: 1, boundEventSeq: 0,
              },
            } as T;
          } else if (typeof initial === 'boolean') {
            booleanState += 1;
            if (booleanState === 4) initial = true as T;
          }
          states[index] = initial;
        }
        return [states[index] as T, next => {
          states[index] = typeof next === 'function' ? (next as (current: T) => T)(states[index] as T) : next;
        }];
      },
      useEffect: () => undefined,
    };
    const PropertyWorkTab = createPropertyWorkTab({
      React,
      contextStore: {
        subscribe: () => () => undefined,
        getSnapshot: () => ({
          accountURL: 'https://account.example.test', workspaceId: 'workspace-1', userId: 'proof-user',
          organisationId: 'proof-org', theme: { appearance: 'system' },
        }),
      },
      h: (type: unknown, props: Record<string, unknown> | null) => {
        if (type === 'modal' && props?.['title'] === 'Review a private file') reviewOpen = props['open'] === true;
        return undefined;
      },
      Modal: 'modal',
      URL,
      propertyAccountDestination: () => '#properties/proof-org/property-1/overview',
    });
    const component = PropertyWorkTab({ sessions: {} });
    const render = () => {
      stateCursor = 0;
      refCursor = 0;
      reviewOpen = undefined;
      component({
        sessionId: 'session-1',
        hooks: { tabInfo: () => ({ tab: { visible, signal: new AbortController().signal } }) },
      });
      return reviewOpen;
    };
    expect(render()).toBe(false);
    const hiddenState = [...states];
    visible = true;
    expect(render()).toBe(true);
    expect(states).toEqual(hiddenState);
  });
});
