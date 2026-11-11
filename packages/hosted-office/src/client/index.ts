import { applyScheduleUx } from './schedule-ux.js';
import { applyDeliverableUx } from './deliverable-ux.js';
import { beginLaunchIntentRestore, type LaunchContext, type SnapshotStore } from './launch-intent.js';
import { installNativeAppearanceBridge, type NativeThemeRuntime } from './native-appearance.js';
import { clearLocalDrafts, clearNativeComposerDrafts, installNativeDraftRecovery } from './native-drafts.js';

type ModuleRequire = (id: string) => Record<string, unknown>;

interface ClientModuleLoader {
  load(registration: {
    id: string;
    factory(require: ModuleRequire): Record<string, unknown>;
  }): void;
}

interface OfficeContext {
  accountURL: string;
  accountName?: string;
  workspaceId: string;
  userId?: string;
  organisationId?: string;
  agencyExperience?: boolean;
  estateAgents?: { enabled: boolean; voiceEnabled?: boolean };
  crmScope?: 'full' | 'catalogue_demo' | null;
  crmPeopleEnabled?: boolean;
  capabilities?: { webSearch: boolean; webFetch: boolean };
  theme: {
    preference: string;
    effective: 'google' | 'microsoft' | 'dsh';
    default: string;
    appearance: 'system' | 'light' | 'dark';
  };
}

interface ClientContext extends LaunchContext {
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
}

interface ReactModule {
  Fragment: unknown;
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown;
  useEffect(effect: () => void | (() => void), dependencies: readonly unknown[]): void;
  useLayoutEffect(effect: () => void | (() => void), dependencies: readonly unknown[]): void;
  useRef<T>(value: T): { current: T };
  useState<T>(value: T): [T, (value: T) => void];
  useSyncExternalStore<T>(
    subscribe: (listener: () => void) => () => void,
    getSnapshot: () => T,
    getServerSnapshot?: () => T,
  ): T;
}

