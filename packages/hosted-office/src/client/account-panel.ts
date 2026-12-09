import {
  parsePropertyBridgeRequest,
  resolveExactAccountNavigation,
  type PropertyBridgeRequest,
} from './account-navigation.js';
import { freshPropertySessionRequest, hasNativePropertyBootstrapBoundary, resolvePrivateWorkspace, type SnapshotStore } from './launch-intent.js';
import { clearLocalDrafts, clearNativeComposerDrafts } from './native-drafts.js';
import { acquireReservedTodoSession, openReservedTodoSession, todoDraftAccepted, todoReservationLease } from './todo-draft.js';
import {
  createTodoMessageNavigationGuard,
  observeTodoMessageNavigation,
  todoMessageNavigationOutcome,
} from './todo-message-navigation.js';
import type { createMobileBackStore } from './mobile-back.js';
import type { PropertyWorkBinding } from './property-work-sidebar.js';
import type { ClientContext, OfficeContext, ReactModule } from './index.js';

type PropertySessionBinding = PropertyWorkBinding;

function isEntityId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(value);
}

interface PropertySessionListEntry extends PropertySessionBinding {
  title: string;
  updatedAt: number;
}

type AccountSessionList = ReturnType<ClientContext['sessions']['list']['getSnapshot']>;
type TodoChatRequest = {
  sessionId: string;
  promise: Promise<void>;
  signal: AbortSignal;
  workspace?: Awaited<ReturnType<typeof resolvePrivateWorkspace>>;
  reference?: { release(): void };
  commit?: Promise<void>;
  durableMayExist: boolean;
  refresh(): void;
  release(): void;
};

export interface AccountPanelSharedState {
  pendingSignOut: boolean;
  pendingSignOutTimer?: number;
  pendingTodoPrepare?: { taskId: string; requestId: string; userId: string; organisationId: string; workspaceId: string };
}

interface AccountPanelRuntime {
  React: ReactModule;
  Modal: unknown;
  contextStore: SnapshotStore<OfficeContext | null>;
  panelDestinations: Map<string, string>;
  profileRefreshListeners: Set<() => void>;
  panelDestinationListeners: Map<string, Set<(destination: string) => void>>;
  pendingExternalDestinations: Map<string, string>;
  todoInvalidationListeners: Set<() => void>;
  todoChatRequests: Map<string, TodoChatRequest>;
  todoMessageRequests: Map<string, { panelId: string; panelWindow: Window; cancel(error: string, force?: boolean): void }>;
  bridgeRequestId: RegExp;
  mobileBack: ReturnType<typeof createMobileBackStore>;
  shared: AccountPanelSharedState;
  subscribeEmptyAccountSessions(listener: () => void): () => void;
  getEmptyAccountSessions(): AccountSessionList;
  announceTodoMessage(): void;
  publishPanelDestination(section: string, destination: string): void;
  canAccessPeople(context: OfficeContext | null): boolean;
  isAppearance(value: unknown): value is OfficeContext['theme']['appearance'];
}

