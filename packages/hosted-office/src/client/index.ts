// Navigation glyphs adapted from Lucide (ISC): /office-assets/lucide-license.txt
import { applyNativeScheduleBridge } from './schedule-ux-bridge.js';
import { createOfficeSchedulePage } from './schedule-page.js';
import type { OfficeWorkspaceContext, WorkspaceProfileSource } from '../../../../apps/frontend/src/contracts/workspace-host.js';
import { applyDeliverableUx } from './deliverable-ux.js';
import {
  LEGACY_ACCOUNT_PANELS,
  resolveExactAccountNavigation,
} from './account-navigation.js';
import {
  beginLaunchIntentRestore,
  type LaunchContext,
  type resolvePrivateWorkspace,
  type SnapshotStore,
} from './launch-intent.js';
import { installNativeAppearanceBridge, type NativeThemeRuntime } from './native-appearance.js';
import { captureDocumentPreviewChat, installNativeDraftRecovery } from './native-drafts.js';
import type { DocumentPreviewChat } from '../../../../apps/frontend/src/shared/document-preview.js';
import { observeRunningToolResults } from './todo-agent-refresh.js';
import {
  propertyWorkBinding,
  removeUnsupportedPropertyWork,
  type PropertyWorkSidebarController,
} from './property-work-sidebar.js';
import { parseWorkspaceScreen, workspacePanelDestination, workspaceScreenHref } from './workspace-route.js';
import { frameCoalescer } from './frame-coalescer.js';
import { createMobileBackStore } from './mobile-back.js';
import { collapseMobileGuide } from './mobile-guide.js';
import { createComposerVoiceAction } from './composer-voice.js';
import { createComposerLiveVoice } from './live-voice.js';
import { OFFICE_CSS } from './office-styles.js';
import { createAccountPanel, type AccountPanelSharedState } from './account-panel.js';
import { createPropertyWorkTab } from './property-work-tab.js';
import { createOfficeComponents } from './office-components.js';
import { createTodoComponents } from './todo-components.js';
import type { UiConversation } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { InputTriggerServiceContract } from '@deepseek-ai/dsh-client-ui-input-trigger/client';
import { OFFICE_HELP_CSS } from './help.js';
import type { OfficeContext, ReactModule } from './client-types.js';

export type { OfficeContext, ReactModule } from './client-types.js';

type ModuleRequire = (id: string) => Record<string, unknown>;

interface ClientModuleLoader {
  load(registration: {
    id: string;
    factory(require: ModuleRequire): Record<string, unknown>;
  }): void;
}

export interface ClientContext extends LaunchContext {
  inputTriggers: InputTriggerServiceContract;
  uiConversation: Pick<UiConversation, 'events'>;
  connection: {
    generation: SnapshotStore<unknown | undefined>;
  };
  layout: LaunchContext['layout'] & {
    panelInfo: SnapshotStore<{ activePanelId: string | null }>;
  };
  get(name: 'workspaces'): LaunchContext['workspaces'];
  effect(effect: () => void | (() => void), label?: string): void;
  theme: NativeThemeRuntime;
  slots: {
    inject(name: string, effect: () => (() => void) | Iterable<() => void>): () => void;
    register(options: Record<string, unknown>, component: (props: Record<string, unknown>) => unknown): () => void;
  };
  uiWorkspace: LaunchContext['uiWorkspace'] & {
    startSession(workspaceId?: string, options?: {
      prompt?: string;
      whenDraftExists?: 'keep' | 'replace' | 'append';
    }): void;
  };
  sidebarRight: LaunchContext['sidebarRight'] & PropertyWorkSidebarController;
  sidebarRightTabs: {
    register(definition: {
      id: string;
      kind: string;
      keepMounted?: boolean;
      title(address: string): string;
    }): () => void;
  };
}

const STYLE_ID = '@dsh-office/hosted-office/client';
const ACCOUNT_PANELS = [
  { id: 'office-todo', section: 'todo', label: 'To-Do' },
  { id: 'office-calendar', section: 'calendar', label: 'Calendar' },
  { id: 'office-today', section: 'today', label: 'Today' },
  { id: 'estate-properties', section: 'properties', label: 'Properties' },
  { id: 'estate-people', section: 'people', label: 'People' },
  { id: 'office-website', section: 'website', label: 'Website' },
  { id: 'office-settings', section: 'settings', label: 'Settings' },
  { id: 'office-agency-brand', section: 'agency-brand', label: 'Agency brand' },
  ...LEGACY_ACCOUNT_PANELS,
] as const;

const PROPERTY_WORK_TAB_ID = '@dsh-office/property-work';
const EMPTY_ACCOUNT_SESSION_LIST: ReturnType<ClientContext['sessions']['list']['getSnapshot']> = { phase: 'idle', byId: {} };
const subscribeEmptyAccountSessions = (_listener: () => void): (() => void) => () => undefined;
const getEmptyAccountSessions = (): typeof EMPTY_ACCOUNT_SESSION_LIST => EMPTY_ACCOUNT_SESSION_LIST;