const STYLE_ID = '@dsh-office/hosted-office/client';
const OFFICE_CSS = `
.dsh-office-mark{box-sizing:border-box;display:inline-grid;place-items:center;flex:none;border-radius:6px;background:var(--office-accent,var(--dsw-alias-state-business-primary));color:var(--accent-label,#fff);font:700 9px/1 var(--dsh-font-family-text,system-ui);letter-spacing:-.04em}
.dsh-office-wordmark{color:var(--dsw-alias-label-primary);font:600 15px/20px var(--dsh-font-family-text,system-ui);letter-spacing:-.015em;white-space:nowrap}
span:has(>[data-slot="conversation.hero.brand.mark"]){width:auto!important;height:auto!important;color:var(--dsw-alias-label-primary)!important;pointer-events:none}
span:has(>[data-slot="conversation.hero.brand.mark"])+span{display:none!important}
.dsh-office-hero-brand{display:flex;align-items:center;gap:12px;white-space:nowrap}
.dsh-office-hero-title{font:600 clamp(22px,3vw,30px)/1.2 var(--dsh-font-family-text,system-ui);letter-spacing:-.025em}
[data-office-new-task]{font:500 14px/20px var(--dsh-font-family-text,system-ui)}
.dsh-office-starters{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin:4px auto 2px;max-width:720px}
.dsh-office-starter{appearance:none;border:.5px solid var(--dsw-alias-border-l3);border-radius:8px;background:var(--dsw-alias-button-elevated-fill);color:var(--dsw-alias-label-secondary);cursor:pointer;padding:7px 12px;font:500 12px/18px var(--dsh-font-family-text,system-ui)}
.dsh-office-starter:hover{border-color:var(--office-accent,var(--dsw-alias-state-business-primary));color:var(--office-accent,var(--dsw-alias-state-business-primary));background:var(--office-tint,var(--dsw-alias-interactive-bg-hover))}
.dsh-office-starter:focus-visible,.dsh-office-advanced summary:focus-visible{outline:2px solid var(--office-accent,var(--dsw-focus-ring-color));outline-offset:2px}
.dsh-office-advanced{position:relative;color:var(--dsw-alias-label-tertiary);font:11px/16px var(--dsh-font-family-text,system-ui)}
.dsh-office-advanced summary{cursor:pointer;list-style:none;user-select:none;padding:2px 4px}
.dsh-office-advanced summary::-webkit-details-marker{display:none}
.dsh-office-advanced[open] summary{color:var(--dsw-alias-label-secondary)}
.dsh-office-advanced-card{position:absolute;left:50%;bottom:24px;transform:translateX(-50%);z-index:20;box-sizing:border-box;width:min(300px,calc(100vw - 80px));padding:12px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-panel);color:var(--dsw-alias-label-secondary)}
.dsh-office-advanced-card strong{display:block;margin-bottom:4px;color:var(--dsw-alias-label-primary);font-size:12px}
.dsh-office-advanced-card p{margin:0}
[data-composer-dock] button[aria-label$="of context used" i],[data-composer-dock] button[aria-label^="Usage" i]{display:none!important}
/* Toolbar classes from the pinned Harness workspace browser. */
.bhn1Oq_sectionHeader,.bhn1Oq_rail > .bhn1Oq_search{display:none!important}
.dsh-office-panel-message{box-sizing:border-box;display:grid;place-items:center;width:100%;height:100%;padding:32px;color:var(--dsw-alias-label-secondary);font:14px/20px var(--dsh-font-family-text,system-ui)}
.dsh-office-account-panel{display:block;width:100%;height:100%;border:0}
.dsh-office-profile{
  box-sizing:border-box;display:flex;align-items:center;gap:10px;width:100%;min-width:0;min-height:44px;
  padding:6px 10px;border:0;border-radius:14px;background:transparent;color:var(--dsw-alias-label-primary);
  font:500 14px/20px var(--dsh-font-family-text,system-ui);text-align:start;cursor:pointer;
}
.dsh-office-profile-compact{justify-content:center;padding-inline:0}
.dsh-office-profile-avatar{
  flex:none;display:grid;place-items:center;width:30px;height:30px;border-radius:50%;corner-shape:round;
  background:var(--office-accent,#224d42);color:#fff;font-weight:600;
}
.dsh-office-profile-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-office-profile-more,.dsh-office-account-chevron{flex:none;color:var(--dsw-alias-label-secondary)}
.dsh-office-profile-more svg{stroke-width:3}
.dsh-office-profile:hover,.dsh-office-account-action:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-office-profile:focus-visible,.dsh-office-account-action:focus-visible{
  outline:2px solid var(--dsw-focus-ring-color);outline-offset:-2px;
}
.dsh-office-account-sheet[role="dialog"]{
  box-sizing:border-box;width:min(420px,100%);max-height:100%;padding:0;overflow:auto;border-radius:28px;
  background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);
}
.dsh-office-account-sheet-content > div:has(> h2){
  display:grid;grid-template-columns:44px minmax(0,1fr) 44px;align-items:center;gap:8px;padding:12px 16px;
}
.dsh-office-account-sheet-content h2{grid-column:2;text-align:center;font-size:17px;font-weight:600}
.dsh-office-account-sheet-content > div > button{
  width:44px;height:44px;border:1px solid var(--dsw-alias-border-l1);border-radius:50%;corner-shape:round;
  color:var(--dsw-alias-label-primary);
}
.dsh-office-account-sheet-content > div:has(> .dsh-office-account-group){margin:0;padding:4px 16px 20px}
.dsh-office-account-group{
  margin:0 0 8px;padding-inline:12px;color:var(--dsw-alias-label-secondary);
  font:400 13px/18px var(--dsh-font-family-text,system-ui);
}
.dsh-office-account-actions{overflow:hidden;border-radius:20px;background:var(--dsw-alias-bg-layer-1)}
.dsh-office-account-action{
  box-sizing:border-box;display:flex;align-items:center;gap:12px;position:relative;width:100%;min-height:52px;
  padding:10px 14px;border:0;background:transparent;color:inherit;text-align:start;text-decoration:none;
  font:500 16px/22px var(--dsh-font-family-text,system-ui);cursor:pointer;
}
.dsh-office-account-action + .dsh-office-account-action::before{
  position:absolute;inset:0 14px auto 46px;border-top:1px solid var(--dsw-alias-border-l1);content:"";
}
.dsh-office-account-chevron{margin-inline-start:auto}
@media (max-width:767px){
  [role="presentation"]:has(> .dsh-office-account-sheet){padding:12px 0 0}
  .dsh-office-account-sheet[role="dialog"]{align-self:end;width:100%;border-radius:28px 28px 0 0}
  .dsh-office-account-sheet-content > div:has(> .dsh-office-account-group){padding-bottom:calc(20px + env(safe-area-inset-bottom))}
}
@media (max-width:620px){.dsh-office-hero-brand{white-space:normal;max-width:calc(100vw - 32px)}.dsh-office-hero-title{font-size:21px;min-width:0}.dsh-office-starters{display:grid;grid-template-columns:1fr 1fr;width:100%;max-width:100%;overflow:visible;padding:0;gap:8px}.dsh-office-starter{min-width:0;white-space:normal}}
`;