export function createAccountPanel(runtime: AccountPanelRuntime) {
  const {
    React, Modal, contextStore, panelDestinations, profileRefreshListeners,
    panelDestinationListeners, pendingExternalDestinations, todoInvalidationListeners,
    todoChatRequests, todoMessageRequests, bridgeRequestId, mobileBack, shared,
    subscribeEmptyAccountSessions, getEmptyAccountSessions, announceTodoMessage,
    publishPanelDestination, canAccessPeople, isAppearance,
  } = runtime;
  const h = React.createElement;

  function AccountPanel(ctx: ClientContext, panelId: string, section: string, label: string): () => unknown {
    return function OfficeAccountPanel(): unknown {
      const performanceNow = () => typeof performance === 'undefined' ? Date.now() : performance.now();
      const context = React.useSyncExternalStore(contextStore.subscribe, contextStore.getSnapshot, contextStore.getSnapshot);
      const panelSelectionGeneration = React.useRef(0);
      const observedActivePanelId = React.useRef<string | null | undefined>(undefined);
      if (observedActivePanelId.current === undefined) observedActivePanelId.current = ctx.layout.panelInfo.getSnapshot().activePanelId;
      const subscribePanelInfo = React.useMemo(() => (listener: () => void) => ctx.layout.panelInfo.subscribe(() => {
        const activePanelId = ctx.layout.panelInfo.getSnapshot().activePanelId;
        if (observedActivePanelId.current !== activePanelId) {
          observedActivePanelId.current = activePanelId;
          panelSelectionGeneration.current += 1;
        }
        listener();
      }), [ctx]);
      const panelInfo = React.useSyncExternalStore(subscribePanelInfo, ctx.layout.panelInfo.getSnapshot, ctx.layout.panelInfo.getSnapshot);
      const panelActive = panelInfo.activePanelId === panelId;
      const frame = React.useRef<HTMLIFrameElement | null>(null);
      const frameLoadStartedAt = React.useRef(performanceNow());
      const frameWasPreloaded = React.useRef(!panelActive);
      const panelActivationStartedAt = React.useRef<number | undefined>(panelActive ? performanceNow() : undefined);
      const readyPanelWindow = React.useRef<Window | undefined>(undefined);
      const wasActive = React.useRef(panelActive);
      const [loadedFrameKey, setLoadedFrameKey] = React.useState('');
      const [externalDestination, setExternalDestination] = React.useState(() => panelDestinations.get(section) ?? section);
      const linkRequestIds = React.useRef<string[]>([]);
      const [linkRequest, setLinkRequest] = React.useState<PropertyBridgeRequest | null>(null);
      const [selectedSessionId, setSelectedSessionId] = React.useState('');
      const [linkConfirmed, setLinkConfirmed] = React.useState(false);
      const [linkStatus, setLinkStatus] = React.useState('');
      const [linkError, setLinkError] = React.useState(false);
      const [linking, setLinking] = React.useState(false);
      const [assistantRequest, setAssistantRequest] = React.useState<PropertyBridgeRequest | null>(null);
      const [propertyChats, setPropertyChats] = React.useState<readonly PropertySessionListEntry[]>([]);
      const [propertyChatsStatus, setPropertyChatsStatus] = React.useState('');
      const [propertyChatsError, setPropertyChatsError] = React.useState(false);
      const [propertyChatsLoading, setPropertyChatsLoading] = React.useState(false);
      const [propertyChatsBusy, setPropertyChatsBusy] = React.useState(false);
      const [pendingPropertySession, setPendingPropertySession] = React.useState('');
      const [readySession, setReadySession] = React.useState<{ readonly action: 'link' | 'start' | 'resume'; readonly sessionId: string } | null>(null);
      const propertyChatStartAbort = React.useRef<AbortController | null>(null);
      const watchSessions = panelActive && section === 'properties' && linkRequest !== null;
      const sessions = React.useSyncExternalStore(
        watchSessions ? ctx.sessions.list.subscribe : subscribeEmptyAccountSessions,
        watchSessions ? ctx.sessions.list.getSnapshot : getEmptyAccountSessions,
        watchSessions ? ctx.sessions.list.getSnapshot : getEmptyAccountSessions,
      );
      const accountOrigin = context?.accountURL;
      const sendTodoPrepare = () => {
        const pending = shared.pendingTodoPrepare, owner = contextStore.getSnapshot();
        if (section !== 'todo' || !accountOrigin || !pending || ctx.layout.panelInfo.getSnapshot().activePanelId !== panelId || !owner
          || pending.userId !== owner.userId || pending.organisationId !== owner.organisationId || pending.workspaceId !== owner.workspaceId) return;
        frame.current?.contentWindow?.postMessage({ type: 'dsh-office:todo-prepare-request', taskId: pending.taskId, requestId: pending.requestId }, new URL(accountOrigin).origin);
      };
      const measurePanelSelectionReady = () => {
        const startedAt = panelActivationStartedAt.current;
        if (startedAt === undefined || readyPanelWindow.current === undefined
          || readyPanelWindow.current !== frame.current?.contentWindow
          || ctx.layout.panelInfo.getSnapshot().activePanelId !== panelId) return;
        panelActivationStartedAt.current = undefined;
        const finishedAt = performanceNow();
        const detail = { source: 'workspace-shell', name: 'panel-selection-shell-ready', section,
          preloaded: frameWasPreloaded.current, durationMs: Math.round(Math.max(0, finishedAt - startedAt) * 10) / 10 };
        try {
          if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('dsh-office:performance', { detail }));
          if (typeof performance === 'undefined') return;
          const measureName = `dsh:panel-selection-shell-ready:${section}`;
          performance.clearMeasures(measureName);
          performance.measure(measureName, { start: startedAt, end: finishedAt, detail });
        } catch { /* diagnostics only */ }
      };
      const schedulePanelSelectionMeasure = () => {
        const measure = () => { try { measurePanelSelectionReady(); } catch { /* diagnostics only */ } };
        try {
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(measure);
          else measure();
        } catch { /* diagnostics only */ }
      };
      React.useEffect(() => {
        if (accountOrigin === undefined) return;
        const origin = new URL(accountOrigin).origin;
        const panelWindow = frame.current?.contentWindow;
        panelWindow?.postMessage({ type: 'dsh-office:panel-activity', active: panelActive }, origin);
        if (panelActive && !wasActive.current) {
          panelActivationStartedAt.current = performanceNow();
          schedulePanelSelectionMeasure();
          panelWindow?.postMessage({ type: 'dsh-office:refresh-profile' }, origin);
          sendTodoPrepare();
        }
        wasActive.current = panelActive;
      }, [accountOrigin, panelActive]);
      React.useEffect(() => {
        if (accountOrigin === undefined) return;
        const origin = new URL(accountOrigin).origin;
        const refresh = () => {
          if (!panelActive) return;
          frame.current?.contentWindow?.postMessage({ type: 'dsh-office:refresh-profile' }, origin);
        };
        profileRefreshListeners.add(refresh);
        return () => { profileRefreshListeners.delete(refresh); };
      }, [accountOrigin, panelActive]);
      React.useEffect(() => {
        const listeners = panelDestinationListeners.get(section) ?? new Set<(destination: string) => void>();
        listeners.add(setExternalDestination);
        panelDestinationListeners.set(section, listeners);
        return () => {
          listeners.delete(setExternalDestination);
          if (listeners.size === 0) panelDestinationListeners.delete(section);
        };
      }, []);
      React.useEffect(() => {
        if (accountOrigin === undefined) return;
        const origin = new URL(accountOrigin).origin;
        const refreshTodo = () => { frame.current?.contentWindow?.postMessage({ type: 'dsh-office:todo-invalidated' }, origin); };
        todoInvalidationListeners.add(refreshTodo);
        return () => { todoInvalidationListeners.delete(refreshTodo); };
      }, [accountOrigin]);
      React.useEffect(() => {
        if (accountOrigin === undefined) return;
        const origin = new URL(accountOrigin).origin;
        const receive = (event: MessageEvent<unknown>) => {
          const panelWindow = frame.current?.contentWindow;
          if (event.origin !== origin || !panelWindow || event.source !== panelWindow) return;
          const data = event.data as { type?: unknown; value?: unknown; destination?: unknown } | null;
          if (data?.type === 'dsh-office:todo-prepare-ready' && section === 'todo') { sendTodoPrepare(); return; }
          if (data?.type === 'dsh-office:todo-prepare-received' && section === 'todo') {
            const value = data.value as { requestId?: unknown } | null;
            if (value?.requestId === shared.pendingTodoPrepare?.requestId) shared.pendingTodoPrepare = undefined;
            return;
          }
          if (data?.type === 'dsh-office:prepare-todo-chat' && section === 'todo' && ctx.layout.panelInfo.getSnapshot().activePanelId === panelId) {
            const value = data.value as { requestId?: unknown; sessionId?: unknown } | null;
            if (!value || typeof value.requestId !== 'string' || !/^[0-9a-f-]{36}$/iu.test(value.requestId)
              || typeof value.sessionId !== 'string' || !/^[0-9a-f-]{36}$/iu.test(value.sessionId)) return;
            const requestId = value.requestId, sessionId = value.sessionId;
            let pending = todoChatRequests.get(requestId);
            if (pending && pending.sessionId !== sessionId) return;
            if (!pending) {
              const controller = new AbortController();
              const lease = todoReservationLease(() => {
                if (todoChatRequests.get(requestId) === entry) { entry.release(); todoChatRequests.delete(requestId); }
              });
              const entry = {
                sessionId, promise: Promise.resolve(), signal: controller.signal,
                workspace: undefined as Awaited<ReturnType<typeof resolvePrivateWorkspace>> | undefined,
                reference: undefined as { release(): void } | undefined,
                commit: undefined as Promise<void> | undefined,
                durableMayExist: false,
                refresh: lease.refresh,
                release: () => { lease.cancel(); controller.abort(); entry.reference?.release(); entry.reference = undefined; },
              };
              const promise = (async () => {
                // Preflight only. Creating here would leak one durable blank
                // Session whenever the task or its linked sources changed
                // during the owner's second validation pass.
                entry.workspace = await resolvePrivateWorkspace(ctx, controller.signal);
                controller.signal.throwIfAborted();
              })();
              entry.promise = promise; pending = entry; todoChatRequests.set(requestId, entry);
              promise.catch(() => { entry.release(); if (todoChatRequests.get(requestId) === entry) todoChatRequests.delete(requestId); });
            }
            pending.refresh();
            pending.promise.then(() => panelWindow.postMessage({ type: 'dsh-office:todo-chat-prepared', requestId, sessionId }, origin))
              .catch(() => panelWindow.postMessage({ type: 'dsh-office:todo-chat-prepared', requestId, sessionId, error: 'The conversation could not be prepared. Try again.' }, origin));
            return;
          }
          if (data?.type === 'dsh-office:commit-todo-chat' && section === 'todo' && ctx.layout.panelInfo.getSnapshot().activePanelId === panelId) {
            const value = data.value as { requestId?: unknown; sessionId?: unknown; prompt?: unknown; propertyId?: unknown } | null;
            if (!value || typeof value.requestId !== 'string' || typeof value.sessionId !== 'string' || typeof value.prompt !== 'string' || value.prompt.length > 4000
              || value.propertyId !== undefined && !isEntityId(value.propertyId)) return;
            const requestId = value.requestId, sessionId = value.sessionId, prompt = value.prompt, propertyId = value.propertyId;
            const pending = todoChatRequests.get(requestId);
            if (!pending || pending.sessionId !== sessionId) return;
            pending.refresh();
            const commit = async () => {
              await pending.promise;
              if (todoChatRequests.get(requestId) !== pending) throw new Error('The conversation reservation was retired.');
              const workspace = pending.workspace;
              if (!workspace) throw new Error('The private workspace is unavailable.');
              const sessions = ctx.sessions as unknown as { retain(id: string, options: { source: 'controllerOperation' }): { release(): void; ready: Promise<unknown> } };
              if (!pending.reference) {
                pending.reference = await acquireReservedTodoSession({
                  sessionId,
                  exists: () => Boolean(ctx.sessions.list.getSnapshot().byId[sessionId]),
                  refresh: () => ctx.sessions.refresh(),
                  create: () => ctx.sessions.create({ workspaceId: workspace.workspaceId, sessionId }),
                  retain: () => sessions.retain(sessionId, { source: 'controllerOperation' }),
                  checkpoint: () => {
                    pending.signal.throwIfAborted();
                    if (todoChatRequests.get(requestId) !== pending) throw new Error('The conversation reservation was retired.');
                  },
                  markDurable: () => { pending.durableMayExist = true; },
                });
              }
              if (propertyId) {
                const path = `/sessions/${encodeURIComponent(sessionId)}/property-binding`;
                const existing = await fetch(path, { credentials: 'same-origin', signal: pending.signal, headers: { accept: 'application/json' } });
                if (!existing.ok) throw new Error('The property context could not be authorised.');
                let bound = await existing.json() as Partial<PropertySessionBinding> | null;
                if (!bound) {
                  pending.signal.throwIfAborted();
                  const result = await fetch(path, { method: 'POST', credentials: 'same-origin', signal: pending.signal, headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ propertyId, bindingMode: 'manual', confirmed: true }) });
                  if (!result.ok) throw new Error('The property context could not be authorised.');
                  bound = await result.json() as Partial<PropertySessionBinding>;
                }
                if (bound.sessionId !== sessionId || bound.propertyId !== propertyId || !hasNativePropertyBootstrapBoundary(bound)) throw new Error('The property context could not be verified.');
              }
              if (todoChatRequests.get(requestId) !== pending) throw new Error('The conversation reservation was retired.');
              const binding = ctx.sessions.binding(sessionId);
              if (!binding) throw new Error('The conversation draft is unavailable.');
              const result = ctx.conversation.input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'keep' });
              const scope = (binding as { ctx?: unknown }).ctx;
              const resolver = ctx.conversation.input as unknown as { for?(scope: unknown): { state: { getSnapshot(): { draft?: unknown; phase?: unknown; attachmentIds?: unknown } } } };
              const state = result === 'preserved' && scope && typeof resolver.for === 'function' ? resolver.for(scope).state.getSnapshot() : undefined;
              if (!todoDraftAccepted(result, state, prompt)) throw new Error('A draft is already present. Open it before starting another conversation.');
            };
            let operation = pending.commit;
            if (!operation) {
              operation = commit(); pending.commit = operation;
              void operation.finally(() => { if (pending.commit === operation) pending.commit = undefined; }).catch(() => undefined);
            }
            operation.then(() => panelWindow.postMessage({ type: 'dsh-office:todo-chat-committed', requestId, sessionId }, origin))
              .catch(() => panelWindow.postMessage({
                type: 'dsh-office:todo-chat-committed', requestId, sessionId,
                error: 'The conversation could not be prepared. Try again.',
                // Once creation starts, neither a lost acknowledgement nor a
                // local "empty" composer proves that another tab has no draft.
                // Preserve the exact Session and receipt for owner-side retry.
                uncertain: pending.durableMayExist,
              }, origin));
            return;
          }
          if (data?.type === 'dsh-office:open-todo-chat' && section === 'todo') {
            const value = data.value as { requestId?: unknown; sessionId?: unknown } | null;
            if (!value || typeof value.requestId !== 'string' || !/^[0-9a-f-]{36}$/iu.test(value.requestId)
              || typeof value.sessionId !== 'string' || !/^[0-9a-f-]{36}$/iu.test(value.sessionId)) return;
            const requestId = value.requestId, sessionId = value.sessionId;
            const pending = todoChatRequests.get(requestId);
            if (pending?.sessionId === sessionId) pending.refresh();
            try {
              if (ctx.layout.panelInfo.getSnapshot().activePanelId !== panelId
                || !openReservedTodoSession(todoChatRequests, requestId, sessionId, id => { ctx.uiWorkspace.openSession(id); })) {
                panelWindow.postMessage({ type: 'dsh-office:todo-chat-opened', requestId, sessionId, error: 'The conversation could not be opened. Return to To-Do and try again.' }, origin);
              } else panelWindow.postMessage({ type: 'dsh-office:todo-chat-opened', requestId, sessionId }, origin);
            } catch {
              panelWindow.postMessage({ type: 'dsh-office:todo-chat-opened', requestId, sessionId, error: 'The conversation could not be opened. Return to To-Do and try again.' }, origin);
            }
            return;
          }
          // A trusted panel may leave immediately after explicitly retiring
          // its receipt; cleanup still applies to that exact reservation.
          if (data?.type === 'dsh-office:abandon-todo-chat' && section === 'todo') {
            const value = data.value as { requestId?: unknown; sessionId?: unknown } | null;
            if (value && typeof value.requestId === 'string' && typeof value.sessionId === 'string'
              && todoChatRequests.get(value.requestId)?.sessionId === value.sessionId) {
              todoChatRequests.get(value.requestId)?.release();
              todoChatRequests.delete(value.requestId);
            }
            return;
          }
          if (data?.type === 'dsh-office:cancel-todo-message' && section === 'todo') {
            const value = data.value as { requestId?: unknown; sessionId?: unknown; sequence?: unknown } | null;
            if (!value || typeof value.requestId !== 'string' || !bridgeRequestId.test(value.requestId)) return;
            const pending = todoMessageRequests.get(value.requestId);
            if (pending?.panelId === panelId && pending.panelWindow === panelWindow) pending.cancel('Opening the linked message was interrupted. Try again.', true);
            return;
          }
          if (data?.type === 'dsh-office:open-todo-message' && section === 'todo') {
            const value = data.value as { requestId?: unknown; sessionId?: unknown; sequence?: unknown } | null;
            if (!value || typeof value.requestId !== 'string' || !bridgeRequestId.test(value.requestId)
              || typeof value.sessionId !== 'string' || value.sessionId.length < 1 || value.sessionId.length > 256
              || !Number.isSafeInteger(value.sequence) || (value.sequence as number) < 0) return;
            const requestId = value.requestId, sessionId = value.sessionId, sequence = value.sequence as number;
            if (ctx.layout.panelInfo.getSnapshot().activePanelId !== panelId) {
              panelWindow.postMessage({ type: 'dsh-office:todo-message-opened', requestId, sessionId, sequence, error: 'Opening the linked message was interrupted. Try again.' }, origin);
              return;
            }
            let settled = false;
            let committed = false;
            let stopObserving: () => void = () => undefined;
            const navigationGuard = createTodoMessageNavigationGuard(panelId, sessionId);
            const finish = (error?: string) => {
              if (settled) return;
              settled = true;
              window.clearTimeout(timer);
              stopObserving();
              window.removeEventListener('dsh-office:open-chat-message-result', receiveResult);
              if (todoMessageRequests.get(requestId)?.panelWindow === panelWindow) todoMessageRequests.delete(requestId);
              panelWindow.postMessage({ type: 'dsh-office:todo-message-opened', requestId, sessionId, sequence, ...(error ? { error } : {}) }, origin);
            };
            const cancel = (error: string, force = false) => {
              if (committed && !force) return;
              window.dispatchEvent(new CustomEvent('dsh-office:cancel-chat-message', { detail: { requestId, sessionId, sequence } }));
              finish(error);
            };
            const receiveResult = (resultEvent: Event) => {
              const result = (resultEvent as CustomEvent<unknown>).detail as { requestId?: unknown; sessionId?: unknown; sequence?: unknown; status?: unknown } | null;
              if (!result || result.requestId !== requestId || result.sessionId !== sessionId || result.sequence !== sequence) return;
              const outcome = todoMessageNavigationOutcome(result.status);
              if (outcome === 'opening') { committed = true; navigationGuard.opening(); }
              else if (outcome === 'landed') { announceTodoMessage(); finish(); }
              else if (outcome === 'interrupted') finish('Opening the linked message was interrupted. Try again.');
              else if (outcome === 'retryable') finish('The linked conversation message could not be opened. Try again.');
              else { finish('This linked conversation message is no longer available.'); ctx.layout.selectPanel(panelId); }
            };
            todoMessageRequests.get(requestId)?.cancel('Opening the linked message was interrupted. Try again.', true);
            todoMessageRequests.set(requestId, { panelId, panelWindow, cancel });
            stopObserving = observeTodoMessageNavigation(navigationGuard, ctx.layout.panelInfo, ctx.sessions.list,
              () => { cancel('Opening the linked message was interrupted. Try again.', true); });
            const timer = window.setTimeout(() => { cancel('The linked conversation message could not be opened. Try again.', true); }, 30_000);
            window.addEventListener('dsh-office:open-chat-message-result', receiveResult);
            window.dispatchEvent(new CustomEvent('dsh-office:open-chat-message', { detail: { requestId, sessionId, sequence } }));
            return;
          }
          if (data?.type === 'dsh-office:open-todo-email' && section === 'todo' && ctx.layout.panelInfo.getSnapshot().activePanelId === panelId) {
            const value = data.value as { id?: unknown; parentId?: unknown } | null;
            const owner = contextStore.getSnapshot();
            if (!owner?.organisationId || !owner.userId || !owner.workspaceId || !value || typeof value.id !== 'string' || !value.id || value.id.length > 1024 || typeof value.parentId !== 'string') return;
            const shared = /^shared:([a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?)$/u.exec(value.parentId);
            if (!shared && value.parentId !== 'inbox@estate-demo.example.com') return;
            window.dispatchEvent(new CustomEvent('dsh-office:open-email-message', { detail: { id: value.id, parentId: value.parentId, organisationId: owner.organisationId, userId: owner.userId, workspaceId: owner.workspaceId } }));
            ctx.layout.selectPanel(shared ? `dsh-email.shared.${shared[1]!}` : 'dsh-email.workbench');
            return;
          }
          if (data?.type === 'dsh-office:todo-invalidated' && ctx.layout.panelInfo.getSnapshot().activePanelId === panelId) {
            for (const listener of todoInvalidationListeners) listener();
            return;
          }
          if (data?.type === 'dsh-office:back-state' && typeof (data as { available?: unknown }).available === 'boolean') {
            const available = (data as { available: boolean }).available;
            mobileBack.set(panelId, available ? () => {
              if (ctx.layout.panelInfo.getSnapshot().activePanelId === panelId && frame.current?.contentWindow === panelWindow) {
                panelWindow.postMessage({ type: 'dsh-office:back' }, origin);
              }
            } : undefined);
            return;
          }
          if (data?.type === 'dsh-office:panel-ready') {
            mobileBack.set(panelId, undefined);
            panelWindow.postMessage({ type: 'dsh-office:back-support' }, origin);
            panelWindow.postMessage({
              type: 'dsh-office:panel-activity',
              active: ctx.layout.panelInfo.getSnapshot().activePanelId === panelId,
            }, origin);
            return;
          }
          if (data?.type === 'dsh-office:performance' && typeof data.value === 'object' && data.value !== null) {
            const value = data.value as Record<string, unknown>;
            const durationMs = value['durationMs'];
            const name = value['name'];
            if (typeof name !== 'string' || !['request', 'feature-module', 'shell-ready'].includes(name)
              || typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0 || durationMs > 120_000) return;
            const route = value['route'];
            const measuredSection = value['section'];
            if (name === 'shell-ready') {
              readyPanelWindow.current = panelWindow;
              schedulePanelSelectionMeasure();
            }
            const detail = {
              source: 'account-panel', panel: section, name, durationMs,
              ...(typeof route === 'string' && route.length <= 200 && route.startsWith('/') && !route.includes('=') ? { route } : {}),
              ...(typeof measuredSection === 'string' && measuredSection.length <= 40 ? { section: measuredSection } : {}),
              ...(typeof value['method'] === 'string' && value['method'].length <= 10 ? { method: value['method'] } : {}),
              ...(typeof value['outcome'] === 'string' && ['success', 'failure', 'aborted'].includes(value['outcome']) ? { outcome: value['outcome'] } : {}),
              ...(typeof value['status'] === 'number' && Number.isInteger(value['status']) ? { status: value['status'] } : {}),
            };
            try {
              if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('dsh-office:performance', { detail }));
              if (typeof performance === 'undefined') return;
              const suffix = typeof route === 'string' ? route : typeof measuredSection === 'string' ? measuredSection : section;
              const measureName = `dsh:account-${name}:${suffix}`;
              performance.clearMeasures(measureName);
              performance.measure(measureName, { start: Math.max(0, performanceNow() - durationMs), detail });
            } catch { /* diagnostics only */ }
            return;
          }
          if (data?.type === 'dsh-office:signout-ready' && shared.pendingSignOut && section === 'settings') {
            shared.pendingSignOut = false;
            if (shared.pendingSignOutTimer !== undefined) window.clearTimeout(shared.pendingSignOutTimer);
            shared.pendingSignOutTimer = undefined;
            panelWindow.postMessage({ type: 'dsh-office:request-signout' }, origin);
            return;
          }
          if (data?.type === 'dsh-office:signed-out' && typeof data.value === 'string' && context?.userId) {
            const nonce = data.value;
            if (!/^[a-f0-9-]{36}$/u.test(nonce)) return;
            clearNativeComposerDrafts();
            clearLocalDrafts({ userId: context.userId })
              .then(() => panelWindow.postMessage({ type: 'dsh-office:signed-out-ack', value: nonce }, origin))
              .catch(() => undefined);
            return;
          }
          if (data?.type === 'dsh-office:profile-changed') {
            window.dispatchEvent(new Event('dsh-office:refresh-context'));
            return;
          }
          if (data?.type === 'dsh-office:appearance-changed' && isAppearance(data.value)) {
            window.dispatchEvent(new Event('dsh-office:refresh-context'));
            return;
          }
          if (data?.type === 'dsh-office:section' || data?.type === 'dsh-office:destination') {
            // Kept-mounted account frames can finish old navigation after the
            // user has moved on. Only the visible source may steer the shell.
            if (ctx.layout.panelInfo.getSnapshot().activePanelId !== panelId) return;
            const pendingDestination = pendingExternalDestinations.get(section);
            if (pendingDestination !== undefined && data.destination !== pendingDestination) return;
            if (pendingDestination !== undefined) pendingExternalDestinations.delete(section);
            if (data.value === 'scheduled') {
              if (data.type === 'dsh-office:section') ctx.layout.selectPanel('schedules');
              return;
            }
            const current = contextStore.getSnapshot();
            const target = resolveExactAccountNavigation(data.value, data.destination, {
              properties: current?.crmScope != null || current?.estateAgents?.enabled === true,
              propertiesRoot: current !== null,
              people: canAccessPeople(current),
              today: current?.agencyExperience === true,
              work: current !== null && current.agencyExperience !== true,
              agencyBrand: current?.agencyExperience === true || current?.estateAgents?.enabled === true,
              website: current?.websiteEnabled === true,
              organisationId: current?.organisationId,
            });
            if (target) {
              publishPanelDestination(target.section, target.destination);
              if (data.type === 'dsh-office:section') ctx.layout.selectPanel(target.panel);
            }
          }
          if (data?.type === 'dsh-office:new-task' && typeof data.value === 'string' && data.value.length <= 4000) {
            if (ctx.layout.panelInfo.getSnapshot().activePanelId !== panelId) return;
            ctx.uiWorkspace.startSession(undefined, { prompt: data.value, whenDraftExists: 'replace' });
          }
          if ((data?.type === 'dsh-office:link-private-chat' || data?.type === 'dsh-office:new-property-chat')
            && section === 'properties') {
            if (ctx.layout.panelInfo.getSnapshot().activePanelId !== panelId) return;
            const value = parsePropertyBridgeRequest(data.value, linkRequestIds.current);
            if (!value) return;
            linkRequestIds.current = [...linkRequestIds.current.slice(-31), value.requestId];
            if (data.type === 'dsh-office:new-property-chat') {
              propertyChatStartAbort.current?.abort();
              setReadySession(null);
              setAssistantRequest(value);
              setPropertyChats([]);
              setPropertyChatsStatus('Loading private chats…');
              setPropertyChatsError(false);
              setPropertyChatsLoading(true);
              setPendingPropertySession('');
              return;
            }
            setReadySession(null);
            setLinkRequest(value);
            setSelectedSessionId('');
            setLinkConfirmed(false);
            setLinkStatus('');
            setLinkError(false);
          }
        };
        window.addEventListener('message', receive);
        return () => {
          window.removeEventListener('message', receive);
          for (const pending of todoMessageRequests.values()) {
            if (pending.panelId === panelId) pending.cancel('Opening the linked message was interrupted. Try again.', true);
          }
          mobileBack.set(panelId, undefined);
        };
      }, [accountOrigin, context?.userId]);
      React.useEffect(() => {
        if (!assistantRequest) return;
        const controller = new AbortController();
        const query = new URLSearchParams({ propertyId: assistantRequest.propertyId });
        if (assistantRequest.instructionId) query.set('instructionId', assistantRequest.instructionId);
        fetch(`/property-session-bindings?${query.toString()}`, {
          credentials: 'same-origin', headers: { accept: 'application/json' }, signal: controller.signal,
        }).then(async response => {
          if (!response.ok) throw new Error('Private property chats could not be loaded.');
          const value = await response.json() as { sessions?: unknown };
          const available = (Array.isArray(value.sessions) ? value.sessions : []).filter((item): item is PropertySessionListEntry => {
            if (!item || typeof item !== 'object') return false;
            const candidate = item as Partial<PropertySessionListEntry>;
            return typeof candidate.sessionId === 'string' && candidate.sessionId.length > 0 && candidate.sessionId.length <= 256
              && candidate.propertyId === assistantRequest.propertyId
              && (!assistantRequest.instructionId || candidate.instructionId === assistantRequest.instructionId)
              && (candidate.instructionId === null || isEntityId(candidate.instructionId))
              && Number.isSafeInteger(candidate.propertyRevision) && (candidate.propertyRevision ?? 0) > 0
              && (candidate.instructionId === null && candidate.instructionRevision === null
                || candidate.instructionId !== null && Number.isSafeInteger(candidate.instructionRevision) && (candidate.instructionRevision ?? 0) > 0)
              && Number.isFinite(candidate.boundAt) && (candidate.boundAt ?? 0) > 0
              && Number.isSafeInteger(candidate.boundEventSeq) && (candidate.boundEventSeq ?? -1) >= 0
              && (candidate.bindingMode === 'launch' || candidate.bindingMode === 'manual')
              && typeof candidate.title === 'string' && candidate.title.length > 0 && candidate.title.length <= 500
              && typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt)
              && candidate.updatedAt >= 0 && candidate.updatedAt <= 8.64e15;
          });
          setPropertyChats(available);
          setPropertyChatsStatus(available.length ? '' : 'No private chats have been started for this context yet.');
          setPropertyChatsError(false);
          setPropertyChatsLoading(false);
        }).catch((error: unknown) => {
          if (error instanceof DOMException && error.name === 'AbortError') return;
          setPropertyChats([]);
          setPropertyChatsStatus(error instanceof Error ? error.message : 'Private property chats could not be loaded.');
          setPropertyChatsError(true);
          setPropertyChatsLoading(false);
        });
        return () => controller.abort();
      }, [assistantRequest?.requestId]);
      React.useEffect(() => () => propertyChatStartAbort.current?.abort(), []);
      const candidates = Object.entries(sessions.byId)
        .filter((entry): entry is [string, NonNullable<typeof entry[1]>] => Boolean(entry[1]) && entry[1]?.blank !== true && entry[1]?.origin !== 'subagent')
        .sort((left, right) => right[1].updatedAt - left[1].updatedAt);
      const selectedSession = selectedSessionId ? sessions.byId[selectedSessionId] : undefined;
      const completePrivateChat = (action: 'link' | 'start' | 'resume', sessionId: string, selectionGeneration: number) => {
        const mayNavigate = ctx.layout.panelInfo.getSnapshot().activePanelId === panelId
          && panelSelectionGeneration.current === selectionGeneration;
        if (!mayNavigate) {
          setReadySession({ action, sessionId });
          if (action === 'link') setLinkStatus('Private chat linked. Open it when you’re ready.');
          else setPropertyChatsStatus('Private chat ready. Open it when you’re ready.');
          return;
        }
        setReadySession(null);
        if (action === 'link') {
          setLinkRequest(null);
          setSelectedSessionId('');
          setLinkConfirmed(false);
          setLinkStatus('');
          setLinkError(false);
        } else {
          setAssistantRequest(null);
          setPropertyChats([]);
          setPropertyChatsStatus('');
          setPendingPropertySession('');
        }
        ctx.uiWorkspace.openSession(sessionId);
      };
      const openReadySession = () => {
        if (!readySession || ctx.layout.panelInfo.getSnapshot().activePanelId !== panelId) return;
        const completed = readySession;
        setReadySession(null);
        if (completed.action === 'link') {
          setLinkRequest(null);
          setSelectedSessionId('');
          setLinkConfirmed(false);
          setLinkStatus('');
          setLinkError(false);
        } else {
          setAssistantRequest(null);
          setPropertyChats([]);
          setPropertyChatsStatus('');
          setPendingPropertySession('');
        }
        ctx.uiWorkspace.openSession(completed.sessionId);
      };
      const closeLink = () => {
        if (linking) return;
        setReadySession(null);
        setLinkRequest(null);
        setSelectedSessionId('');
        setLinkConfirmed(false);
        setLinkStatus('');
        setLinkError(false);
      };
      const linkPrivateChat = async () => {
        if (!linkRequest || !selectedSessionId || !linkConfirmed || linking || readySession
          || ctx.layout.panelInfo.getSnapshot().activePanelId !== panelId) return;
        const selectionGeneration = panelSelectionGeneration.current;
        setLinking(true);
        setLinkStatus('Checking the private chat…');
        setLinkError(false);
        try {
          await ctx.sessions.refresh();
          const current = ctx.sessions.list.getSnapshot().byId[selectedSessionId];
          if (!current || current.blank === true || current.origin === 'subagent') {
            throw new Error('That private chat is no longer available.');
          }
          if (current.running === true) {
            throw new Error('Wait for this chat to finish before linking it.');
          }
          const bindingPath = `/sessions/${encodeURIComponent(selectedSessionId)}/property-binding`;
          const existing = await fetch(bindingPath, { credentials: 'same-origin', headers: { accept: 'application/json' } });
          if (existing.ok) throw new Error('That private chat is already linked and cannot be moved to another property.');
          if (existing.status !== 404) throw new Error('The chat link could not be checked.');
          setLinkStatus('Linking new messages to the selected property…');
          const response = await fetch(bindingPath, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({
              propertyId: linkRequest.propertyId,
              ...(linkRequest.instructionId ? { instructionId: linkRequest.instructionId } : {}),
              bindingMode: 'manual',
              confirmed: true,
            }),
          });
          if (!response.ok) {
            const error = await response.json().catch(() => null) as { error?: unknown } | null;
            const message = typeof error?.error === 'string' ? error.error
              : error?.error && typeof error.error === 'object' && typeof (error.error as { message?: unknown }).message === 'string'
                ? (error.error as { message: string }).message : 'The private chat could not be linked.';
            throw new Error(message);
          }
          const value = await response.json().catch(() => null) as Partial<PropertySessionBinding> | null;
          if (value?.sessionId !== selectedSessionId || value.propertyId !== linkRequest.propertyId
            || value.instructionId !== (linkRequest.instructionId ?? null) || value.bindingMode !== 'manual'
            || !Number.isSafeInteger(value.propertyRevision) || (value.propertyRevision ?? 0) <= 0
            || value.instructionId === null && value.instructionRevision !== null
            || value.instructionId !== null && (!Number.isSafeInteger(value.instructionRevision)
              || (value.instructionRevision ?? 0) <= 0)) {
            throw new Error('The private chat link could not be verified.');
          }
          completePrivateChat('link', selectedSessionId, selectionGeneration);
        } catch (error) {
          setLinkStatus(error instanceof Error ? error.message : 'The private chat could not be linked.');
          setLinkError(true);
        } finally {
          setLinking(false);
        }
      };
      const closePropertyChats = () => {
        propertyChatStartAbort.current?.abort();
        setReadySession(null);
        setAssistantRequest(null);
        setPropertyChats([]);
        setPropertyChatsStatus('');
        setPropertyChatsError(false);
        setPropertyChatsLoading(false);
        setPendingPropertySession('');
      };
      const startPropertyChat = async () => {
        if (!assistantRequest || !context || propertyChatsBusy || propertyChatsLoading || readySession
          || ctx.layout.panelInfo.getSnapshot().activePanelId !== panelId) return;
        const selectionGeneration = panelSelectionGeneration.current;
        setPropertyChatsBusy(true);
        setPropertyChatsError(false);
        setPropertyChatsStatus('Checking the private workspace…');
        const controller = new AbortController();
        propertyChatStartAbort.current?.abort();
        propertyChatStartAbort.current = controller;
        let timedOut = false;
        const timeout = window.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, 15_000);
        try {
          const workspace = await resolvePrivateWorkspace(ctx, controller.signal);
          setPropertyChatsStatus('Starting a fresh private chat…');
          let sessionId = pendingPropertySession;
          if (!sessionId) {
            sessionId = freshPropertySessionRequest(workspace.workspaceId).sessionId;
            setPendingPropertySession(sessionId);
          }
          if (!ctx.sessions.list.getSnapshot().byId[sessionId]) {
            await ctx.sessions.refresh();
            if (!ctx.sessions.list.getSnapshot().byId[sessionId]) {
              const created = await ctx.sessions.create({ workspaceId: workspace.workspaceId, sessionId });
              if (created !== sessionId) throw new Error('The reserved property conversation could not be created.');
            }
          }
          const response = await fetch(`/sessions/${encodeURIComponent(sessionId)}/property-binding`, {
            method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({
              propertyId: assistantRequest.propertyId,
              ...(assistantRequest.instructionId ? { instructionId: assistantRequest.instructionId } : {}),
              bindingMode: 'manual', confirmed: true,
            }),
          });
          if (!response.ok) {
            const error = await response.json().catch(() => null) as { error?: unknown } | null;
            const message = typeof error?.error === 'string' ? error.error
              : error?.error && typeof error.error === 'object' && typeof (error.error as { message?: unknown }).message === 'string'
                ? (error.error as { message: string }).message : 'The private property chat could not be started.';
            throw new Error(message);
          }
          const value = await response.json().catch(() => null) as Partial<PropertySessionBinding> | null;
          if (value?.sessionId !== sessionId || value.propertyId !== assistantRequest.propertyId
            || value.instructionId !== (assistantRequest.instructionId ?? null) || value.bindingMode !== 'manual'
            || !hasNativePropertyBootstrapBoundary(value)
            || !Number.isSafeInteger(value.propertyRevision) || (value.propertyRevision ?? 0) <= 0
            || value.instructionId === null && value.instructionRevision !== null
            || value.instructionId !== null && (!Number.isSafeInteger(value.instructionRevision)
              || (value.instructionRevision ?? 0) <= 0)) {
            throw new Error('The private property chat could not be verified.');
          }
          completePrivateChat('start', sessionId, selectionGeneration);
        } catch (error) {
          if (controller.signal.aborted && !timedOut) return;
          setPropertyChatsStatus(error instanceof Error ? error.message : 'The private property chat could not be started.');
          if (timedOut) setPropertyChatsStatus('The private workspace is still loading. Try again.');
          setPropertyChatsError(true);
        } finally {
          window.clearTimeout(timeout);
          if (propertyChatStartAbort.current === controller) propertyChatStartAbort.current = null;
          setPropertyChatsBusy(false);
        }
      };
      const resumePropertyChat = async (chat: PropertySessionListEntry) => {
        if (!assistantRequest || propertyChatsBusy || readySession
          || ctx.layout.panelInfo.getSnapshot().activePanelId !== panelId) return;
        const selectionGeneration = panelSelectionGeneration.current;
        setPropertyChatsBusy(true);
        setPropertyChatsError(false);
        setPropertyChatsStatus('Opening the private chat…');
        try {
          const binding = await fetch(`/sessions/${encodeURIComponent(chat.sessionId)}/property-binding`, {
            credentials: 'same-origin', headers: { accept: 'application/json' },
          });
          if (!binding.ok) throw new Error('That private chat is no longer available.');
          const value = await binding.json().catch(() => null) as Partial<PropertySessionBinding> | null;
          // Same revision/boundary verification as the link and start flows:
          // the resumed binding must match the listed chat exactly.
          if (value?.sessionId !== chat.sessionId || value.propertyId !== assistantRequest.propertyId
            || value.instructionId !== chat.instructionId
            || assistantRequest.instructionId && value.instructionId !== assistantRequest.instructionId
            || !Number.isSafeInteger(value.propertyRevision) || value.propertyRevision !== chat.propertyRevision
            || value.instructionRevision !== chat.instructionRevision
            || value.bindingMode !== chat.bindingMode
            || !Number.isSafeInteger(value.boundEventSeq) || value.boundEventSeq !== chat.boundEventSeq) {
            throw new Error('That private chat no longer belongs to this property context.');
          }
          await ctx.sessions.refresh();
          if (!ctx.sessions.list.getSnapshot().byId[chat.sessionId]) {
            throw new Error('That private chat is no longer available.');
          }
          completePrivateChat('resume', chat.sessionId, selectionGeneration);
        } catch (error) {
          setPropertyChatsStatus(error instanceof Error ? error.message : 'The private chat could not be opened.');
          setPropertyChatsError(true);
        } finally {
          setPropertyChatsBusy(false);
        }
      };
      if (context === null) return h('div', { className: 'dsh-office-panel-message', role: 'status' }, `Loading ${label.toLowerCase()}…`);
      const url = new URL('/office-panel', context.accountURL);
      url.searchParams.set('workspace', context.workspaceId);
      if (context.agencyExperience && context.organisationId) url.searchParams.set('organisation', context.organisationId);
      url.hash = externalDestination;
      const frameKey = JSON.stringify([
        context.userId,
        context.organisationId,
        context.workspaceId,
        context.crmScope ?? null,
        context.crmPeopleEnabled === true,
        context.websiteEnabled === true,
        context.estateAgents?.enabled === true,
        context.agencyExperience === true,
      ]);

      return h(React.Fragment, null,
        h('iframe', {
          key: frameKey,
          // Do not expose the browser's blank child canvas before its themed document loads.
          style: { opacity: loadedFrameKey === frameKey ? 1 : 0, visibility: loadedFrameKey === frameKey ? 'visible' : 'hidden' },
          ref: frame, className: 'dsh-office-account-panel', title: label, src: url.href,
          'data-office-section': section,
          onLoad: () => {
            setLoadedFrameKey(frameKey);
            const finishedAt = performanceNow();
            const detail = { source: 'workspace-shell', name: 'account-frame-load', section, preloaded: frameWasPreloaded.current,
              durationMs: Math.round(Math.max(0, finishedAt - frameLoadStartedAt.current) * 10) / 10 };
            try {
              if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('dsh-office:performance', { detail }));
              if (typeof performance !== 'undefined') {
                const measureName = `dsh:account-frame-load:${section}`;
                performance.clearMeasures(measureName);
                performance.measure(measureName, { start: frameLoadStartedAt.current, end: finishedAt, detail });
              }
            } catch { /* diagnostics only */ }
            const expected = pendingExternalDestinations.get(section);
            if (expected !== undefined && frame.current && new URL(frame.current.src).hash === expected) {
              pendingExternalDestinations.delete(section);
            }
            frame.current?.contentWindow?.postMessage(
              { type: 'dsh-office:panel-activity', active: panelActive },
              new URL(context.accountURL).origin,
            );
          },
          ...(section === 'properties' && context.estateAgents?.voiceEnabled ? { allow: 'microphone' } : {}),
        }),
        h(Modal, {
          open: panelActive && linkRequest !== null,
          title: 'Link an existing private chat',
          closeLabel: 'Close chat linking',
          contentClassName: 'dsh-property-link',
          onClose: closeLink,
        },
          h('p', null, 'Choose a private chat. Chats that are currently working must finish before they can be linked.'),
          candidates.length > 0
            ? h('ul', { className: 'dsh-property-link__sessions', 'aria-label': 'Private chats' },
              ...candidates.map(([sessionId, session]) => h('li', { key: sessionId },
                h('label', null,
                  h('input', {
                    type: 'radio', name: 'property-private-chat', value: sessionId,
                    checked: selectedSessionId === sessionId,
                    disabled: linking || Boolean(readySession) || session.running === true,
                    onChange: () => { setSelectedSessionId(sessionId); setLinkConfirmed(false); setLinkStatus(''); },
                  }),
                  h('span', { className: 'dsh-property-link__session' },
                    h('strong', null, session.displayTitle?.trim() || 'Untitled private chat'),
                    h('span', null, session.running === true ? 'Running — wait for it to finish' : `Last used ${new Date(session.updatedAt).toLocaleDateString()}`),
                  ),
                ),
              )))
            : h('p', { role: 'status' }, 'There are no existing private chats to link.'),
          h('label', { className: 'dsh-property-link__confirm' },
            h('input', {
              type: 'checkbox', checked: linkConfirmed, disabled: !selectedSessionId || selectedSession?.running === true || linking || Boolean(readySession),
              onChange: (event: Event) => setLinkConfirmed((event.currentTarget as HTMLInputElement).checked),
            }),
            h('span', null, 'Only new messages and results will be linked. Earlier messages remain private and are not treated as property work.'),
          ),
          h('p', {
            className: 'dsh-property-link__status', role: linkError ? 'alert' : 'status',
            ...(linkError ? { 'data-error': true } : {}),
          }, linkStatus),
          h('div', { className: 'dsh-property-link__actions' },
            h('button', { type: 'button', disabled: linking, onClick: closeLink }, 'Cancel'),
            readySession?.action === 'link'
              ? h('button', { type: 'button', disabled: linking, onClick: openReadySession }, 'Open chat')
              : h('button', {
                type: 'button', disabled: !selectedSessionId || !linkConfirmed || selectedSession?.running === true || linking,
                onClick: () => linkPrivateChat().catch(() => undefined),
              }, linking ? 'Linking…' : 'Link private chat'),
          ),
        ),
        h(Modal, {
          open: panelActive && assistantRequest !== null,
          title: 'Private property chats',
          closeLabel: 'Close private property chats',
          contentClassName: 'dsh-property-chats',
          onClose: closePropertyChats,
        },
          h('p', null, assistantRequest?.instructionId
            ? 'Start fresh or return to a private chat for this instruction.'
            : 'Start fresh or return to a private chat for this property.'),
          h('button', {
            type: 'button', className: 'dsh-property-chats__new', disabled: propertyChatsBusy || propertyChatsLoading,
            onClick: readySession && readySession.action !== 'link'
              ? openReadySession : () => startPropertyChat().catch(() => undefined),
          }, readySession && readySession.action !== 'link'
            ? 'Open chat' : propertyChatsBusy && pendingPropertySession ? 'Starting…' : 'Start new private chat'),
          propertyChats.length > 0 && h('ul', { className: 'dsh-property-chats__list', 'aria-label': 'Existing private property chats' },
            ...propertyChats.map(chat => h('li', { key: chat.sessionId },
              h('button', {
                type: 'button', disabled: propertyChatsBusy || Boolean(readySession),
                onClick: () => resumePropertyChat(chat).catch(() => undefined),
              },
                h('strong', null, chat.title),
                h('span', null, chat.instructionId === null ? 'Property-wide' : 'Instruction'),
                h('time', { dateTime: new Date(chat.updatedAt).toISOString() }, new Date(chat.updatedAt).toLocaleDateString()),
              ),
            )),
          ),
          h('p', {
            className: 'dsh-property-chats__status', role: propertyChatsError ? 'alert' : 'status',
            ...(propertyChatsError ? { 'data-error': true } : {}),
          }, propertyChatsStatus),
        ),
      );
    };
  }

  return AccountPanel;
}
