import type { TurnTailOwnerProps } from '@deepseek-ai/dsh-client-ui-chat/client';
import { getHelpGuide, type HelpResult } from '../help-catalogue.js';
import { HELP_TURN_KEY, helpTurnDefinition } from './help-turn.js';
import { createOfficeHelp } from './help.js';
import { mobileShellModel } from './mobile-shell.js';
import type { createMobileBackStore } from './mobile-back.js';
import { workspacePanelDestination } from './workspace-route.js';
import type { SnapshotStore } from './launch-intent.js';
import type { AccountPanelSharedState } from './account-panel.js';
import type { ClientContext, OfficeContext, ReactModule } from './index.js';

const STARTERS = [
  { label: 'Draft a document', prompt: 'Help me draft a professional document. Ask me for the purpose, audience and key points before you begin.' },
  { label: 'Create a brochure', destination: 'estate-properties' },
  { label: 'Analyse a spreadsheet', prompt: 'Help me analyse a spreadsheet in my workspace. Ask which file to use and what decision or question I need to answer.' },
  { label: 'Create a presentation', prompt: 'Help me create a presentation. Ask me for the audience, objective and source material before you begin.' },
  { label: 'Summarise my files', prompt: 'Help me summarise files in my workspace. Ask which files or folder to use and what I need from the summary.' },
] as const;

function canAccessPeople(context: OfficeContext | null): boolean {
  return context?.crmPeopleEnabled === true || context?.crmScope === 'full';
}

interface OfficeComponentsRuntime {
  React: ReactModule;
  contextStore: SnapshotStore<OfficeContext | null>;
  panelDestinations: Map<string, string>;
  mobileBack: ReturnType<typeof createMobileBackStore>;
  shared: AccountPanelSharedState;
  publishPanelDestination(section: string, destination: string): void;
  openAccountDestination(
    ctx: ClientContext,
    section: string,
    destination: string,
    signal: AbortSignal,
    beforeSelect?: () => void,
  ): Promise<string>;
}