const STARTERS = [
  {
    label: 'Draft a document',
    prompt: 'Help me draft a professional document. Ask me for the purpose, audience and key points before you begin.',
  },
  {
    label: 'Create a brochure',
    destination: 'estate-properties',
  },
  {
    label: 'Analyse a spreadsheet',
    prompt: 'Help me analyse a spreadsheet in my workspace. Ask which file to use and what decision or question I need to answer.',
  },
  {
    label: 'Create a presentation',
    prompt: 'Help me create a presentation. Ask me for the audience, objective and source material before you begin.',
  },
  {
    label: 'Summarise my files',
    prompt: 'Help me summarise files in my workspace. Ask which files or folder to use and what I need from the summary.',
  },
] as const;

const ACCOUNT_PANELS = [
  { id: 'office-today', section: 'today', label: 'Today' },
  { id: 'office-chats', section: 'chats', label: 'Chats' },
  { id: 'office-files', section: 'files', label: 'Files' },
  { id: 'estate-properties', section: 'properties', label: 'Properties' },
  { id: 'estate-catalogue', section: 'catalogue', label: 'Catalogue' },
  { id: 'estate-people', section: 'people', label: 'People' },
  { id: 'office-connections', section: 'connections', label: 'Connections' },
  { id: 'office-settings', section: 'settings', label: 'Settings' },
] as const;

function canAccessPeople(context: OfficeContext | null): boolean {
  return context?.crmPeopleEnabled === true || context?.crmScope === 'full';
}

function canAccessCatalogue(context: OfficeContext | null): boolean {
  return context?.agencyExperience === true && context.crmScope != null;
}