const CONTEXT_RELOAD_STORAGE_KEY = 'dsh-office-context-reload-at';
const CONTEXT_RELOAD_WINDOW_MS = 60_000;

/**
 * Reload at most once per window: a persistent server-side context mismatch
 * (401/403/409 on every refresh) must not loop reloads indefinitely. When
 * the guard trips, the existing page stays put and the failure is logged
 * instead of reloading.
 */
function reloadContextOnce(): void {
  try {
    const last = Number(sessionStorage.getItem(CONTEXT_RELOAD_STORAGE_KEY) ?? 0);
    if (Number.isFinite(last) && Date.now() - last < CONTEXT_RELOAD_WINDOW_MS) {
      console.warn('[hosted-office] Office context still mismatched; not reloading again.');
      return;
    }
    sessionStorage.setItem(CONTEXT_RELOAD_STORAGE_KEY, String(Date.now()));
  } catch { /* storage unavailable: fall through to a single reload attempt */ }
  location.reload();
}

function canAccessPeople(context: OfficeContext | null): boolean {
  return context?.crmPeopleEnabled === true || context?.crmScope === 'full';
}

function isAppearance(value: unknown): value is OfficeContext['theme']['appearance'] {
  return value === 'system' || value === 'light' || value === 'dark';
}
function draftIdentity(context: OfficeContext | null) {
  return context?.agencyExperience && context.userId && context.organisationId
    ? { userId: context.userId, organisationId: context.organisationId }
    : null;
}

const moduleWindow = window as unknown as Window & {
  __ModuleLoader__: ClientModuleLoader;
  officeAppearance?: {
    resolved: 'light' | 'dark';
    setPreference(preference: OfficeContext['theme']['appearance']): string;
  };
};