export function createOfficeComponents(runtime: OfficeComponentsRuntime) {
  const {
    React, contextStore, panelDestinations, mobileBack, shared,
    publishPanelDestination, openAccountDestination,
  } = runtime;
  const h = React.createElement;
  const { HelpPanel, HelpCard } = createOfficeHelp(React);

  function registerOfficeHelp(ctx: ClientContext): () => void {
    const readLocation = (): string | null => {
      const guide = new URL(location.href).searchParams.get('help');
      return guide === 'guides' || (guide !== null && getHelpGuide(guide)) ? guide : null;
    };
    let selection = readLocation();
    const listeners = new Set<() => void>();
    const subscribe = (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    const snapshot = () => selection;
    const useProfile = () => React.useSyncExternalStore(contextStore.subscribe, contextStore.getSnapshot, contextStore.getSnapshot);
    const canUseEstate = (profile: OfficeContext | null) => profile?.estateAgents?.enabled === true || profile?.agencyExperience === true;
    const refreshLocation = () => {
      const next = readLocation();
      if (next === selection) return;
      selection = next;
      for (const listener of listeners) listener();
    };
    const selectHelp = (guide: string | null) => {
      const url = new URL(location.href);
      if (guide === null) url.searchParams.delete('help');
      else url.searchParams.set('help', guide);
      if (url.href !== location.href) history.replaceState(history.state as unknown, '', url);
      refreshLocation();
    };
    const openHelp = () => selectHelp('guides');
    const closeHelp = () => selectHelp(null);
    const guideHref = (guide: string): string => {
      const url = new URL(location.pathname, location.origin);
      url.searchParams.set('help', guide);
      return url.href;
    };
    const onNavigate = async ({ section, hash }: { section: string; hash: string }) => {
      await openAccountDestination(ctx, section, hash, AbortSignal.timeout(5000));
      closeHelp();
    };

    ctx.effect(() => {
      window.addEventListener('popstate', refreshLocation);
      return () => window.removeEventListener('popstate', refreshLocation);
    }, 'hosted-office: help links');
    const helpCommand = { name: 'help', description: 'Find a DSH guide or ask how to do something' };
    ctx.effect(() => ctx.inputTriggers.registerSource({
      trigger: '/', name: helpCommand.name, showGroupTitle: false,
      async candidates(_session, { position, query }) {
        return position === 'leading' && helpCommand.name.startsWith(query.toLowerCase()) ? [helpCommand] : [];
      },
      onPick: () => ({ text: '/help ' }),
    }), 'hosted-office: help slash command');
    ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register(
      { name: 'sidebar.footer.action', id: 'office-help' },
      ({ wide }) => h('button', {
        type: 'button', className: 'dsh-office-sidebar-action', 'aria-label': 'Help',
        title: wide ? undefined : 'Help', onClick: (event: MouseEvent) => {
          (event.currentTarget as HTMLButtonElement).focus();
          openHelp();
        },
      }, h(HelpIcon, { size: 16 }), wide && h('span', null, 'Help')),
    ));
    ctx.slots.inject('shell.overlay', () => ctx.slots.register(
      { name: 'shell.overlay', id: 'office-help-panel' },
      () => {
        const selected = React.useSyncExternalStore(subscribe, snapshot, snapshot);
        const profile = useProfile();
        const panel = React.useSyncExternalStore(ctx.layout.panelInfo.subscribe, ctx.layout.panelInfo.getSnapshot, ctx.layout.panelInfo.getSnapshot);
        const section = workspacePanelDestination(panel.activePanelId, panelDestinations)?.slice(1).split('/')[0];
        return h(HelpPanel, {
          open: selected !== null, initialGuideId: selected === 'guides' ? undefined : selected ?? undefined,
          section, canUseEstate: canUseEstate(profile), onClose: closeHelp, onNavigate,
        });
      },
    ));
    ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register(
      { name: 'conversation.session.header.actions', id: 'office-help-workspace-title', order: 0 },
      () => h('h1', { className: 'dsh-help-workspace-title' }, 'Workspace'),
    ));
    ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register(
      { name: 'conversation.session.header.utilities', id: 'office-help-new-chat', order: 0 },
      () => h('button', {
        className: 'dsh-help-new-chat', type: 'button', onClick: () => { ctx.uiWorkspace.startSession(); },
      }, 'New chat'),
    ));
    function HelpTurnCard({ result, completed }: { result: HelpResult; completed: boolean }): unknown {
      return h(HelpCard, { result, completed, canUseEstate: canUseEstate(useProfile()), onOpenGuide: selectHelp, onNavigate, guideHref });
    }
    ctx.slots.inject('conversation.chat.turnTail', () => {
      const unregisterDefinition = ctx.uiConversation.events.register(helpTurnDefinition);
      const unregisterSlot = ctx.slots.register({ name: 'conversation.chat.turnTail', id: 'office-help-card', order: 90 }, props => {
        const { turn, seq } = props as unknown as TurnTailOwnerProps;
        const source = turn.data.source(HELP_TURN_KEY);
        const help = React.useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
        return help && help.seq < seq ? h(HelpTurnCard, { result: help.result, completed: turn.end?.data.reason.kind === 'completed' }) : null;
      });
      return () => { unregisterSlot(); unregisterDefinition(); };
    });
    return openHelp;
  }

  function OfficeMark({ size = 24 }: { size?: number }): unknown {
    return h('span', {
      className: 'dsh-office-mark',
      style: { width: `${size}px`, height: `${size}px` },
      'aria-hidden': 'true',
    }, 'DSH');
  }

  function OfficeName(): unknown {
    return h('span', { className: 'dsh-office-wordmark' }, 'DSH Office');
  }

  function HeroBrand(): unknown {
    return h('span', { className: 'dsh-office-hero-brand' },
      h(OfficeMark, { size: 34 }),
      h('span', { className: 'dsh-office-hero-title' }, 'What would you like to get done?'),
    );
  }

  function Empty(): null {
    return null;
  }

  function createIcon(path: string): (props: Record<string, unknown>) => unknown {
    return function OfficeNavigationIcon({ size = 20 }: Record<string, unknown>): unknown {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.75,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { flexShrink: 0 },
      }, h('path', { d: path }));
    };
  }

  const CalendarIcon = createIcon('M8 2v4 M16 2v4 M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z M3 10h18 M8 14h.01 M12 14h.01 M16 14h.01 M8 18h.01 M12 18h.01 M16 18h.01');
  const TodoIcon = createIcon('M4 6l2 2 3-3 M12 7h8 M4 13l2 2 3-3 M12 14h8 M12 20h8');
  const ScheduleIcon = createIcon('M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z M12 6v6l4 2');
  const SettingsIcon = createIcon('M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z M19 13.8l1.5 1.2-2 3.5-1.9-.7a8 8 0 0 1-2.1 1.2l-.3 2h-4l-.3-2a8 8 0 0 1-2.1-1.2l-1.9.7-2-3.5 1.5-1.2a8 8 0 0 1 0-2.5L4 10.1l2-3.5 1.9.7A8 8 0 0 1 10 6.1l.3-2h4l.3 2a8 8 0 0 1 2.1 1.2l1.9-.7 2 3.5-1.5 1.2a8 8 0 0 1 0 2.5z');
  const ProfileIcon = createIcon('M15.5 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0z M4.5 20a7.5 7.5 0 0 1 15 0');
  const SignOutIcon = createIcon('M10 4H5v16h5 M14 8l4 4-4 4 M8 12h10');
  const TodayIcon = createIcon('M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0z M12 2v2 M12 20v2 M4.93 4.93l1.41 1.41 M17.66 17.66l1.41 1.41 M2 12h2 M20 12h2 M6.34 17.66l-1.41 1.41 M19.07 4.93l-1.41 1.41');
  const ChevronIcon = createIcon('m9 6 6 6-6 6');
  const PropertiesIcon = createIcon('M3 11.5 12 4l9 7.5 M5 10v10h14V10 M9 20v-6h6v6');
  const WebsiteIcon = createIcon('M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z M2 12h20 M12 2a16 16 0 0 1 0 20 16 16 0 0 1 0-20z');
  const EmailIcon = createIcon('M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z M2 7l10 7L22 7');
  const MoreIcon = createIcon('M6 12a1 1 0 1 1-2 0 1 1 0 1 1 2 0z M13 12a1 1 0 1 1-2 0 1 1 0 1 1 2 0z M20 12a1 1 0 1 1-2 0 1 1 0 1 1 2 0z');
  const ComposeIcon = createIcon('M12 7H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6 M17 4l3 3 M10 14l1-4 7-7 3 3-7 7-4 1z');

  const HelpIcon = createIcon('M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z M9 9a3 3 0 1 1 4.4 2.65c-.92.48-1.4 1.1-1.4 2.35 M12 17h.01');

  function AccountFooter(ctx: ClientContext): (props: Record<string, unknown>) => unknown {
    return function OfficeAccountFooter({ wide }: Record<string, unknown>): unknown {
      const context = React.useSyncExternalStore(contextStore.subscribe, contextStore.getSnapshot, contextStore.getSnapshot);
      const name = typeof context?.accountName === 'string' ? context.accountName.trim() : '';
      const email = typeof context?.accountEmail === 'string' ? context.accountEmail.trim() : '';
      const initial = Array.from(name)[0]?.toLocaleUpperCase();
      const menuId = React.useId();
      const trigger = React.useRef<HTMLButtonElement | null>(null);
      const menu = React.useRef<HTMLDivElement | null>(null);
      const [open, setOpen] = React.useState(false);
      React.useEffect(() => {
        const element = menu.current;
        if (!element) return;
        const onToggle = (event: Event) => {
          const shown = (event as ToggleEvent).newState === 'open';
          setOpen(shown);
          if (shown) element.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
        };
        element.addEventListener('toggle', onToggle);
        return () => { element.removeEventListener('toggle', onToggle); };
      }, []);
      const positionMenu = () => {
        if (!trigger.current || !menu.current) return;
        const rect = trigger.current.getBoundingClientRect();
        const width = Math.min(320, window.innerWidth - 24);
        menu.current.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))}px`;
        menu.current.style.bottom = `${Math.max(12, window.innerHeight - rect.top + 8)}px`;
        menu.current.style.maxHeight = `${Math.max(80, rect.top - 16)}px`;
      };
      const closeMenu = () => { if (menu.current?.matches(':popover-open')) menu.current.hidePopover(); };
      const openSettings = () => {
        closeMenu();
        publishPanelDestination('settings', '#settings');
        ctx.layout.selectPanel('office-settings');
      };
      return h(React.Fragment, null, h('button', {
        type: 'button',
        className: wide ? 'dsh-office-profile' : 'dsh-office-profile dsh-office-profile-compact',
        'aria-label': name ? `${name}, account menu` : 'Account menu',
        'aria-haspopup': 'menu', 'aria-expanded': open,
        popoverTarget: menuId, ref: trigger,
        title: wide ? name || 'Account' : 'Account',
        onClick: positionMenu,
      },
        h('span', { className: 'dsh-office-profile-avatar', 'aria-hidden': 'true' }, initial ?? h(ProfileIcon, { size: 18 })),
        wide && h('span', { className: 'dsh-office-profile-name' }, name || 'Account'),
        wide && h('span', { className: 'dsh-office-profile-chevron', 'aria-hidden': 'true' }, h(ChevronIcon, { size: 16 })),
      ), h('div', { id: menuId, ref: menu, popover: 'auto', role: 'menu', 'aria-label': 'Account', className: 'dsh-account-menu', onKeyDown: (event: KeyboardEvent) => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        const items = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
        if (!items.length) return;
        event.preventDefault();
        const current = items.indexOf(document.activeElement as HTMLButtonElement);
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
          : event.key === 'ArrowDown' ? (current + 1) % items.length : (current + items.length - 1) % items.length;
        items[index]?.focus();
      } },
        h('div', { className: 'dsh-account-menu__identity' },
          h('span', { className: 'dsh-office-profile-avatar', 'aria-hidden': 'true' }, initial ?? h(ProfileIcon, { size: 20 })),
          h('div', { className: 'dsh-account-menu__identity-text' }, h('strong', null, name || 'Account'), email && h('span', null, email)),
        ),
        h('div', { className: 'dsh-account-menu__group' }, h('button', { type: 'button', role: 'menuitem', className: 'dsh-account-menu__item', onClick: openSettings },
          h(SettingsIcon, { size: 18 }), h('span', { className: 'dsh-account-menu__item-label' }, 'Account settings'), h('span', { className: 'dsh-account-menu__item-chevron', 'aria-hidden': 'true' }, h(ChevronIcon, { size: 16 })),
        )),
        h('div', { className: 'dsh-account-menu__group' }, h('button', { type: 'button', role: 'menuitem', className: 'dsh-account-menu__item', disabled: !context, onClick: () => {
          if (!context) return;
          shared.pendingSignOut = true;
          if (shared.pendingSignOutTimer !== undefined) window.clearTimeout(shared.pendingSignOutTimer);
          shared.pendingSignOutTimer = window.setTimeout(() => { shared.pendingSignOut = false; shared.pendingSignOutTimer = undefined; }, 10_000);
          openSettings();
          const frame = document.querySelector<HTMLIFrameElement>('iframe.dsh-office-account-panel[data-office-section="settings"]');
          frame?.contentWindow?.postMessage({ type: 'dsh-office:signout-ping' }, new URL(context.accountURL).origin);
        } }, h(SignOutIcon, { size: 18 }), h('span', { className: 'dsh-account-menu__item-label' }, 'Sign out'))),
      ));
    };
  }

  function StarterActions(ctx: ClientContext): (props: Record<string, unknown>) => unknown {
    return function OfficeStarterActions(props: Record<string, unknown>): unknown {
      const context = React.useSyncExternalStore(contextStore.subscribe, contextStore.getSnapshot, contextStore.getSnapshot);
      const session = props.session as { blank?: boolean } | undefined;
      if (session?.blank !== true) return null;
      return h('div', { className: 'dsh-office-starters', 'aria-label': 'Suggested tasks' },
        ...STARTERS.map(starter => h('button', {
          key: starter.label,
          type: 'button',
          className: 'dsh-office-starter',
          disabled: 'destination' in starter && context === null,
          onClick: () => {
            if ('destination' in starter) {
              ctx.layout.selectPanel(starter.destination);
            } else ctx.uiWorkspace.startSession(undefined, {
              prompt: starter.prompt,
              whenDraftExists: 'replace',
            });
          },
        }, starter.label)),
      );
    };
  }

  const PeopleIcon = createIcon('M18 21a8 8 0 0 0-16 0 M15 8a5 5 0 1 1-10 0 5 5 0 0 1 10 0z M22 20c0-3.37-2-6.5-4-8a5 5 0 0 0-.45-8.3');

  function MobileShell(ctx: ClientContext, openHelp: () => void): () => unknown {
    return function OfficeMobileShell(): unknown {
      const context = React.useSyncExternalStore(contextStore.subscribe, contextStore.getSnapshot, contextStore.getSnapshot);
      const panel = React.useSyncExternalStore(ctx.layout.panelInfo.subscribe, ctx.layout.panelInfo.getSnapshot, ctx.layout.panelInfo.getSnapshot);
      const sessions = React.useSyncExternalStore(ctx.sessions.list.subscribe, ctx.sessions.list.getSnapshot, ctx.sessions.list.getSnapshot);
      const generation = React.useSyncExternalStore(ctx.connection.generation.subscribe, ctx.connection.generation.getSnapshot, ctx.connection.generation.getSnapshot);
      React.useSyncExternalStore(mobileBack.subscribe, mobileBack.getSnapshot, mobileBack.getSnapshot);
      const [moreOpen, setMoreOpen] = React.useState(false);
      const moreId = React.useId();
      const moreButton = React.useRef<HTMLButtonElement | null>(null);
      const moreMenu = React.useRef<HTMLDivElement | null>(null);
      React.useEffect(() => {
        if (!moreOpen) return;
        moreMenu.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
        const close = (event: KeyboardEvent) => { if (event.key === 'Escape') { setMoreOpen(false); moreButton.current?.focus(); } };
        window.addEventListener('keydown', close);
        return () => { window.removeEventListener('keydown', close); };
      }, [moreOpen]);
      if (context?.agencyExperience !== true) {
        return generation === undefined ? h('div', { className: 'dsh-office-startup-status', role: 'status', 'aria-live': 'polite' }, 'Connecting to your workspace…') : null;
      }
      const active = panel.activePanelId;
      const model = mobileShellModel(active, canAccessPeople(context), sessions.byId);
      const select = (id: string) => { setMoreOpen(false); ctx.layout.selectPanel(id); };
      const tab = (id: string, label: string, Icon: (props: Record<string, unknown>) => unknown) => h('button', {
        key: id, type: 'button', className: 'dsh-mobile-nav__item', 'aria-current': active === id ? 'page' : undefined,
        onClick: () => { select(id); },
      }, h(Icon, { size: 21 }), h('span', null, label));
      return h('div', { className: 'dsh-mobile-shell', 'data-office-chat-active': active === null ? '' : undefined },
        generation === undefined && h('div', { className: 'dsh-office-startup-status', role: 'status', 'aria-live': 'polite' }, 'Connecting to your workspace…'),
        h('header', { className: 'dsh-mobile-topbar' }, h('div', { className: 'dsh-mobile-topbar__leading' },
          mobileBack.has(active) ? h('button', {
            type: 'button', className: 'dsh-mobile-topbar__back', 'aria-label': 'Back', onClick: () => { mobileBack.invoke(active); },
          }, h('svg', { width: 22, height: 22, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'm15 18-6-6 6-6' }))) : null,
          h('h1', null, model.title)), h('button', {
          type: 'button', onClick: () => { setMoreOpen(false); ctx.uiWorkspace.startSession(); },
        }, h(ComposeIcon, { size: 16 }), 'New chat')),
        moreOpen && h('div', { id: moreId, ref: moreMenu, className: 'dsh-mobile-more', role: 'menu', 'aria-label': 'More', onKeyDown: (event: KeyboardEvent) => {
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          const items = Array.from(moreMenu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
          if (!items.length) return;
          event.preventDefault();
          const current = items.indexOf(document.activeElement as HTMLButtonElement);
          const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
            : event.key === 'ArrowDown' ? (current + 1) % items.length : (current + items.length - 1) % items.length;
          items[index]?.focus();
        } },
          h('div', { className: 'dsh-mobile-more__section' },
            h('button', { type: 'button', role: 'menuitem', onClick: () => { setMoreOpen(false); window.dispatchEvent(new Event('dsh-office:open-todo-capture')); } }, h(TodoIcon, { size: 19 }), h('span', null, 'Add to-do')),
            h('button', { type: 'button', role: 'menuitem', onClick: () => { select('office-calendar'); } }, h(CalendarIcon, { size: 19 }), h('span', null, 'Calendar')),
            h('button', { type: 'button', role: 'menuitem', onClick: () => { select('office-todo'); } }, h(TodoIcon, { size: 19 }), h('span', null, 'To-Do')),
            context.websiteEnabled === true && h('button', { type: 'button', role: 'menuitem', onClick: () => { select('office-website'); } }, h(PropertiesIcon, { size: 19 }), h('span', null, 'Website')),
            h('button', { type: 'button', role: 'menuitem', onClick: () => { select('dsh-email.workbench'); } }, h(EmailIcon, { size: 19 }), h('span', null, 'Email')),
            h('button', { type: 'button', role: 'menuitem', onClick: () => { select('schedules'); } }, h(ScheduleIcon, { size: 19 }), h('span', null, 'Scheduled tasks')),
            h('button', { type: 'button', role: 'menuitem', onClick: () => {
              moreButton.current?.focus(); setMoreOpen(false); openHelp();
            } }, 'Help'),
          ),
          model.conversations.length > 0 && h('div', { className: 'dsh-mobile-more__section' }, h('span', { className: 'dsh-mobile-more__label' }, 'All conversations'),
            ...model.conversations.map(([id, session]) => h('button', { key: id, type: 'button', role: 'menuitem', onClick: () => { setMoreOpen(false); ctx.uiWorkspace.openSession(id); } }, h('span', null, session.displayTitle?.trim() || 'Untitled chat')))),
          h('div', { className: 'dsh-mobile-more__section' }, h('button', { type: 'button', role: 'menuitem', onClick: () => { select('office-settings'); } }, h(SettingsIcon, { size: 19 }), h('span', null, 'Account settings'))),
        ),
        h('nav', { className: 'dsh-mobile-nav', 'aria-label': 'Primary' },
          tab('office-today', 'Today', TodayIcon), tab('estate-properties', 'Properties', PropertiesIcon),
          model.primaryIds.includes('estate-people') ? tab('estate-people', 'People', PeopleIcon) : null,
          h('button', { ref: moreButton, type: 'button', className: 'dsh-mobile-nav__item', 'aria-current': model.moreActive ? 'page' : undefined, 'aria-expanded': moreOpen, 'aria-haspopup': 'menu', 'aria-controls': moreOpen ? moreId : undefined, onClick: () => { setMoreOpen(value => !value); } }, h(MoreIcon, { size: 21 }), h('span', null, 'More')),
        ));
    };
  }

  return {
    registerOfficeHelp, OfficeMark, OfficeName, HeroBrand, Empty,
    CalendarIcon, TodoIcon, ScheduleIcon, TodayIcon, PeopleIcon, WebsiteIcon,
    AccountFooter, StarterActions, MobileShell,
  };
}