function isOfficeTheme(value: unknown): value is OfficeContext['theme']['effective'] {
  return value === 'google' || value === 'microsoft' || value === 'dsh';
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
    };
    const nativeDeliverables = require('@deepseek-ai/dsh-client-ui-deliverables') as unknown as {
      apply(context: unknown): void;
      inject?: readonly string[];
    };
    const h = React.createElement;
    let officeContext: OfficeContext | null = null;
    const panelDestinations = new Map<string, string>();
    const contextListeners = new Set<() => void>();

    const contextStore: SnapshotStore<OfficeContext | null> = {
      getSnapshot: () => officeContext,
      subscribe(listener) {
        contextListeners.add(listener);
        return () => contextListeners.delete(listener);
      },
    };

    function publishContext(next: OfficeContext): void {
      officeContext = next;
      document.documentElement.dataset.officeTheme = next.theme.effective;
      if (moduleWindow.officeAppearance) moduleWindow.officeAppearance.setPreference(next.theme.appearance);
      else document.documentElement.dataset.appearancePreference = next.theme.appearance;
      for (const listener of contextListeners) listener();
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
      return function OfficeNavigationIcon({ size = 18 }: Record<string, unknown>): unknown {
        return h('svg', {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        }, h('path', { d: path }));
      };
    }

    const ScheduleIcon = createIcon('M5 4.5h14a1 1 0 0 1 1 1v14H4v-14a1 1 0 0 1 1-1z M8 2.5v4 M16 2.5v4 M4 9h16 M8 13h3 M8 16.5h7');
    const SettingsIcon = createIcon('M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z M19 13.8l1.5 1.2-2 3.5-1.9-.7a8 8 0 0 1-2.1 1.2l-.3 2h-4l-.3-2a8 8 0 0 1-2.1-1.2l-1.9.7-2-3.5 1.5-1.2a8 8 0 0 1 0-2.5L4 10.1l2-3.5 1.9.7A8 8 0 0 1 10 6.1l.3-2h4l.3 2a8 8 0 0 1 2.1 1.2l1.9-.7 2 3.5-1.5 1.2a8 8 0 0 1 0 2.5z');
    const ProfileIcon = createIcon('M15.5 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0z M4.5 20a7.5 7.5 0 0 1 15 0');
    const DownloadIcon = createIcon('M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4');
    const TodayIcon = createIcon('M4 4h16v16H4z M8 8h8M8 12h8M8 16h4');
    const ChatsIcon = createIcon('M3 4h18v13H9l-5 4v-4H3z M7 9h10M7 13h7');
    const FilesIcon = createIcon('M4 3h10l5 5v13H4z M14 3v5h5M8 12h7M8 16h7');
    const ConnectionsIcon = createIcon('M10 8l2-2a4 4 0 0 1 6 6l-2 2M14 16l-2 2a4 4 0 0 1-6-6l2-2M9 15l6-6');
    const CatalogueIcon = createIcon('M4 4h6a3 3 0 0 1 3 3v13a3 3 0 0 0-3-3H4z M20 4h-6a3 3 0 0 0-3 3v13a3 3 0 0 1 3-3h6z');
    const ChevronIcon = createIcon('m9 6 6 6-6 6');
    const MoreIcon = createIcon('M5 12h.5m6.25 0h.5m6.25 0h.5');

    function AccountFooter(ctx: ClientContext): (props: Record<string, unknown>) => unknown {
      return function OfficeAccountFooter({ wide }: Record<string, unknown>): unknown {
        const context = React.useSyncExternalStore(contextStore.subscribe, contextStore.getSnapshot, contextStore.getSnapshot);
        const [open, setOpen] = React.useState(false);
        const name = typeof context?.accountName === 'string' ? context.accountName.trim() : '';
        const initial = Array.from(name)[0]?.toLocaleUpperCase();
        const actions = [
          { section: 'settings', panel: 'office-settings', label: 'Account settings', icon: ProfileIcon },
          { section: 'files', panel: 'office-files', label: 'Downloads', icon: DownloadIcon },
        ];
        const actionRows = actions.map(({ section, panel, label, icon }) => h(context ? 'a' : 'button', {
          key: section,
          ...(context ? { href: new URL(`#${section}`, context.accountURL).href } : { type: 'button' }),
          className: 'dsh-office-account-action',
          onClick: (event: MouseEvent) => {
            if (context && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
            event.preventDefault();
            setOpen(false);
            ctx.layout.selectPanel(panel);
          },
        },
          h(icon, { size: 20 }),
          label,
          h('span', { className: 'dsh-office-account-chevron' }, h(ChevronIcon, { size: 16 })),
        ));

        return h(React.Fragment, null,
          h('button', {
            type: 'button',
            className: wide ? 'dsh-office-profile' : 'dsh-office-profile dsh-office-profile-compact',
            'aria-haspopup': 'dialog',
            'aria-label': name ? `${name}, Account & downloads` : 'Account & downloads',
            title: wide ? name || undefined : 'Account & downloads',
            onClick: () => setOpen(true),
          },
            h('span', { className: 'dsh-office-profile-avatar', 'aria-hidden': 'true' }, initial ?? h(ProfileIcon, { size: 18 })),
            wide && h('span', { className: 'dsh-office-profile-name' }, name || 'Account & downloads'),
            wide && h('span', { className: 'dsh-office-profile-more' }, h(MoreIcon, { size: 20 })),
          ),
          h(Modal, {
            open,
            title: 'Account',
            closeLabel: 'Close account',
            className: 'dsh-office-account-sheet',
            contentClassName: 'dsh-office-account-sheet-content',
            onClose: () => setOpen(false),
          },
            h('p', { className: 'dsh-office-account-group' }, 'Workspace'),
            h('div', { className: 'dsh-office-account-actions' }, ...actionRows),
          ),
        );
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

    function Advanced(): unknown {
      const context = React.useSyncExternalStore(contextStore.subscribe, contextStore.getSnapshot, contextStore.getSnapshot);
      return h('details', { className: 'dsh-office-advanced' },
        h('summary', null, 'Advanced'),
        h('div', { className: 'dsh-office-advanced-card' },
          h('strong', null, 'Workspace controls'),
          h('p', null, 'Model selection, workspace access, token usage and caching are managed automatically by DSH Office.'),
          h('p', null, context?.capabilities
            ? `Web search: ${context.capabilities.webSearch ? 'enabled' : 'not enabled'}. Web fetching: ${context.capabilities.webFetch ? 'enabled' : 'not enabled'}.`
            : 'Checking available capabilities…'),
        ),
      );
    }

    const PeopleIcon = createIcon('M15.5 10a3.5 3.5 0 1 0-7 0 3.5 3.5 0 0 0 7 0z M4.5 21a7.5 7.5 0 0 1 15 0 M17.5 5.5a2.5 2.5 0 0 1 0 5 M19 14.5a5 5 0 0 1 3 4.5');

    function AccountPanel(ctx: ClientContext, section: string, label: string): () => unknown {
      return function OfficeAccountPanel(): unknown {
        const context = React.useSyncExternalStore(contextStore.subscribe, contextStore.getSnapshot, contextStore.getSnapshot);
        const frame = React.useRef<HTMLIFrameElement | null>(null);
        const initialDestination = React.useRef<string | null>(null);
        const accountOrigin = context?.accountURL;
        React.useEffect(() => {
          if (accountOrigin === undefined) return;
          const origin = new URL(accountOrigin).origin;
          const receive = (event: MessageEvent<unknown>) => {
            const panelWindow = frame.current?.contentWindow;
            if (event.origin !== origin || !panelWindow || event.source !== panelWindow) return;
            const data = event.data as { type?: unknown; value?: unknown; destination?: unknown } | null;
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
              if (data.value === 'scheduled') {
                if (data.type === 'dsh-office:section') ctx.layout.selectPanel('schedules');
                return;
              }
              const current = contextStore.getSnapshot();
              const requestedSection = data.value;
              const mappedSection = requestedSection === 'catalogue' && !current?.agencyExperience ? 'properties' : requestedSection;
              const panel = ACCOUNT_PANELS.find(panel => panel.section === mappedSection);
              const permitted = requestedSection !== 'catalogue' || current?.crmScope != null;
              if (panel && permitted && (panel.section !== 'people' || canAccessPeople(current))) {
                const linkedDestination = typeof data.destination === 'string'
                  && /^#(?:properties|catalogue|people)\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(data.destination);
                const legacyCatalogueDestination = requestedSection === 'catalogue' && linkedDestination
                  && typeof data.destination === 'string' && data.destination.startsWith('#properties/');
                const destination = typeof data.destination === 'string' && data.destination.length <= 300
                  && (data.destination === `#${requestedSection}`
                    || linkedDestination && data.destination.startsWith(`#${requestedSection}/`)
                    || legacyCatalogueDestination)
                  ? data.destination : `#${requestedSection}`;
                panelDestinations.set(panel.section, destination);
                if (data.type === 'dsh-office:section') ctx.layout.selectPanel(panel.id);
              }
            }
            if (data?.type === 'dsh-office:new-task' && typeof data.value === 'string' && data.value.length <= 4000) {
              ctx.uiWorkspace.startSession(undefined, { prompt: data.value, whenDraftExists: 'replace' });
            }
          };
          window.addEventListener('message', receive);
          return () => window.removeEventListener('message', receive);
        }, [accountOrigin, context?.userId]);
        if (context === null) return h('div', { className: 'dsh-office-panel-message', role: 'status' }, `Loading ${label.toLowerCase()}…`);
        const url = new URL('/office-panel', context.accountURL);
        url.searchParams.set('workspace', context.workspaceId);
        if (context.agencyExperience && context.organisationId) url.searchParams.set('organisation', context.organisationId);
        initialDestination.current ??= panelDestinations.get(section) ?? section;
        url.hash = initialDestination.current;
        return h('iframe', {
          ref: frame, className: 'dsh-office-account-panel', title: label, src: url.href,
          ...(section === 'properties' && context.estateAgents?.voiceEnabled ? { allow: 'microphone' } : {}),
        });
      };
    }

    function installStyles(): () => void {
      const previous = document.getElementById(STYLE_ID);
      if (previous !== null) return () => undefined;
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.dataset.plugin = '@dsh-office/hosted-office';
      style.textContent = OFFICE_CSS;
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
      const observer = new MutationObserver(update);
      observer.observe(document.body, { childList: true, subtree: true });
      const unsubscribe = contextStore.subscribe(update);
      return () => { observer.disconnect(); unsubscribe(); };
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
        'slots', 'layout', 'sessions', 'theme', 'uiWorkspace', 'workspaces',
      ])),
      apply(ctx: ClientContext) {
        try {
        applyScheduleUx(ctx, React, nativeSchedule, {
          hostedWorkspaceRoot: '/workspace',
          useDraftIdentity: () => draftIdentity(React.useSyncExternalStore(contextStore.subscribe, contextStore.getSnapshot, contextStore.getSnapshot)),
        });
        applyDeliverableUx(ctx, nativeDeliverables);
        ctx.effect(installStyles, 'hosted-office: client styles');
        ctx.effect(installAccessibleOfficeCopy, 'hosted-office: accessible office copy');
        ctx.effect(installOfficeTitle, 'hosted-office: document title');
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
          let removeCatalogueNavigation: (() => void) | undefined;
          const syncCatalogueNavigation = () => {
            const enabled = canAccessCatalogue(contextStore.getSnapshot());
            if (enabled && removeCatalogueNavigation === undefined) {
              removeCatalogueNavigation = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
                name: 'sidebar.panellist', id: 'estate-catalogue', order: -84.5, priority: -100, label: () => 'Catalogue',
              }, CatalogueIcon));
            } else if (!enabled && removeCatalogueNavigation !== undefined) {
              removeCatalogueNavigation();
              removeCatalogueNavigation = undefined;
            }
          };
          const unsubscribe = contextStore.subscribe(syncCatalogueNavigation);
          syncCatalogueNavigation();
          return () => { unsubscribe(); removeCatalogueNavigation?.(); };
        }, 'hosted-office: CRM catalogue navigation');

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
              if (!response.ok) return;
              const value = await response.json() as Partial<OfficeContext>;
              if (typeof value.accountURL !== 'string' || typeof value.workspaceId !== 'string' || !isOfficeTheme(value.theme?.effective)
                || value.theme.appearance !== undefined && !isAppearance(value.theme.appearance)) return;
              if (officeContext && officeContext.workspaceId !== value.workspaceId) {
                location.reload();
                return;
              }
              value.theme.appearance ??= 'system';
              publishContext(value as OfficeContext);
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
          const restore = beginLaunchIntentRestore(ctx);
          void restore.completion.catch(() => {
            if (!restore.signal.aborted) console.warn('[hosted-office] Could not restore the workspace launch. Reload to retry.');
          });
          return () => restore.dispose();
        }, 'hosted-office: launch intent');

        ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({ name: 'sidebar.brand.mark', priority: -100 }, OfficeMark as (props: Record<string, unknown>) => unknown));
        ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({ name: 'sidebar.brand.name', priority: -100 }, OfficeName));
        ctx.slots.inject('sidebar.settings', () => ctx.slots.register({ name: 'sidebar.settings', priority: -100 }, AccountFooter(ctx)));
        ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({ name: 'conversation.hero.brand.mark', priority: -100 }, HeroBrand));

        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'office-starters',
          order: -100,
        }, StarterActions(ctx)));

        ctx.slots.inject('conversation.input.permission', () => ctx.slots.register({ name: 'conversation.input.permission', priority: -100 }, Empty));
        ctx.slots.inject('conversation.input.model', () => ctx.slots.register({ name: 'conversation.input.model', priority: -100 }, Empty));
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'activity', order: 0, priority: -100,
        }, Empty));
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'usage', order: 1, priority: -100,
        }, Empty));
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'office-advanced', order: 100,
        }, Advanced));

        const navigation = [
          { id: 'schedules', order: -80, label: 'Scheduled tasks', component: ScheduleIcon },
          { id: 'office-settings', order: -60, label: 'Settings', component: SettingsIcon },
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

        for (const item of navigation) {
          ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist', id: item.id, order: item.order, priority: -100, label: () => item.label,
          }, item.component));
        }
        const agencyNavigation = [
          { id: 'office-today', order: -100, label: 'Today', component: TodayIcon },
          { id: 'office-chats', order: -84, label: 'Chats', component: ChatsIcon },
          { id: 'office-files', order: -82, label: 'Files', component: FilesIcon },
          { id: 'office-connections', order: -70, label: 'Connections', component: ConnectionsIcon },
        ];
        ctx.slots.inject('sidebar.panellist', () => {
          let registered = false;
          let remove: (() => void)[] = [];
          const sync = () => {
            const enabled = officeContext?.agencyExperience === true;
            if (enabled === registered) return;
            registered = enabled;
            for (const cleanup of remove) cleanup();
            remove = enabled ? agencyNavigation.map(item => ctx.slots.register({
              name: 'sidebar.panellist', id: item.id, order: item.order, priority: -100, label: () => item.label,
            }, item.component)) : [];
          };
          sync();
          const unsubscribe = contextStore.subscribe(sync);
          return () => { unsubscribe(); for (const cleanup of remove) cleanup(); };
        });

        for (const panel of ACCOUNT_PANELS) {
          ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: panel.id }, AccountPanel(ctx, panel.section, panel.label)));
        }
        } catch (error) {
          console.error('[hosted-office] Client activation failed:', error);
          throw error;
        }
      },
    };
  },
});