moduleWindow.__ModuleLoader__.load({
  id: '@dsh-office/hosted-office',
  factory(require) {
    const React = require('react') as unknown as ReactModule;
    const { Modal } = require('@deepseek-ai/dsh-client-ui-primitives');
    const nativeSchedule = require('@deepseek-ai/dsh-client-ui-schedule') as unknown as {
      apply(context: unknown): void;
      inject?: readonly string[];
      __officeScheduleView?: unknown;
    };
    const nativeDeliverables = require('@deepseek-ai/dsh-client-ui-deliverables') as unknown as {
      apply(context: unknown): void;
      inject?: readonly string[];
    };
    const frontend = require('@dsh-office/frontend') as unknown as {
      style: string;
      mountOfficeViews(ctx: OfficeWorkspaceContext, source: WorkspaceProfileSource, css: string, capturePreviewChat: () => DocumentPreviewChat | undefined): void;
    };
    const visualize = require('@nagi-ovo/dsh-visualize') as unknown as {
      inject?: readonly string[];
      apply(context: unknown): void;
    };
    const h = React.createElement;
    let officeContext: OfficeContext | null = null;
    const shared: AccountPanelSharedState = { pendingSignOut: false };
    const mobileBack = createMobileBackStore();
    const panelDestinations = new Map<string, string>();
    const panelDestinationListeners = new Map<string, Set<(destination: string) => void>>();
    const pendingExternalDestinations = new Map<string, string>();
    const registeredAccountPanels = new Set<string>();
    const accountPanelRegistrationListeners = new Set<() => void>();
    const contextListeners = new Set<() => void>();
    const profileRefreshListeners = new Set<() => void>();
    const todoInvalidationListeners = new Set<() => void>();
    const todoChatRequests = new Map<string, {
      sessionId: string;
      promise: Promise<void>;
      signal: AbortSignal;
      workspace?: Awaited<ReturnType<typeof resolvePrivateWorkspace>>;
      reference?: { release(): void };
      commit?: Promise<void>;
      durableMayExist: boolean;
      refresh(): void;
      release(): void;
    }>();
    const clearTodoChatRequests = () => {
      for (const pending of todoChatRequests.values()) pending.release();
      todoChatRequests.clear();
    };
    const todoMessageRequests = new Map<string, { panelId: string; panelWindow: Window; cancel(error: string, force?: boolean): void }>();
    let todoMessageAnnouncement: HTMLElement | undefined;
    let todoMessageAnnouncementTimer: number | undefined;
    const announceTodoMessage = () => {
      const status = todoMessageAnnouncement;
      if (!status) return;
      window.clearTimeout(todoMessageAnnouncementTimer);
      status.textContent = '';
      todoMessageAnnouncementTimer = window.setTimeout(() => {
        if (todoMessageAnnouncement === status) status.textContent = 'Linked conversation message opened.';
      }, 0);
    };
    const bridgeRequestId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

    let routeDestinationChanged: ((destination: string) => void) | undefined;

    const contextStore: SnapshotStore<OfficeContext | null> = {
      getSnapshot: () => officeContext,
      subscribe(listener) {
        contextListeners.add(listener);
        return () => contextListeners.delete(listener);
      },
    };

    function publishContext(next: OfficeContext): void {
      if (officeContext && (officeContext.userId !== next.userId || officeContext.organisationId !== next.organisationId)) clearTodoChatRequests();
      officeContext = next;
      if (!panelDestinations.has('today')) panelDestinations.set('today', next.agencyExperience === true ? '#today' : '#work');
      document.documentElement.dataset.officeTheme = 'dsh';
      if (moduleWindow.officeAppearance) moduleWindow.officeAppearance.setPreference(next.theme.appearance);
      else document.documentElement.dataset.appearancePreference = next.theme.appearance;
      for (const listener of contextListeners) listener();
    }

    function publishProfileRefresh(): void {
      for (const listener of profileRefreshListeners) listener();
    }

    function publishPanelDestination(section: string, destination: string): void {
      panelDestinations.set(section, destination);
      for (const listener of panelDestinationListeners.get(section) ?? []) listener(destination);
      routeDestinationChanged?.(destination);
    }

    async function waitForOfficeContext(signal: AbortSignal): Promise<OfficeContext> {
      signal.throwIfAborted();
      if (officeContext) return officeContext;
      return new Promise<OfficeContext>((resolve, reject) => {
        const finish = () => {
          if (signal.aborted) {
            cleanup();
            reject(signal.reason);
          } else if (officeContext) {
            cleanup();
            resolve(officeContext);
          }
        };
        const cleanup = () => {
          contextListeners.delete(finish);
          signal.removeEventListener('abort', finish);
        };
        contextListeners.add(finish);
        signal.addEventListener('abort', finish, { once: true });
        finish();
      });
    }

    async function waitForAccountPanel(panel: string, signal: AbortSignal): Promise<void> {
      signal.throwIfAborted();
      if (registeredAccountPanels.has(panel)) return;
      await new Promise<void>((resolve, reject) => {
        const finish = () => {
          if (signal.aborted) {
            cleanup();
            reject(signal.reason);
          } else if (registeredAccountPanels.has(panel)) {
            cleanup();
            resolve();
          }
        };
        const cleanup = () => {
          accountPanelRegistrationListeners.delete(finish);
          signal.removeEventListener('abort', finish);
        };
        accountPanelRegistrationListeners.add(finish);
        signal.addEventListener('abort', finish, { once: true });
        finish();
      });
      signal.throwIfAborted();
    }

    async function openAccountDestination(
      ctx: ClientContext,
      section: unknown,
      destination: unknown,
      signal: AbortSignal,
      beforeSelect?: () => void,
    ): Promise<string> {
      const current = await waitForOfficeContext(signal);
      const target = resolveExactAccountNavigation(section, destination, {
        properties: current.crmScope != null || current.estateAgents?.enabled === true,
        propertiesRoot: true,
        people: canAccessPeople(current),
        today: current.agencyExperience === true,
        work: current.agencyExperience !== true,
        agencyBrand: current.agencyExperience === true || current.estateAgents?.enabled === true,
        website: current.websiteEnabled === true,
        organisationId: current.organisationId,
      });
      if (!target) throw new Error('The account destination is unavailable.');
      if (target.panel !== 'schedules' && !target.panel.startsWith('dsh-email.')) {
        await waitForAccountPanel(target.panel, signal);
      }
      signal.throwIfAborted();
      if (target.panel !== 'schedules') {
        if (!target.panel.startsWith('dsh-email.')
          && target.destination !== `#${target.section}`
          && panelDestinations.get(target.section) !== target.destination) {
          pendingExternalDestinations.set(target.section, target.destination);
        }
        publishPanelDestination(target.section, target.destination);
      }
      beforeSelect?.();
      ctx.layout.selectPanel(target.panel);
      return target.destination;
    }

    const {
      registerOfficeHelp, OfficeMark, OfficeName, HeroBrand, Empty,
      CalendarIcon, TodoIcon, ScheduleIcon, TodayIcon, PeopleIcon, WebsiteIcon,
      AccountFooter, StarterActions, MobileShell,
    } = createOfficeComponents({
      React, contextStore, panelDestinations, mobileBack, shared,
      publishPanelDestination, openAccountDestination,
    });
    const {
      GlobalTodoCapture, ConversationValuationEnquiry,
      ConversationTodoCapture, ConversationTodoPrepareCard,
    } = createTodoComponents({
      React, contextStore, bridgeRequestId, todoInvalidationListeners, shared,
      TodoIcon, openAccountDestination,
    });
    const AccountPanel = createAccountPanel({
      React, Modal, contextStore, panelDestinations, profileRefreshListeners,
      panelDestinationListeners, pendingExternalDestinations, todoInvalidationListeners,
      todoChatRequests, todoMessageRequests, bridgeRequestId, mobileBack, shared,
      subscribeEmptyAccountSessions, getEmptyAccountSessions, announceTodoMessage,
      publishPanelDestination, canAccessPeople, isAppearance,
    });
    const PropertyWorkTab = createPropertyWorkTab({ React, Modal, contextStore });
    function PanelRedirect(ctx: ClientContext, target: string, section: string, label: string, destination?: string): () => unknown {
      return function OfficePanelRedirect(): unknown {
        React.useEffect(() => {
          if (destination) panelDestinations.set(section, destination);
          ctx.layout.selectPanel(target);
        }, []);
        return h('div', { className: 'dsh-office-panel-message', role: 'status' }, `Opening ${label.toLowerCase()}…`);
      };
    }

    function installStyles(): () => void {
      const previous = document.getElementById(STYLE_ID);
      if (previous !== null) return () => undefined;
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.dataset.plugin = '@dsh-office/hosted-office';
      style.textContent = `${OFFICE_CSS}\n${OFFICE_HELP_CSS}`;
      document.head.appendChild(style);
      return () => style.remove();
    }

    function installAccessibleOfficeCopy(): () => void {
      const update = () => {
        const newLabel = officeContext?.agencyExperience ? 'New chat' : 'New task';
        for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-label="New session" i],button[data-office-new-task]'))) {
          button.setAttribute('aria-label', newLabel);
          button.dataset.officeNewTask = '';
          for (const span of Array.from(button.querySelectorAll('span'))) {
            // Preserve the nodes React reconciles when the sidebar switches to its compact rail.
            const label = span.firstChild;
            if (label instanceof Text && label === span.lastChild && label.data !== newLabel
              && ['new session', 'new task', 'new chat'].includes(label.data.trim().toLowerCase())) {
              label.data = newLabel;
            }
          }
        }
        for (const input of Array.from(document.querySelectorAll<HTMLElement>('[data-placeholder]'))) {
          const placeholder = input.dataset.placeholder ?? '';
          if (placeholder.toLowerCase().includes('describe what you want to build')) {
            input.dataset.placeholder = 'What would you like to get done?';
          }
        }
        for (const input of Array.from(document.querySelectorAll<HTMLElement>('[data-composer-input]'))) {
          const label = input.getAttribute('aria-label')?.toLowerCase() ?? '';
          if (label.includes('describe what you want to build') || label.includes('message or run a task')) {
            input.setAttribute('aria-label', 'What would you like to get done?');
          }
        }
        for (const placeholder of Array.from(document.querySelectorAll<HTMLElement>('[data-composer-placeholder]'))) {
          const copy = placeholder.textContent?.trim().toLowerCase() ?? '';
          if (copy.includes('describe what you want to build')) placeholder.replaceChildren('What would you like to get done?');
        }
      };
      update();
      const queuedUpdate = frameCoalescer(
        update,
        callback => requestAnimationFrame(callback),
        handle => { cancelAnimationFrame(handle); },
      );
      const observer = new MutationObserver(() => { queuedUpdate.schedule(); });
      observer.observe(document.body, { childList: true, subtree: true });
      const unsubscribe = contextStore.subscribe(update);
      return () => { observer.disconnect(); queuedUpdate.dispose(); unsubscribe(); };
    }

    function installMobileGuideGuard(ctx: ClientContext): () => void {
      const mobile = window.matchMedia('(max-width: 767px)');
      const update = () => {
        const visibleGuide = document.querySelector('[data-sidebar-right-panel="fullscreen"] [data-sidebar-right-guide]');
        collapseMobileGuide(ctx.sidebarRight, officeContext?.agencyExperience === true && mobile.matches && visibleGuide !== null);
      };
      const queued = frameCoalescer(update, callback => requestAnimationFrame(callback), handle => { cancelAnimationFrame(handle); });
      const observer = new MutationObserver(() => { queued.schedule(); });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-sidebar-right-panel'] });
      const unsubscribe = contextStore.subscribe(update);
      mobile.addEventListener('change', update);
      update();
      return () => { observer.disconnect(); queued.dispose(); unsubscribe(); mobile.removeEventListener('change', update); };
    }

    function installNativeMobileBack(ctx: ClientContext): () => void {
      let previousPanel: string | null = null;
      let previousButton: HTMLButtonElement | null = null;
      const mobile = window.matchMedia('(max-width: 767px)');
      const update = () => {
        const active = ctx.layout.panelInfo.getSnapshot().activePanelId;
        const native = active === 'schedules' || active === 'dsh-email.workbench' || active?.startsWith('dsh-email.shared.') === true;
        const dialogOpen = Array.from(document.querySelectorAll<HTMLElement>('dialog[open], [role=dialog][aria-modal=true], [role=alertdialog]')).some(dialog => dialog.getClientRects().length > 0);
        const target = native && !dialogOpen && mobile.matches && officeContext?.agencyExperience === true
          ? Array.from(document.querySelectorAll<HTMLButtonElement>('[data-global-panel] [data-office-native-back]')).findLast(button =>
            button.parentElement !== null && button.parentElement.getClientRects().length > 0 && !button.closest('[hidden],[inert],[aria-hidden="true"]')) ?? null
          : null;
        const candidate = target && !target.matches(':disabled') && target.getAttribute('aria-disabled') !== 'true' ? target : null;
        if (active === previousPanel && candidate === previousButton) return;
        if (previousPanel) mobileBack.set(previousPanel, undefined);
        previousButton?.removeAttribute('data-office-native-back-active');
        previousPanel = native ? active : null;
        previousButton = candidate;
        if (previousPanel && candidate) {
          candidate.setAttribute('data-office-native-back-active', '');
          const panel = previousPanel;
          mobileBack.set(panel, () => {
            if (ctx.layout.panelInfo.getSnapshot().activePanelId === panel && candidate.isConnected && !candidate.matches(':disabled') && candidate.getAttribute('aria-disabled') !== 'true') candidate.click();
          });
        }
      };
      const queued = frameCoalescer(update, callback => requestAnimationFrame(callback), handle => { cancelAnimationFrame(handle); });
      const observer = new MutationObserver(() => { queued.schedule(); });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'inert', 'disabled', 'aria-disabled', 'open', 'class', 'data-office-native-back'] });
      const unsubscribePanel = ctx.layout.panelInfo.subscribe(update);
      const unsubscribeContext = contextStore.subscribe(update);
      mobile.addEventListener('change', update);
      update();
      return () => { observer.disconnect(); queued.dispose(); unsubscribePanel(); unsubscribeContext(); mobile.removeEventListener('change', update); previousButton?.removeAttribute('data-office-native-back-active'); if (previousPanel) mobileBack.set(previousPanel, undefined); };
    }

    function installOfficeTitle(): () => void {
      const update = () => {
        const next = document.title.replace(/DeepSeek Harness/gi, 'DSH Office');
        if (next !== document.title) document.title = next;
      };
      update();
      const title = document.querySelector('title');
      if (title === null) return () => undefined;
      const observer = new MutationObserver(update);
      observer.observe(title, { childList: true, characterData: true, subtree: true });
      return () => observer.disconnect();
    }

    return {
      inject: Array.from(new Set([
        ...(nativeSchedule.inject ?? []),
        ...(nativeDeliverables.inject ?? []),
        ...(visualize.inject ?? []),
        'slots', 'connection', 'inputTriggers', 'layout', 'sessions', 'theme', 'uiConversation', 'uiWorkspace', 'workspaces', 'sidebarRight', 'sidebarRightTabs',
      ])),
      apply(ctx: ClientContext) {
        try {
        applyNativeScheduleBridge(ctx, nativeSchedule, () => createOfficeSchedulePage(React, nativeSchedule.__officeScheduleView));
        applyDeliverableUx(ctx, nativeDeliverables);
        visualize.apply(ctx);
        frontend.mountOfficeViews(ctx, contextStore, frontend.style, () => {
          const account = contextStore.getSnapshot();
          if (!account?.userId || !account.organisationId) return undefined;
          return captureDocumentPreviewChat(ctx, () => {
            const current = contextStore.getSnapshot();
            return ctx.layout.panelInfo.getSnapshot().activePanelId === null
              && current?.userId === account.userId && current?.organisationId === account.organisationId
              && current?.workspaceId === account.workspaceId;
          });
        });
        const openHelp = registerOfficeHelp(ctx);
        ctx.effect(installStyles, 'hosted-office: client styles');
        ctx.effect(() => () => clearTodoChatRequests(), 'hosted-office: To-Do conversation reservations');
        ctx.effect(() => {
          const status = document.createElement('div');
          status.setAttribute('role', 'status');
          status.setAttribute('aria-live', 'polite');
          status.setAttribute('aria-atomic', 'true');
          status.setAttribute('data-office-message-announcement', '');
          status.style.cssText = 'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0';
          document.body.append(status);
          todoMessageAnnouncement = status;
          return () => {
            window.clearTimeout(todoMessageAnnouncementTimer);
            if (todoMessageAnnouncement === status) todoMessageAnnouncement = undefined;
            status.remove();
          };
        }, 'hosted-office: linked message announcements');
        ctx.effect(installAccessibleOfficeCopy, 'hosted-office: accessible office copy');
        ctx.effect(installOfficeTitle, 'hosted-office: document title');
        ctx.effect(() => observeRunningToolResults(
          ctx.sessions as unknown as Parameters<typeof observeRunningToolResults>[0],
          () => { for (const listener of todoInvalidationListeners) listener(); },
        ), 'hosted-office: refresh To-Do after agent tools');
        ctx.effect(() => installMobileGuideGuard(ctx), 'hosted-office: mobile guide');
        ctx.effect(() => installNativeMobileBack(ctx), 'hosted-office: mobile back');
        ctx.slots.inject('shell.bottom', () => ctx.slots.register(
          { name: 'shell.bottom' },
          MobileShell(ctx, openHelp),
        ));
        ctx.slots.inject('shell.overlay', () => ctx.slots.register(
          { name: 'shell.overlay', id: 'office-todo-capture' }, GlobalTodoCapture,
        ));
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register(
          { name: 'conversation.session.header.actions', id: 'office-todo-message', order: 30 }, ConversationTodoCapture(),
        ));
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register(
          { name: 'conversation.session.header.actions', id: 'office-valuation-enquiry', order: 31 }, ConversationValuationEnquiry(ctx),
        ));
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register(
          { name: 'conversation.input.dock', id: 'office-todo-prepare', order: 30 }, ConversationTodoPrepareCard(ctx),
        ));
        ctx.effect(() => installNativeDraftRecovery(ctx, () => draftIdentity(officeContext), contextStore.subscribe), 'hosted-office: private drafts');
        ctx.effect(() => installNativeAppearanceBridge({
          theme: ctx.theme,
          getPreference: () => {
            const contextAppearance = contextStore.getSnapshot()?.theme.appearance;
            if (isAppearance(contextAppearance)) return contextAppearance;
            const bootstrapAppearance = document.documentElement.dataset.appearancePreference;
            return isAppearance(bootstrapAppearance) ? bootstrapAppearance : undefined;
          },
          getResolved: () => moduleWindow.officeAppearance?.resolved
            ?? (document.documentElement.dataset.appearance === 'dark' ? 'dark' : 'light'),
          subscribePreference: contextStore.subscribe,
          subscribeResolved: listener => {
            window.addEventListener('dsh-office:appearance-change', listener);
            return () => window.removeEventListener('dsh-office:appearance-change', listener);
          },
        }), 'hosted-office: Paper appearance');
        ctx.effect(() => {
          let disposed = false;
          let request: AbortController | null = null;

          const refresh = async () => {
            if (disposed || document.visibilityState === 'hidden' || request !== null) return;
            request = new AbortController();
            try {
              const response = await fetch('/office-context', {
                credentials: 'same-origin',
                headers: { accept: 'application/json' },
                signal: request.signal,
              });
              if (!response.ok) {
                if ([401, 403, 409].includes(response.status)) reloadContextOnce();
                return;
              }
              const value = await response.json() as Partial<OfficeContext>;
              if (typeof value.accountURL !== 'string' || typeof value.workspaceId !== 'string'
                || !isAppearance(value.theme?.appearance)) return;
              if (officeContext && (officeContext.workspaceId !== value.workspaceId
                || officeContext.userId !== value.userId
                || officeContext.organisationId !== value.organisationId)) {
                reloadContextOnce();
                return;
              }
              publishContext(value as OfficeContext);
              publishProfileRefresh();
            } catch (error) {
              if (!(error instanceof DOMException && error.name === 'AbortError')) console.warn('[hosted-office] Could not refresh office context.');
            } finally {
              request = null;
            }
          };

          const onVisibility = () => {
            if (document.visibilityState === 'visible') refresh().catch(() => undefined);
          };
          const refreshOnFocus = () => { refresh().catch(() => undefined); };
          const timer = window.setInterval(refreshOnFocus, 30_000);
          window.addEventListener('focus', refreshOnFocus);
          window.addEventListener('dsh-office:refresh-context', refreshOnFocus);
          document.addEventListener('visibilitychange', onVisibility);
          refresh().catch(() => undefined);

          return () => {
            disposed = true;
            request?.abort();
            window.clearInterval(timer);
            window.removeEventListener('focus', refreshOnFocus);
            window.removeEventListener('dsh-office:refresh-context', refreshOnFocus);
            document.removeEventListener('visibilitychange', onVisibility);
          };
        }, 'hosted-office: live account context');

        ctx.effect(() => {
          const restore = beginLaunchIntentRestore({
            ...ctx,
            // Cordis services are not enumerable context fields. Pass the
            // launch dependencies explicitly instead of relying on the spread.
            layout: ctx.layout,
            sessions: ctx.sessions,
            // Cordis exposes this controller through get(); unlike the other
            // injected launch services it is not a direct context property.
            workspaces: ctx.get('workspaces'),
            uiWorkspace: ctx.uiWorkspace,
            sidebarRight: ctx.sidebarRight,
            conversation: ctx.conversation,
            accountNavigation: {
              async open(section, destination, signal) {
                await openAccountDestination(ctx, section, destination, signal);
              },
            },
          });
          let disposed = false;
          let applyingLocation = false;
          let locationNavigation: AbortController | undefined;
          let unsubscribePanel: (() => void) | undefined;

          const writeLocation = (destination: string | null, mode: 'push' | 'replace') => {
            const next = workspaceScreenHref(location.href, destination);
            const current = `${location.pathname}${location.search}${location.hash}`;
            if (next === current) return;
            if (mode === 'push') history.pushState(history.state as unknown, '', next);
            else history.replaceState(history.state as unknown, '', next);
          };
          const selectedDestination = () => workspacePanelDestination(
            ctx.layout.panelInfo.getSnapshot().activePanelId,
            panelDestinations,
          );
          const syncSelectedPanel = (mode: 'push' | 'replace') => {
            if (disposed || applyingLocation) return;
            const destination = selectedDestination();
            if (destination !== undefined) writeLocation(destination, mode);
          };
          const restoreLocation = async (source: 'startup' | 'history') => {
            locationNavigation?.abort();
            const parsed = parseWorkspaceScreen(location.href);
            if (!parsed.route) {
              applyingLocation = true;
              try {
                // On startup Harness owns native Conversation restoration. A
                // history navigation back from a screen only reveals it.
                if (source === 'history') ctx.layout.selectPanel(null);
                if (parsed.present) writeLocation(null, 'replace');
              } finally {
                applyingLocation = false;
              }
              return;
            }
            const controller = new AbortController();
            locationNavigation = controller;
            let supersededByUser = false;
            let selectingLocation = false;
            const unsubscribeSupersession = ctx.layout.panelInfo.subscribe(() => {
              if (selectingLocation || controller.signal.aborted) return;
              supersededByUser = true;
              controller.abort();
            });
            applyingLocation = true;
            try {
              let restoredDestination: string | undefined;
              try {
                restoredDestination = await openAccountDestination(
                  ctx,
                  parsed.route.section,
                  parsed.route.destination,
                  controller.signal,
                  () => { selectingLocation = true; },
                );
              } catch (error) {
                if (controller.signal.aborted && !supersededByUser) return;
                if (!supersededByUser) {
                  writeLocation(null, 'replace');
                  selectingLocation = true;
                  ctx.layout.selectPanel(null);
                  if (error instanceof Error && error.message === 'The account destination is unavailable.') return;
                  throw error;
                }
              }
              if (!supersededByUser && restoredDestination) writeLocation(restoredDestination, 'replace');
            } finally {
              if (locationNavigation === controller) {
                locationNavigation = undefined;
                applyingLocation = false;
              }
              unsubscribeSupersession();
            }
            if (supersededByUser) syncSelectedPanel('push');
          };
          const onPopState = () => { void restoreLocation('history').catch((error: unknown) => {
            if (!disposed) console.warn('[hosted-office] Could not restore the workspace screen.', error);
          }); };

          const initialiseRouting = async (hadIntent: boolean) => {
            if (disposed) return;
            if (hadIntent) syncSelectedPanel('replace');
            else await restoreLocation('startup');
            if (disposed) return;
            unsubscribePanel = ctx.layout.panelInfo.subscribe(() => syncSelectedPanel('push'));
            routeDestinationChanged = destination => {
              if (applyingLocation) return;
              const active = ctx.layout.panelInfo.getSnapshot().activePanelId;
              if (workspacePanelDestination(active, panelDestinations) === destination) writeLocation(destination, 'push');
            };
            window.addEventListener('popstate', onPopState);
          };
          void restore.completion.catch((error: unknown) => {
            if (!restore.signal.aborted) console.warn('[hosted-office] Could not restore the workspace launch. Reload to retry.', error);
            return false;
          }).then(initialiseRouting).catch((error: unknown) => {
            if (!restore.signal.aborted) console.warn('[hosted-office] Could not restore the workspace screen.', error);
          });
          return () => {
            disposed = true;
            restore.dispose();
            locationNavigation?.abort();
            unsubscribePanel?.();
            routeDestinationChanged = undefined;
            window.removeEventListener('popstate', onPopState);
          };
        }, 'hosted-office: launch intent');

        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: PROPERTY_WORK_TAB_ID,
          kind: 'property-work',
          keepMounted: true,
          title: () => 'Property',
        }), 'hosted-office: property work tab');
        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: PROPERTY_WORK_TAB_ID,
          inject: (sessionId: string) => ({ sessionId }),
        }, PropertyWorkTab(ctx) as (props: Record<string, unknown>) => unknown));

        ctx.effect(() => {
          const opened = new Set<string>();
          let request: AbortController | undefined;
          const sync = () => {
            const sessionId = ctx.sidebarRight.mounted.getSnapshot();
            request?.abort();
            request = undefined;
            if (!sessionId || opened.has(sessionId)) return;
            const controller = new AbortController();
            request = controller;
            fetch(`/sessions/${encodeURIComponent(sessionId)}/property-binding`, {
              credentials: 'same-origin', headers: { accept: 'application/json' }, signal: controller.signal,
            }).then(async response => {
              // A failed request is not evidence that a previously saved binding
              // disappeared. Preserve the layout and retry on the next mount.
              if (!response.ok) return;
              const available = propertyWorkBinding(await response.json(), sessionId) !== null;
              if (ctx.sidebarRight.mounted.getSnapshot() !== sessionId) return;
              if (!available) {
                removeUnsupportedPropertyWork(
                  ctx.sidebarRight,
                  sessionId,
                  false,
                );
                return;
              }
              opened.add(sessionId);
              ctx.sidebarRight.openTab('property-work');
            }).catch((error: unknown) => {
              if (!(error instanceof DOMException && error.name === 'AbortError')) {
                console.warn('[hosted-office] Could not inspect the property conversation context.');
              }
            }).finally(() => { if (request === controller) request = undefined; });
          };
          const unsubscribe = ctx.sidebarRight.mounted.subscribe(sync);
          sync();
          return () => { request?.abort(); unsubscribe(); };
        }, 'hosted-office: property work companion');

        ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({ name: 'sidebar.brand.mark', priority: -100 }, OfficeMark as (props: Record<string, unknown>) => unknown));
        ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({ name: 'sidebar.brand.name', priority: -100 }, OfficeName));
        ctx.slots.inject('sidebar.settings', () => ctx.slots.register({ name: 'sidebar.settings', priority: -100 }, AccountFooter(ctx)));
        ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({ name: 'conversation.hero.brand.mark', priority: -100 }, HeroBrand));
        ctx.slots.inject('conversation.hero.agentPreset', () => ctx.slots.register({ name: 'conversation.hero.agentPreset', priority: -100 }, Empty));

        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'office-starters',
          order: -100,
        }, StarterActions(ctx)));

        ctx.slots.inject('conversation.input.permission', () => ctx.slots.register({ name: 'conversation.input.permission', priority: -100 }, Empty));
        ctx.slots.inject('conversation.input.model', () => ctx.slots.register({ name: 'conversation.input.model', priority: -100 }, Empty));
        const LiveVoice = createComposerLiveVoice(
          React,
          contextStore,
          ctx.layout.panelInfo,
          async destination => {
            const section = destination === '#email' ? 'email'
              : destination === '#calendar' ? 'calendar'
                : destination === '#scheduled' ? 'scheduled'
                  : destination === '#people' ? 'people'
                    : destination === '#todo' ? 'todo'
                      : destination === '#today' ? 'today' : 'properties';
            await openAccountDestination(ctx, section, destination, AbortSignal.timeout(5_000));
          },
          sessionId => { ctx.uiWorkspace.openSession(sessionId); },
          (sessionId, prompt) => {
            const binding = ctx.sessions.binding(sessionId);
            return binding
              ? ctx.conversation.input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'keep' })
              : 'blocked';
          },
        );
        ctx.slots.inject('conversation.input.activity', () => ctx.slots.register({
          name: 'conversation.input.activity', id: 'office-live-voice', order: -100,
        }, LiveVoice));
        const ComposerVoiceAction = createComposerVoiceAction(React, ctx.layout.panelInfo);
        ctx.slots.inject('conversation.input.voice', () => ctx.slots.register({ name: 'conversation.input.voice' }, ComposerVoiceAction));
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'activity', order: 0, priority: -100,
        }, Empty));
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'usage', order: 1, priority: -100,
        }, Empty));
        const navigation = [
          { id: 'office-todo', order: -82, label: 'To-Do', component: TodoIcon },
          { id: 'office-calendar', order: -81, label: 'Calendar', component: CalendarIcon },
          { id: 'schedules', order: -80, label: 'Scheduled tasks', component: ScheduleIcon },
        ];
        ctx.effect(() => {
          let removePeopleNavigation: (() => void) | undefined;
          const syncPeopleNavigation = () => {
            const enabled = canAccessPeople(contextStore.getSnapshot());
            if (enabled && removePeopleNavigation === undefined) {
              removePeopleNavigation = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
                name: 'sidebar.panellist', id: 'estate-people', order: -83, priority: -100, label: () => 'People',
              }, PeopleIcon));
            } else if (!enabled && removePeopleNavigation !== undefined) {
              removePeopleNavigation();
              removePeopleNavigation = undefined;
            }
          };
          const unsubscribe = contextStore.subscribe(syncPeopleNavigation);
          syncPeopleNavigation();
          return () => { unsubscribe(); removePeopleNavigation?.(); };
        }, 'hosted-office: CRM people navigation');

        ctx.effect(() => {
          let removeWebsite: (() => void) | undefined;
          const sync = () => {
            const enabled = contextStore.getSnapshot()?.websiteEnabled === true;
            if (enabled && !removeWebsite) removeWebsite = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
              name: 'sidebar.panellist', id: 'office-website', order: -82, priority: -100, label: () => 'Website',
            }, WebsiteIcon));
            else if (!enabled && removeWebsite) { removeWebsite(); removeWebsite = undefined; }
          };
          const unsubscribe = contextStore.subscribe(sync);
          sync();
          return () => { unsubscribe(); removeWebsite?.(); };
        }, 'hosted-office: Website navigation');

        const registerNavigation = (item: typeof navigation[number]) => ctx.slots.register({
            name: 'sidebar.panellist', id: item.id, order: item.order, priority: -100, label: () => item.label,
          }, item.component);
        for (const item of navigation) {
          ctx.slots.inject('sidebar.panellist', () => registerNavigation(item));
        }
        const agencyNavigation = [
          { id: 'office-today', order: -100, label: 'Today', component: TodayIcon },
        ];
        ctx.slots.inject('sidebar.panellist', () => {
          let registered = false;
          let remove: (() => void)[] = [];
          const sync = () => {
            const enabled = officeContext?.agencyExperience === true;
            if (enabled === registered) return;
            registered = enabled;
            for (const cleanup of remove) cleanup();
            remove = enabled ? agencyNavigation.map(registerNavigation) : [];
          };
          sync();
          const unsubscribe = contextStore.subscribe(sync);
          return () => { unsubscribe(); for (const cleanup of remove) cleanup(); };
        });

        for (const panel of ACCOUNT_PANELS) {
          const component = 'redirect' in panel
            ? PanelRedirect(ctx, panel.redirect, panel.section, panel.label, 'destination' in panel ? panel.destination : undefined)
            : AccountPanel(ctx, panel.id, panel.section, panel.label);
          ctx.slots.inject('main', () => {
            const remove = ctx.slots.register({ name: 'main', key: panel.id }, component);
            registeredAccountPanels.add(panel.id);
            for (const listener of accountPanelRegistrationListeners) listener();
            return () => {
              registeredAccountPanels.delete(panel.id);
              remove();
            };
          });
        }
        } catch (error) {
          console.error('[hosted-office] Client activation failed:', error);
          throw error;
        }
      },
    };
  },
});
