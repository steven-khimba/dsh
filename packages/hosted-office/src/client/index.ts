// Navigation glyphs adapted from Lucide (ISC): /office-assets/lucide-license.txt
import { applyNativeScheduleBridge } from './schedule-ux-bridge.js';
import { createOfficeSchedulePage } from './schedule-page.js';
import type { OfficeWorkspaceContext, WorkspaceProfileSource } from '../../../../apps/frontend/src/contracts/workspace-host.js';
import { createTodoCreateRecovery, type TodoCreateReceipt } from '../../../../apps/frontend/src/adapters/todo-create-recovery.js';
import type { TodoSource } from '../../../../apps/frontend/src/adapters/todo-client.js';
import { applyDeliverableUx } from './deliverable-ux.js';
import {
  LEGACY_ACCOUNT_PANELS,
  parsePropertyBridgeRequest,
  propertyAccountDestination,
  resolveExactAccountNavigation,
  type PropertyBridgeRequest,
} from './account-navigation.js';
import {
  beginLaunchIntentRestore,
  freshPropertySessionRequest,
  hasNativePropertyBootstrapBoundary,
  resolvePrivateWorkspace,
  type LaunchContext,
  type SnapshotStore,
} from './launch-intent.js';
import { installNativeAppearanceBridge, type NativeThemeRuntime } from './native-appearance.js';
import { clearLocalDrafts, clearNativeComposerDrafts, installNativeDraftRecovery } from './native-drafts.js';
import {
  privatePropertyFilePreviewPath,
  privatePropertyFiles,
  propertyResultReferences,
  propertyResultShareRequest,
  propertyResultPreviewPath,
  type PrivatePropertyFile,
  type PropertyResultReference,
} from './property-file-review.js';
import { observePresentedResults, resultsAfterPresentation } from './property-result-refresh.js';
import { observeRunningToolResults } from './todo-agent-refresh.js';
import { acquireReservedTodoSession, openReservedTodoSession, todoDraftAccepted, todoReservationLease } from './todo-draft.js';
import { todoMessageExcerpt, todoMessagePage, type TodoMessageChoice } from './todo-message-capture.js';
import { createTodoMessageNavigationGuard, observeTodoMessageNavigation, todoMessageNavigationOutcome } from './todo-message-navigation.js';
import { latestTodoPrepareAction } from './todo-prepare-action.js';
import {
  propertyWorkBinding,
  removeUnsupportedPropertyWork,
  type PropertyWorkBinding,
  type PropertyWorkSidebarController,
} from './property-work-sidebar.js';
import { parseWorkspaceScreen, workspacePanelDestination, workspaceScreenHref } from './workspace-route.js';
import { frameCoalescer } from './frame-coalescer.js';
import { mobileShellModel } from './mobile-shell.js';
import { createMobileBackStore } from './mobile-back.js';
import { collapseMobileGuide } from './mobile-guide.js';
import { createComposerVoiceAction, VOICE_COMPOSER_CSS } from './composer-voice.js';
import type { TurnTailOwnerProps } from '@deepseek-ai/dsh-client-ui-chat/client';
import type { UiConversation } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { InputTriggerServiceContract } from '@deepseek-ai/dsh-client-ui-input-trigger/client';
import { getHelpGuide, type HelpResult } from '../help-catalogue.js';
import { createOfficeHelp, OFFICE_HELP_CSS } from './help.js';
import { HELP_TURN_KEY, helpTurnDefinition } from './help-turn.js';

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
  accountEmail?: string;
  workspaceId: string;
  userId?: string;
  organisationId?: string;
  agencyExperience?: boolean;
  estateAgents?: { enabled: boolean; voiceEnabled?: boolean };
  crmScope?: 'full' | 'catalogue_demo' | null;
  crmPeopleEnabled?: boolean;
  websiteEnabled?: boolean;
  capabilities?: { webSearch: boolean; webFetch: boolean };
  theme: {
    appearance: 'system' | 'light' | 'dark';
  };
}

interface ClientContext extends LaunchContext {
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

export interface ReactModule {
  Fragment: unknown;
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown;
  useEffect(effect: () => void | (() => void), dependencies: readonly unknown[]): void;
  useLayoutEffect(effect: () => void | (() => void), dependencies: readonly unknown[]): void;
  useRef<T>(value: T): { current: T };
  useMemo<T>(factory: () => T, dependencies: readonly unknown[]): T;
  useId(): string;
  useState<T>(value: T | (() => T)): [T, (value: T | ((current: T) => T)) => void];
  useSyncExternalStore<T>(
    subscribe: (listener: () => void) => () => void,
    getSnapshot: () => T,
    getServerSnapshot?: () => T,
  ): T;
}

const STYLE_ID = '@dsh-office/hosted-office/client';
const OFFICE_CSS = `
${VOICE_COMPOSER_CSS}
.dsh-todo-global{border:1px solid var(--dsw-alias-border-l3);border-radius:12px;padding:24px;width:min(430px,calc(100vw - 32px));box-sizing:border-box;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:14px/1.5 var(--dsh-font-family-text,system-ui)}
.dsh-todo-global::backdrop{background:rgb(0 0 0 / .48)}.dsh-todo-global h2{margin:0 0 16px;font-size:20px}.dsh-todo-global label{display:grid;gap:6px}.dsh-todo-global input{box-sizing:border-box;width:100%;min-height:44px;padding:8px;border:1px solid var(--dsw-alias-border-l3);border-radius:8px;background:transparent;color:inherit;font:inherit}.dsh-todo-global__actions{display:flex;justify-content:flex-end;gap:8px;margin-top:20px}.dsh-todo-global button,.dsh-todo-global-trigger{min-height:44px;padding:0 14px;border:1px solid var(--dsw-alias-border-l3);border-radius:8px;background:var(--dsw-alias-button-elevated-fill);color:inherit;font:inherit;cursor:pointer}.dsh-todo-global__actions button:first-child{border-color:transparent;background:transparent}.dsh-todo-global__actions button:last-child{border-color:transparent;background:var(--office-accent,var(--dsw-alias-state-business-primary));color:var(--accent-label,#fff);font-weight:650}.dsh-todo-global button:disabled{cursor:default;opacity:.55}
.dsh-todo-message-trigger{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:44px}.dsh-todo-message-trigger svg{display:none}
.dsh-todo-message-picker{box-sizing:border-box;grid-template-rows:auto minmax(0,1fr) auto;max-width:calc(100vw - 32px);width:500px;max-height:min(680px,calc(100dvh - 32px));padding:0;overflow:hidden;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l3);border-radius:14px;box-shadow:0 16px 48px #0005}.dsh-todo-message-picker[open]{display:grid}.dsh-todo-message-picker::backdrop{background:rgb(0 0 0 / .48)}
.dsh-todo-message-picker__header{padding:20px 20px 14px;border-bottom:1px solid var(--dsw-alias-border-l3)}.dsh-todo-message-picker__header h2{margin:0;font-size:18px;line-height:24px}.dsh-todo-message-picker__header p{margin:4px 0 0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:19px}
.dsh-todo-message-picker__body{min-height:120px;padding:10px;overflow:auto}.dsh-todo-message-picker__state{display:grid;place-items:center;min-height:120px;margin:0;padding:20px;color:var(--dsw-alias-label-secondary);text-align:center}.dsh-todo-message-picker__state[role="alert"]{color:var(--dsw-alias-state-error-primary,var(--dsw-alias-state-error))}
.dsh-todo-message-picker__list{display:grid;gap:4px;margin:0;padding:0;list-style:none}.dsh-todo-message-picker__choice{display:grid;width:100%;min-height:64px;padding:10px 12px;border:0;border-radius:9px;background:transparent;color:inherit;text-align:left;cursor:pointer}.dsh-todo-message-picker__choice:hover{background:var(--dsw-alias-interactive-bg-hover)}.dsh-todo-message-picker__speaker{color:var(--office-accent,var(--dsw-alias-state-business-primary));font-size:11px;font-weight:700;line-height:16px}.dsh-todo-message-picker__excerpt{display:-webkit-box;overflow:hidden;margin-top:2px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:19px;-webkit-box-orient:vertical;-webkit-line-clamp:3}
.dsh-todo-message-picker__footer{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 16px;border-top:1px solid var(--dsw-alias-border-l3)}.dsh-todo-message-picker__paging{display:flex;gap:4px}.dsh-todo-message-picker__footer button{min-height:44px;padding:0 12px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:600 13px/18px var(--dsh-font-family-text,system-ui);cursor:pointer}.dsh-todo-message-picker__footer button:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}.dsh-todo-message-picker button:disabled{cursor:default;opacity:.55}
.dsh-todo-prepare-card{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px;border:1px solid var(--dsw-alias-border-l3);border-radius:8px}.dsh-todo-prepare-card button{min-height:44px;padding:0 12px}
[data-chat-node-key][data-dsh-office-message-target]{outline:2px solid var(--office-accent,var(--dsw-focus-ring-color));outline-offset:4px;border-radius:6px}
.dsh-office-mark{box-sizing:border-box;display:inline-grid;place-items:center;flex:none;border-radius:6px;background:var(--office-accent,var(--dsw-alias-state-business-primary));color:var(--accent-label,#fff);font:700 9px/1 var(--dsh-font-family-text,system-ui);letter-spacing:-.04em}
.dsh-office-wordmark{color:var(--dsw-alias-label-primary);font:600 15px/20px var(--dsh-font-family-text,system-ui);letter-spacing:-.015em;white-space:nowrap}
span:has(>[data-slot="conversation.hero.brand.mark"]){width:auto!important;height:auto!important;color:var(--dsw-alias-label-primary)!important;pointer-events:none}
span:has(>[data-slot="conversation.hero.brand.mark"])+span{display:none!important}
.dsh-office-hero-brand{display:flex;align-items:center;gap:12px;white-space:nowrap}
.dsh-office-hero-title{font:600 clamp(22px,3vw,30px)/1.2 var(--dsh-font-family-text,system-ui);letter-spacing:-.025em}
[data-office-new-task]{font:500 14px/20px var(--dsh-font-family-text,system-ui)}
.dsh-office-starters{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin:4px auto 2px;max-width:720px}
.dsh-office-starter{appearance:none;min-height:44px;border:.5px solid var(--dsw-alias-border-l3);border-radius:8px;background:var(--dsw-alias-button-elevated-fill);color:var(--dsw-alias-label-secondary);cursor:pointer;padding:7px 12px;font:500 12px/18px var(--dsh-font-family-text,system-ui)}
.dsh-office-starter:hover{border-color:var(--office-accent,var(--dsw-alias-state-business-primary));color:var(--office-accent,var(--dsw-alias-state-business-primary));background:var(--office-tint,var(--dsw-alias-interactive-bg-hover))}
.dsh-office-starter:focus-visible{outline:2px solid var(--office-accent,var(--dsw-focus-ring-color));outline-offset:2px}
[data-composer-dock] button[aria-label$="of context used" i],[data-composer-dock] button[aria-label^="Usage" i]{display:none!important}
[data-office-draft-status]{box-sizing:border-box;display:block;width:100%;padding:4px 15px 0;color:var(--dsw-alias-label-secondary);font:12px/17px var(--dsh-font-family-text,system-ui)}
/* Keep the blank mobile chat within reach. Auto margin uses spare space but
   yields when the keyboard or a long draft makes the scrollport shorter. */
@media(max-width:767px){[data-conversation-content][data-content-phase="hero"] [data-conversation-scroll]{justify-content:flex-start}[data-conversation-content][data-content-phase="hero"] [data-conversation-scroll]>[data-composer-seat]{margin-top:auto;padding-bottom:max(16px,env(safe-area-inset-bottom,0px))}}
.dsh-office-startup-status{box-sizing:border-box;display:flex;align-items:center;justify-content:center;gap:8px;min-height:32px;padding:6px 12px;border-top:.5px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-secondary);font:12px/18px var(--dsh-font-family-text,system-ui)}
.dsh-office-startup-status::before{content:"";box-sizing:border-box;width:10px;height:10px;border:1.5px solid currentColor;border-right-color:transparent;border-radius:50%;animation:dsh-office-startup-spin .8s linear infinite}
@keyframes dsh-office-startup-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.dsh-office-startup-status::before{animation:none;border-right-color:currentColor;opacity:.65}}
.dsh-mobile-shell{display:none}
.dsh-mobile-topbar,.dsh-mobile-nav,.dsh-mobile-more{box-sizing:border-box;font-family:var(--dsh-font-family-text,system-ui)}
@media(max-width:767px){
  :root{
    --dsh-mobile-safe-top:env(safe-area-inset-top,0px);
    --dsh-mobile-safe-bottom:env(safe-area-inset-bottom,0px);
    --dsh-mobile-safe-left:env(safe-area-inset-left,0px);
    --dsh-mobile-safe-right:env(safe-area-inset-right,0px);
    --dsh-frame-header-inset:calc(54px + var(--dsh-mobile-safe-top));
    --dsh-frame-footer-inset:calc(58px + var(--dsh-mobile-safe-bottom));
    --dsh-frame-leading-clearance:0px;
  }
  html:has(.dsh-mobile-shell) [data-shell-leading]{display:none!important}
  html:has(.dsh-mobile-shell) [data-sidebar-mask],
  html:has(.dsh-mobile-shell) [data-sidebar-mask]+div{display:none!important}
  /* Harness renders this slot in an overflow:auto grid row. Anchor the mobile
     chrome to that row and let it paint across the frame; fixed descendants of
     the scrolling row are clipped or offset by iOS Safari. */
  html:has(.dsh-mobile-shell) [data-shell-bottom]{overflow:visible!important}
  html:has(.dsh-mobile-shell) :is([data-center-col],[data-rightbar-col]){
    min-height:0;
    padding:var(--dsh-frame-header-inset) var(--dsh-mobile-safe-right) 0 var(--dsh-mobile-safe-left);
  }
  .dsh-mobile-shell{display:block;position:relative;z-index:40;min-height:var(--dsh-frame-footer-inset);background:var(--dsw-alias-bg-layer-1)}
  .dsh-mobile-topbar{
    position:absolute;z-index:42;right:0;left:0;
    bottom:calc(100vh - var(--dsh-frame-header-inset));
    bottom:calc(100dvh - var(--dsh-frame-header-inset));
    display:flex;align-items:center;justify-content:space-between;gap:8px;
    height:var(--dsh-frame-header-inset);
    padding:var(--dsh-mobile-safe-top) calc(18px + var(--dsh-mobile-safe-right)) 0 calc(18px + var(--dsh-mobile-safe-left));
    border-bottom:.5px solid var(--dsw-alias-border-l1);
    background:var(--dsw-alias-bg-layer-1);
  }
  .dsh-mobile-topbar__leading{display:flex;align-items:center;min-width:0;flex:1}
  .dsh-mobile-topbar h1{min-width:0;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);font-size:20px;line-height:26px;font-weight:700;letter-spacing:-.025em}
  .dsh-mobile-topbar button{
    display:inline-flex;align-items:center;justify-content:center;gap:6px;flex:none;
    min-width:44px;min-height:44px;padding:0 12px;border:0;border-radius:22px;
    background:var(--dsw-alias-bg-layer-2);color:var(--office-accent,var(--dsw-alias-state-business-primary));
    font:650 13px/18px var(--dsh-font-family-text,system-ui);white-space:nowrap;cursor:pointer;
  }
  .dsh-mobile-topbar .dsh-mobile-topbar__back{width:44px;margin-left:-10px;padding:0;background:transparent}
  @media(hover:hover){.dsh-mobile-topbar button:hover{background:var(--dsw-alias-interactive-bg-hover)}}
  .dsh-mobile-topbar button:active{background:var(--dsw-alias-interactive-bg-hover)}
  .dsh-mobile-nav{
    position:absolute;z-index:42;inset:auto 0 0;
    display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:4px;
    min-height:var(--dsh-frame-footer-inset);
    padding:4px calc(10px + var(--dsh-mobile-safe-right)) calc(5px + var(--dsh-mobile-safe-bottom)) calc(10px + var(--dsh-mobile-safe-left));
    border-top:.5px solid var(--dsw-alias-border-l1);
    background:var(--dsw-alias-bg-layer-1);
  }
  .dsh-mobile-nav .dsh-mobile-nav__item{
    display:grid;place-items:center;align-content:center;justify-self:center;gap:2px;
    width:min(100%,88px);min-width:0;min-height:48px;padding:2px;
    border:0;border-radius:18px;background:transparent;color:var(--dsw-alias-label-secondary);
    font:600 11px/14px var(--dsh-font-family-text,system-ui);cursor:pointer;
  }
  .dsh-mobile-nav__item svg{width:22px;height:22px}
  .dsh-mobile-nav .dsh-mobile-nav__item:active{background:var(--dsw-alias-interactive-bg-hover)}
  .dsh-mobile-nav .dsh-mobile-nav__item:is([aria-current="page"],[aria-expanded="true"]){color:var(--office-accent,var(--dsw-alias-state-business-primary));background:var(--office-tint,var(--dsw-alias-interactive-bg-active))}
  .dsh-mobile-nav__item:focus-visible,.dsh-mobile-topbar button:focus-visible,.dsh-mobile-more button:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:-2px}
  .dsh-mobile-more{position:absolute;z-index:43;right:calc(10px + var(--dsh-mobile-safe-right));bottom:calc(var(--dsh-frame-footer-inset) + 8px);left:calc(10px + var(--dsh-mobile-safe-left));max-height:calc(100vh - var(--dsh-frame-header-inset) - var(--dsh-frame-footer-inset) - 16px);max-height:calc(100dvh - var(--dsh-frame-header-inset) - var(--dsh-frame-footer-inset) - 16px);padding:8px;overflow:auto;border:1px solid var(--dsw-alias-border-l3);border-radius:16px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 16px 48px rgb(0 0 0/.28)}
  .dsh-mobile-more__section{padding:5px}.dsh-mobile-more__section+.dsh-mobile-more__section{border-top:1px solid var(--dsw-alias-border-l3)}
  .dsh-mobile-more__label{display:block;padding:6px 8px;color:var(--dsw-alias-label-tertiary);font-size:11px;font-weight:650;letter-spacing:.04em;text-transform:uppercase}
  .dsh-mobile-more button{display:flex;align-items:center;gap:12px;width:100%;min-height:46px;padding:9px 10px;border:0;border-radius:9px;background:transparent;color:var(--dsw-alias-label-primary);font:500 14px/20px inherit;text-align:left;cursor:pointer}
  .dsh-mobile-more button:hover{background:var(--dsw-alias-interactive-bg-hover)}.dsh-mobile-more button svg{flex:none}.dsh-mobile-more button span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .dsh-todo-message-trigger{width:44px;min-width:44px;height:44px;padding:0;border:0;border-radius:9px;background:transparent}.dsh-todo-message-trigger svg{display:block;width:20px;height:20px}.dsh-todo-message-trigger__label{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
  [data-composer-dock] button{min-width:44px;min-height:44px}
  :has(> [data-conversation-header-corner]) button,[data-chat-node-key] button{min-width:44px;min-height:44px}
  html:has(.dsh-mobile-shell) [data-office-native-back-active]{display:none!important}
  [data-sidebar-right-guide-entry="terminal"]{display:none!important}
  [data-sidebar-right-guide-entry] kbd{display:none!important}
  [data-sidebar-right-guide]{padding-inline:16px!important}
}
/* Toolbar classes from the pinned Harness workspace browser. */
.bhn1Oq_sectionHeader,.bhn1Oq_rail > .bhn1Oq_search{display:none!important}
.dsh-office-panel-message{box-sizing:border-box;display:grid;place-items:center;width:100%;height:100%;padding:32px;color:var(--dsw-alias-label-secondary);font:14px/20px var(--dsh-font-family-text,system-ui)}
.dsh-office-account-panel{display:block;width:100%;height:100%;border:0;background:var(--dsw-alias-bg-base);color-scheme:inherit}
/* Owned page headings share the drawer toggle's row; retained hidden tabs must
   never change the active conversation's layout. */
@media(max-width:767px){[data-sidebar-drawer] [data-center-col] [data-global-panel]:has(> :not([hidden]) :is(.dsh-office-account-panel,.email-page,.office-schedule)){padding-top:0}}
.dsh-property-work{box-sizing:border-box;display:grid;grid-template-rows:auto minmax(0,1fr);width:100%;height:100%;min-width:0;min-height:0;background:var(--dsw-alias-bg-base)}
.dsh-property-work__frame{display:block;width:100%;height:100%;min-width:0;min-height:0;border:0;background:var(--dsw-alias-bg-base)}
.dsh-property-work__state{box-sizing:border-box;display:grid;place-items:center;align-content:center;gap:10px;width:100%;height:100%;padding:28px;text-align:center;color:var(--dsw-alias-label-secondary);font:14px/20px var(--dsh-font-family-text,system-ui)}
.dsh-property-work__state strong{color:var(--dsw-alias-label-primary);font-size:15px}
.dsh-property-results{position:relative;z-index:2;display:flex;align-items:center;min-height:48px;padding:6px 10px;border-bottom:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);font:13px/18px var(--dsh-font-family-text,system-ui)}
.dsh-property-results>span{color:var(--dsw-alias-label-secondary)}
.dsh-property-results__actions{margin-inline-start:auto;display:flex;align-items:center;gap:7px}
.dsh-property-results details{position:relative}
.dsh-property-results summary{box-sizing:border-box;min-height:34px;padding:7px 11px;border:.5px solid var(--dsw-alias-border-l3);border-radius:9px;list-style:none;cursor:pointer;color:var(--dsw-alias-label-primary);font-weight:600}
.dsh-property-results summary::-webkit-details-marker{display:none}
.dsh-property-results summary:focus-visible,.dsh-property-results select:focus-visible,.dsh-property-results button:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
.dsh-property-results__menu{position:absolute;right:0;top:42px;box-sizing:border-box;display:grid;gap:10px;width:min(430px,calc(100vw - 32px));padding:14px;border:.5px solid var(--dsw-alias-border-l3);border-radius:14px;background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-panel)}
.dsh-property-results__menu label{display:grid;gap:5px;color:var(--dsw-alias-label-secondary)}
.dsh-property-results__menu select{box-sizing:border-box;width:100%;min-height:40px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit}
.dsh-property-results__menu button{justify-self:end;min-height:40px;padding:9px 14px;border:0;border-radius:9px;background:var(--office-accent,var(--dsw-alias-state-business-primary));color:var(--accent-label,#fff);font:600 13px/18px var(--dsh-font-family-text,system-ui);cursor:pointer}
.dsh-property-results__menu button:disabled{cursor:default;opacity:.55}
.dsh-property-results__status{min-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-property-results__other{min-height:34px;padding:7px 10px;border:.5px solid var(--dsw-alias-border-l3);border-radius:9px;background:transparent;color:var(--dsw-alias-label-primary);font:600 12px/17px var(--dsh-font-family-text,system-ui);cursor:pointer}
.dsh-property-file-review{display:grid;gap:12px;width:min(560px,calc(100vw - 40px))}
.dsh-property-file-review>p{margin:0;color:var(--dsw-alias-label-secondary);font:13px/19px var(--dsh-font-family-text,system-ui)}
.dsh-property-file-review label{display:grid;gap:5px;color:var(--dsw-alias-label-secondary);font:12px/17px var(--dsh-font-family-text,system-ui)}
.dsh-property-file-review select{box-sizing:border-box;width:100%;min-height:40px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:13px/18px var(--dsh-font-family-text,system-ui)}
.dsh-property-file-review__preview{justify-self:start;color:var(--office-accent,var(--dsw-alias-label-link,#2563eb));font:600 12px/17px var(--dsh-font-family-text,system-ui)}
.dsh-property-file-review__warning{display:grid!important;grid-template-columns:auto minmax(0,1fr);align-items:start;gap:9px!important;padding:12px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warning,#b7791f) 45%,var(--dsw-alias-border-l3));border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-state-warning,#b7791f) 8%,transparent);color:var(--dsw-alias-label-primary)!important;font:13px/19px var(--dsh-font-family-text,system-ui)!important}
.dsh-property-file-review__status{min-height:19px;margin:0!important}.dsh-property-file-review__status[data-error]{color:var(--dsw-alias-state-error)!important}
.dsh-property-file-review__actions{display:flex;justify-content:flex-end;gap:8px}
.dsh-property-file-review__actions button{min-height:38px;padding:8px 13px;border:0;border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:600 13px/18px var(--dsh-font-family-text,system-ui);cursor:pointer}
.dsh-property-file-review__actions button:last-child{background:var(--office-accent,var(--dsw-alias-state-business-primary));color:var(--accent-label,#fff)}
.dsh-property-file-review__actions button:disabled{cursor:default;opacity:.55}
.dsh-property-file-review :is(select,input,button):focus-visible,.dsh-property-results__other:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
.dsh-property-link{display:grid;gap:14px;width:min(560px,calc(100vw - 40px))}
.dsh-property-link>p{margin:0;color:var(--dsw-alias-label-secondary);font:13px/19px var(--dsh-font-family-text,system-ui)}
.dsh-property-link__sessions{display:grid;gap:6px;max-height:min(42vh,360px);margin:0;padding:0;overflow:auto;list-style:none}
.dsh-property-link__sessions label{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;gap:10px;min-height:48px;padding:8px 10px;border:.5px solid var(--dsw-alias-border-l3);border-radius:9px;cursor:pointer}
.dsh-property-link__sessions label:has(input:checked){border-color:var(--office-accent,var(--dsw-alias-state-business-primary));background:color-mix(in srgb,var(--office-accent,var(--dsw-alias-state-business-primary)) 8%,transparent)}
.dsh-property-link__sessions label:has(input:disabled){cursor:not-allowed;opacity:.58}
.dsh-property-link__session{display:grid;gap:2px;min-width:0}
.dsh-property-link__session strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);font:600 13px/18px var(--dsh-font-family-text,system-ui)}
.dsh-property-link__session span{color:var(--dsw-alias-label-secondary);font:12px/17px var(--dsh-font-family-text,system-ui)}
.dsh-property-link__confirm{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:start;gap:9px;padding:12px;border-radius:9px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:13px/19px var(--dsh-font-family-text,system-ui)}
.dsh-property-link__status{min-height:19px;margin:0!important;color:var(--dsw-alias-label-secondary)!important}
.dsh-property-link__status[data-error]{color:var(--dsw-alias-state-error)!important}
.dsh-property-link__actions{display:flex;justify-content:flex-end;gap:8px}
.dsh-property-link__actions button{min-height:38px;padding:8px 13px;border:0;border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:600 13px/18px var(--dsh-font-family-text,system-ui);cursor:pointer}
.dsh-property-link__actions button:last-child{background:var(--office-accent,var(--dsw-alias-state-business-primary));color:var(--accent-label,#fff)}
.dsh-property-link__actions button:disabled{cursor:default;opacity:.55}
.dsh-property-link :is(input,button):focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
.dsh-property-chats{display:grid;gap:14px;width:min(580px,calc(100vw - 40px))}
.dsh-property-chats>p{margin:0;color:var(--dsw-alias-label-secondary);font:13px/19px var(--dsh-font-family-text,system-ui)}
.dsh-property-chats__new{min-height:42px;padding:10px 14px;border:0;border-radius:9px;background:var(--office-accent,var(--dsw-alias-state-business-primary));color:var(--accent-label,#fff);font:600 13px/18px var(--dsh-font-family-text,system-ui);cursor:pointer}
.dsh-property-chats__new:disabled{cursor:default;opacity:.55}
.dsh-property-chats__list{display:grid;gap:6px;max-height:min(42vh,360px);margin:0;padding:0;overflow:auto;list-style:none}
.dsh-property-chats__list button{box-sizing:border-box;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 12px;width:100%;min-height:54px;padding:9px 11px;text-align:left;border:.5px solid var(--dsw-alias-border-l3);border-radius:9px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);cursor:pointer}
.dsh-property-chats__list button:hover{border-color:var(--office-accent,var(--dsw-alias-state-business-primary));background:var(--dsw-alias-interactive-bg-hover)}
.dsh-property-chats__list strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:600 13px/18px var(--dsh-font-family-text,system-ui)}
.dsh-property-chats__list span{color:var(--dsw-alias-label-secondary);font:12px/17px var(--dsh-font-family-text,system-ui)}
.dsh-property-chats__list time{grid-row:1/3;grid-column:2;align-self:center;color:var(--dsw-alias-label-tertiary);font:11px/16px var(--dsh-font-family-text,system-ui)}
.dsh-property-chats__status{min-height:19px;margin:0!important}.dsh-property-chats__status[data-error]{color:var(--dsw-alias-state-error)!important}
.dsh-property-chats :is(button):focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:2px}
@media (min-width:1100px){
  html[data-office-property-work] [data-center-col]{grid-area:1/3}
  html[data-office-property-work] [data-rightbar-col]{grid-area:1/2;border-right:.5px solid var(--dsw-alias-border-l3)}
  html[data-office-property-work] [data-rightbar-col] [data-sidebar-right-panel="push"]{width:100%!important;--dsh-sidebar-width:100%!important}
  html[data-office-property-work] [data-rightbar-fullscreen] [data-center-col]{grid-area:1/2}
  html[data-office-property-work] [data-rightbar-fullscreen] [data-rightbar-col]{grid-area:1/3;border-right:0}
}
.dsh-office-profile{
  box-sizing:border-box;display:flex;align-items:center;gap:10px;width:100%;min-width:0;min-height:44px;
  padding:6px 10px;border:0;border-radius:14px;background:transparent;color:var(--dsw-alias-label-primary);
  font:500 14px/20px var(--dsh-font-family-text,system-ui);text-align:start;text-decoration:none;cursor:pointer;
}
.dsh-office-profile-compact{justify-content:center;padding-inline:0}
.dsh-office-profile-avatar{
  flex:none;display:grid;place-items:center;width:30px;height:30px;border-radius:50%;corner-shape:round;
  background:var(--office-accent,#224d42);color:#fff;font-weight:600;
}
.dsh-office-profile-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-office-profile-chevron{flex:none;color:var(--dsw-alias-label-secondary)}
.dsh-office-profile:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-office-profile:focus-visible{
  outline:2px solid var(--dsw-focus-ring-color);outline-offset:-2px;
}
.dsh-account-menu{position:fixed;inset:auto;box-sizing:border-box;margin:0;width:min(320px,calc(100vw - 24px));padding:0;overflow:auto;border:1px solid var(--dsw-alias-border-l3);border-radius:14px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 8px 30px rgb(0 0 0 / .18);font:14px/20px var(--dsh-font-family-text,system-ui)}
.dsh-account-menu__identity{display:flex;align-items:center;gap:12px;padding:16px;border-bottom:1px solid var(--dsw-alias-border-l3)}
.dsh-account-menu__identity .dsh-office-profile-avatar{width:40px;height:40px;font-size:16px}
.dsh-account-menu__identity-text{display:grid;gap:2px;min-width:0}
.dsh-account-menu__identity-text strong,.dsh-account-menu__identity-text span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-account-menu__identity-text strong{font-size:14px;font-weight:650}
.dsh-account-menu__identity-text span{color:var(--dsw-alias-label-secondary);font-size:12px}
.dsh-account-menu__group{padding:6px}
.dsh-account-menu__group+.dsh-account-menu__group{border-top:1px solid var(--dsw-alias-border-l3)}
.dsh-account-menu__item{box-sizing:border-box;display:flex;align-items:center;gap:12px;width:100%;min-height:44px;padding:9px 10px;border:0;border-radius:8px;background:transparent;color:inherit;font:500 14px/20px var(--dsh-font-family-text,system-ui);text-align:left;cursor:pointer}
.dsh-account-menu__item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-account-menu__item:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:-2px}
.dsh-account-menu__item-label{flex:1}
.dsh-account-menu__item-chevron{color:var(--dsw-alias-label-secondary)}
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

type PropertySessionBinding = PropertyWorkBinding;

interface PropertySessionListEntry extends PropertySessionBinding {
  title: string;
  updatedAt: number;
}

function isEntityId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(value);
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
      mountOfficeViews(ctx: OfficeWorkspaceContext, source: WorkspaceProfileSource, css: string): void;
    };
    const visualize = require('@nagi-ovo/dsh-visualize') as unknown as {
      inject?: readonly string[];
      apply(context: unknown): void;
    };
    const h = React.createElement;
    const { HelpPanel, HelpCard } = createOfficeHelp(React);
    let officeContext: OfficeContext | null = null;
    let pendingSignOut = false;
    let pendingSignOutTimer: number | undefined;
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
    let pendingTodoPrepare: { taskId: string; requestId: string; userId: string; organisationId: string; workspaceId: string } | undefined;
    const todoCaptureScope = (owner: OfficeContext | null): string => JSON.stringify([owner?.userId ?? null, owner?.organisationId ?? null, owner?.workspaceId ?? null]);
    const GlobalTodoCapture = () => {
      const [open, setOpen] = React.useState(false);
      const [title, setTitle] = React.useState('');
      const [sources, setSources] = React.useState<readonly TodoSource[]>([]);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const [uncertain, setUncertain] = React.useState(false);
      const [replacementWaiting, setReplacementWaiting] = React.useState(false);
      const dialog = React.useRef<HTMLDialogElement | null>(null);
      const submitting = React.useRef(false);
      const uncertainRequest = React.useRef(false);
      const requestId = React.useRef<string>(crypto.randomUUID());
      const firstSentAt = React.useRef<number | undefined>(undefined);
      const scope = React.useRef(todoCaptureScope(contextStore.getSnapshot()));
      const recovery = React.useRef<ReturnType<typeof createTodoCreateRecovery> | undefined>(undefined);
      const request = React.useRef<AbortController | undefined>(undefined);
      const generation = React.useRef(0);
      // Keep the whole draft together when reopening the same message after an
      // uncertain response. A new capture must never inherit only its title.
      const draft = React.useRef<{ title: string; sources?: readonly TodoSource[] }>({ title: '' });
      // null means a new plain capture; undefined means no replacement queued.
      const replacement = React.useRef<{ title: string; sources: readonly TodoSource[] } | null | undefined>(undefined);
      const synchroniseRecovery = (fallback = '') => {
        if (!recovery.current) return;
        try {
          const current = recovery.current.inspect();
          if (current.state !== 'none' && current.receipt) {
            requestId.current = current.receipt.requestId; firstSentAt.current = current.receipt.firstSentAt;
            draft.current = current.receipt.payload; uncertainRequest.current = true;
            setTitle(draft.current.title); setSources(draft.current.sources ?? []); setUncertain(true);
          } else if (current.state === 'review') {
            requestId.current = ''; uncertainRequest.current = true; setUncertain(true);
          } else if (uncertainRequest.current) {
            // Another surface settled or discarded the receipt. Keep this
            // stale draft blocked until the user explicitly acknowledges it.
            requestId.current = ''; firstSentAt.current = undefined; setUncertain(true);
          }
          if (fallback) setError(fallback);
        } catch (reason) {
          requestId.current = ''; uncertainRequest.current = true; setUncertain(true);
          setError(reason instanceof Error ? reason.message : fallback || 'This tab cannot read the earlier to-do request.');
        }
      };
      React.useEffect(() => {
        const onContext = () => {
          const owner = contextStore.getSnapshot();
          const next = todoCaptureScope(owner);
          if (next === scope.current && recovery.current !== undefined) return;
          scope.current = next; generation.current += 1; request.current?.abort(); request.current = undefined;
          submitting.current = false; requestId.current = crypto.randomUUID(); firstSentAt.current = undefined; draft.current = { title: '' };
          uncertainRequest.current = false; replacement.current = undefined;
          recovery.current = owner?.userId && owner.organisationId && owner.workspaceId
            ? createTodoCreateRecovery({ userId: owner.userId, organisationId: owner.organisationId, workspaceId: owner.workspaceId }) : undefined;
          let recoveryError = '';
          if (recovery.current) {
            try {
              const existing = recovery.current.inspect();
              if (existing.state !== 'none' && existing.receipt) {
                requestId.current = existing.receipt.requestId; firstSentAt.current = existing.receipt.firstSentAt;
                draft.current = existing.receipt.payload; uncertainRequest.current = true;
              } else if (existing.state === 'review') { requestId.current = ''; uncertainRequest.current = true; }
            } catch (reason) {
              requestId.current = ''; uncertainRequest.current = true;
              recoveryError = reason instanceof Error ? reason.message : 'This tab cannot read the earlier to-do request.';
            }
          }
          setOpen(false); setBusy(false); setTitle(draft.current.title); setSources(draft.current.sources ?? []); setError(recoveryError); setUncertain(uncertainRequest.current); setReplacementWaiting(false);
        };
        const unsubscribe = contextStore.subscribe(onContext);
        onContext();
        return () => { unsubscribe(); generation.current += 1; request.current?.abort(); };
      }, []);
      React.useEffect(() => {
        const show = (event: Event) => {
          if (submitting.current) return;
          synchroniseRecovery();
          const value = (event as CustomEvent<unknown>).detail;
          let incoming: { title: string; sources: readonly TodoSource[] } | null = null;
          if (value && typeof value === 'object') {
            const input = value as { title?: unknown; source?: { type?: unknown; id?: unknown; parentId?: unknown } };
            if (typeof input.title !== 'string' || input.source?.type !== 'message' || typeof input.source.id !== 'string' || typeof input.source.parentId !== 'string') return;
            incoming = { title: input.title, sources: [{ type: 'message', id: input.source.id, parentId: input.source.parentId }] };
          }
          const sameSource = incoming === null ? draft.current.sources === undefined
            : JSON.stringify(draft.current.sources ?? []) === JSON.stringify(incoming.sources);
          if (uncertainRequest.current) {
            replacement.current = sameSource ? undefined : incoming;
            setReplacementWaiting(!sameSource);
          } else if (incoming === null || !sameSource) {
            draft.current = incoming ?? { title: '' };
            requestId.current = crypto.randomUUID(); firstSentAt.current = undefined;
          }
          setTitle(draft.current.title); setSources(draft.current.sources ?? []);
          setError(''); setOpen(true);
        };
        window.addEventListener('dsh-office:open-todo-capture', show);
        return () => { window.removeEventListener('dsh-office:open-todo-capture', show); };
      }, []);
      React.useEffect(() => {
        const node = dialog.current;
        if (open && node && !node.open) node.showModal();
        else if (!open && node?.open) node.close();
      }, [open]);
      const submit = (event: Event) => {
        event.preventDefault();
        const current = contextStore.getSnapshot();
        const value = title.trim();
        if (submitting.current || !value) return;
        if (uncertainRequest.current && !bridgeRequestId.test(requestId.current)) {
          setError('This earlier request changed in another view. Review To-Do, then explicitly discard this local attempt before sending another.'); return;
        }
        if (!current?.userId || !current.organisationId || !current.workspaceId || scope.current !== todoCaptureScope(current) || !recovery.current) { setError('Choose an organisation before adding a to-do.'); return; }
        let receipt: TodoCreateReceipt;
        try {
          const payload = uncertainRequest.current ? draft.current : { title: value, ...(sources.length ? { sources } : {}) };
          receipt = recovery.current.reserve(payload, uncertainRequest.current ? requestId.current : null);
          receipt = recovery.current.beginAttempt(receipt.requestId);
          requestId.current = receipt.requestId; firstSentAt.current = receipt.firstSentAt; draft.current = receipt.payload;
          setTitle(receipt.payload.title); setSources(receipt.payload.sources ?? []);
        } catch (reason) {
          uncertainRequest.current = true; setUncertain(true);
          synchroniseRecovery(reason instanceof Error ? reason.message : 'The earlier to-do request must be reviewed first.');
          return;
        }
        const operation = generation.current;
        const controller = new AbortController(); request.current = controller;
        submitting.current = true;
        setBusy(true); setError('');
        let definitiveFailure = false;
        fetch('/office-todo/tasks', {
          method: 'POST', credentials: 'same-origin', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
          headers: { 'content-type': 'application/json', 'x-office-organisation': current.organisationId, 'idempotency-key': requestId.current },
          body: JSON.stringify(receipt.payload),
        }).then(async response => {
          if (generation.current !== operation) return;
          if (!response.ok) {
            const body = await response.json().catch(() => null) as { error?: { message?: string; code?: string } } | null;
            if (generation.current !== operation) return;
            const code = body?.error?.code;
            if (code === 'request_expired' || code === 'request_receipt_invalid') recovery.current?.markExpired(receipt.requestId);
            definitiveFailure = response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status)
              && code !== 'request_conflict' && code !== 'request_expired' && code !== 'request_receipt_invalid';
            if (definitiveFailure && receipt.leaseId) recovery.current?.failDefinitive(receipt.requestId, receipt.leaseId);
            throw new Error(body?.error?.message ?? 'Could not add this to-do.');
          }
          recovery.current?.confirm(receipt.requestId);
          uncertainRequest.current = false; replacement.current = undefined; setUncertain(false); setReplacementWaiting(false);
          draft.current = { title: '' }; setTitle(''); setSources([]); setOpen(false); requestId.current = crypto.randomUUID(); firstSentAt.current = undefined;
          for (const listener of todoInvalidationListeners) listener();
        }).catch((reason: unknown) => {
          if (generation.current !== operation) return;
          if (!definitiveFailure || uncertainRequest.current) { uncertainRequest.current = true; setUncertain(true); }
          else firstSentAt.current = undefined;
          setError(reason instanceof DOMException && reason.name === 'TimeoutError'
            ? 'The request could not be confirmed. You can retry it or check To-Do first.'
            : reason instanceof Error ? reason.message : 'Could not add this to-do.');
        })
          .finally(() => { if (generation.current === operation) { request.current = undefined; submitting.current = false; setBusy(false); } });
      };
      const discardPending = () => {
        if (submitting.current || !uncertainRequest.current) return;
        try {
          if (!recovery.current?.discard(bridgeRequestId.test(requestId.current) ? requestId.current : undefined)) {
            const current = recovery.current?.inspect();
            if (current?.state !== 'none') {
              synchroniseRecovery('The pending request is still active in another view. Wait, then review To-Do before discarding it.'); return;
            }
          }
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : 'The pending request could not be cleared.'); return;
        }
        const next = replacement.current === undefined ? draft.current : replacement.current ?? { title: '' };
        draft.current = next; replacement.current = undefined; uncertainRequest.current = false;
        requestId.current = crypto.randomUUID(); firstSentAt.current = undefined;
        setTitle(next.title); setSources(next.sources ?? []); setUncertain(false); setReplacementWaiting(false); setError('');
      };
      return h('dialog', { ref: dialog, className: 'dsh-todo-global', 'aria-labelledby': 'dsh-todo-global-title', onCancel: (event: Event) => { event.preventDefault(); if (!busy) setOpen(false); } },
        h('h2', { id: 'dsh-todo-global-title' }, 'Add to To-Do'),
        h('form', { onSubmit: submit }, h('label', null, 'To-do', h('input', { required: true, disabled: busy || uncertain, maxLength: 200, value: title, onChange: (event: Event) => { if (submitting.current || uncertainRequest.current) return; const value = (event.target as HTMLInputElement).value; requestId.current = crypto.randomUUID(); firstSentAt.current = undefined; draft.current = { ...draft.current, title: value }; setTitle(value); } })),
          sources.length ? h('p', null, sources.length === 1 && sources[0]?.type === 'message' ? 'Linked to the selected conversation message.' : `Linked to ${String(sources.length)} selected ${sources.length === 1 ? 'item' : 'items'}.`) : null,
          error ? h('p', { role: 'alert' }, error) : null,
          uncertain ? h('p', { role: 'status' }, replacementWaiting ? 'Your earlier request may already have been saved. Check To-Do before discarding it to start another.' : 'This request may already have been saved. Check To-Do before discarding it or starting another.') : null,
          uncertain ? h('button', { type: 'button', disabled: busy, onClick: discardPending }, 'Discard pending request') : null,
          h('div', { className: 'dsh-todo-global__actions' }, h('button', { type: 'button', disabled: busy, onClick: () => { setOpen(false); } }, 'Cancel'), h('button', { type: 'submit', disabled: busy || !title.trim() || uncertain && !bridgeRequestId.test(requestId.current) }, busy ? 'Adding…' : uncertain ? 'Retry same to-do' : 'Add to-do'))));
    };
    const ConversationValuationEnquiry = (ctx: ClientContext) => (props: Record<string, unknown>) => {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
      const context = React.useSyncExternalStore(contextStore.subscribe, contextStore.getSnapshot, contextStore.getSnapshot);
      const sessions = React.useSyncExternalStore(ctx.sessions.list.subscribe, ctx.sessions.list.getSnapshot, ctx.sessions.list.getSnapshot);
      const session = sessions.byId[sessionId];
      const [availableFor, setAvailableFor] = React.useState<string | undefined>(undefined);
      const [error, setError] = React.useState('');
      const [saving, setSaving] = React.useState(false);
      const fullCrm = context?.crmScope === 'full';
      const workspaceId = context?.workspaceId;
      const availabilityKey = workspaceId && sessionId ? `${workspaceId}:${sessionId}` : '';
      React.useEffect(() => {
        if (!fullCrm || !availabilityKey) return;
        const controller = new AbortController();
        void fetch(`/sessions/${encodeURIComponent(sessionId)}/valuation-enquiry`, { signal: controller.signal })
          .then(async response => {
            const result = response.ok ? await response.json() as { available?: unknown } : null;
            if (!controller.signal.aborted) setAvailableFor(result?.available === true ? availabilityKey : undefined);
          })
          .catch(() => { if (!controller.signal.aborted) setAvailableFor(undefined); });
        return () => controller.abort();
      }, [availabilityKey, fullCrm, sessionId, session?.blank, session?.displayTitle]);
      if (!fullCrm || !availabilityKey || availableFor !== availabilityKey) return null;
      const openForm = async () => {
        if (!workspaceId || saving) return;
        setSaving(true);
        setError('');
        const signal = ctx.layout.beginNavigation();
        try {
          const result = await fetch(`/sessions/${encodeURIComponent(sessionId)}/valuation-enquiry`, {
            method: 'POST', signal, headers: { 'x-office-workspace-id': workspaceId },
          });
          if (!result.ok) throw new Error('The valuation handoff could not be prepared.');
          const { token } = await result.json() as { token?: unknown };
          if (typeof token !== 'string' || !bridgeRequestId.test(token)) throw new Error('Invalid valuation handoff.');
          await openAccountDestination(ctx, 'properties', `#properties/prospects/new/${token}`, signal);
        } catch {
          if (!signal.aborted) setError('Could not open the valuation enquiry form.');
        } finally {
          setSaving(false);
        }
      };
      return h('span', null,
        h('button', { type: 'button', disabled: saving, onClick: () => { openForm().catch(() => undefined); } },
          saving ? 'Opening enquiry…' : 'Save as valuation enquiry'),
        error ? h('span', { role: 'alert' }, error) : null);
    };
    const ConversationTodoCapture = () => (props: Record<string, unknown>) => {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
      const [picker, setPicker] = React.useState<{ sessionId: string; messages: readonly TodoMessageChoice[]; before?: number; previous: readonly (number | undefined)[]; nextBefore: number | null } | undefined>(undefined);
      const [loading, setLoading] = React.useState(false);
      const [error, setError] = React.useState('');
      const generation = React.useRef(0);
      const pending = React.useRef(false);
      const request = React.useRef<AbortController | undefined>(undefined);
      const dialog = React.useRef<HTMLDialogElement | null>(null);
      const close = () => {
        generation.current += 1;
        request.current?.abort(); request.current = undefined;
        pending.current = false; setLoading(false); setPicker(undefined); setError('');
      };
      React.useEffect(() => () => { generation.current += 1; request.current?.abort(); request.current = undefined; pending.current = false; }, [sessionId]);
      const showingPicker = picker?.sessionId === sessionId;
      React.useEffect(() => {
        const node = dialog.current;
        if (showingPicker && node && !node.open) node.showModal();
        else if (!showingPicker && node?.open) node.close();
      }, [showingPicker]);
      const load = () => {
        if (!sessionId || pending.current) return;
        generation.current += 1; setPicker({ sessionId, messages: [], previous: [], nextBefore: null });
        page(undefined, []);
      };
      const page = (before: number | undefined, previous: readonly (number | undefined)[]) => {
        if (pending.current) return;
        const current = generation.current;
        const controller = new AbortController(); request.current = controller;
        pending.current = true; setLoading(true); setError('');
        void todoMessagePage(sessionId, before, controller.signal).then(result => {
          if (current === generation.current) setPicker({ ...result, sessionId, before, previous });
        }).catch((reason: unknown) => { if (current === generation.current) setError(reason instanceof Error ? reason.message : 'Older messages could not be loaded.'); })
          .finally(() => { if (current === generation.current) { request.current = undefined; pending.current = false; setLoading(false); } });
      };
      return h('div', null,
        h('button', { type: 'button', className: 'dsh-todo-message-trigger', onClick: load, disabled: loading && showingPicker, 'aria-label': 'Add a message to To-Do', title: 'Add a message to To-Do' },
          h(TodoIcon, { size: 20 }), h('span', { className: 'dsh-todo-message-trigger__label' }, 'Add message to To-Do')),
        h('dialog', { ref: dialog, 'aria-labelledby': 'dsh-todo-message-picker-title', 'aria-describedby': 'dsh-todo-message-picker-description', className: 'dsh-todo-message-picker', onCancel: (event: Event) => { event.preventDefault(); close(); } },
          h('header', { className: 'dsh-todo-message-picker__header' },
            h('h2', { id: 'dsh-todo-message-picker-title' }, 'Add a message to To-Do'),
            h('p', { id: 'dsh-todo-message-picker-description' }, 'Choose the message that the to-do should link back to.')),
          h('div', { className: 'dsh-todo-message-picker__body' },
            error ? h('p', { className: 'dsh-todo-message-picker__state', role: 'alert' }, error)
              : loading && (!showingPicker || !picker?.messages.length) ? h('p', { className: 'dsh-todo-message-picker__state', role: 'status' }, 'Loading messages…')
                : showingPicker && picker?.messages.length ? h('ul', { className: 'dsh-todo-message-picker__list' }, ...picker.messages.map(choice => {
                  const excerpt = todoMessageExcerpt(choice.label);
                  return h('li', { key: choice.sequence }, h('button', { className: 'dsh-todo-message-picker__choice', type: 'button', disabled: loading, onClick: () => {
                    close();
                    window.dispatchEvent(new CustomEvent('dsh-office:open-todo-capture', { detail: { title: excerpt.text.slice(0, 200), source: { type: 'message', id: String(choice.sequence), parentId: sessionId } } }));
                  } }, h('span', { className: 'dsh-todo-message-picker__speaker' }, excerpt.speaker), h('span', { className: 'dsh-todo-message-picker__excerpt' }, excerpt.text)));
                })) : h('p', { className: 'dsh-todo-message-picker__state', role: 'status' }, picker?.nextBefore !== null ? 'There are no messages on this page.' : 'There are no messages to add yet.')),
          h('footer', { className: 'dsh-todo-message-picker__footer' },
            h('div', { className: 'dsh-todo-message-picker__paging' },
              showingPicker && picker?.previous.length ? h('button', { type: 'button', disabled: loading, onClick: () => { page(picker.previous.at(-1), picker.previous.slice(0, -1)); } }, 'Newer') : null,
              showingPicker && picker?.nextBefore !== null && picker?.nextBefore !== undefined ? h('button', { type: 'button', disabled: loading, onClick: () => { page(picker.nextBefore ?? undefined, [...picker.previous, picker.before]); } }, loading ? 'Loading…' : 'Older') : null),
            h('button', { type: 'button', onClick: close }, 'Cancel'))));
    };
    const ConversationTodoPrepareCard = (ctx: ClientContext) => (props: Record<string, unknown>) => {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
      const [action, setAction] = React.useState<{ sessionId: string; taskId: string; sequence: number } | undefined>(undefined);
      const [dismissed, setDismissed] = React.useState<{ sessionId: string; sequence: number } | undefined>(undefined);
      React.useEffect(() => {
        if (!sessionId) return undefined;
        const sessions = ctx.sessions as unknown as { retain(id: string, options: { source: 'controllerOperation' }): { ready: Promise<{ eventSource: { getSnapshot(): unknown; subscribe(listener: () => void): () => void } }>; release(): void } };
        let reference: ReturnType<typeof sessions.retain>;
        try { reference = sessions.retain(sessionId, { source: 'controllerOperation' }); } catch { return undefined; }
        let closed = false; let unsubscribe: (() => void) | undefined;
        void reference.ready.then(({ eventSource }) => {
          if (closed) return;
          const update = () => { const next = latestTodoPrepareAction(eventSource.getSnapshot()); setAction(next ? { ...next, sessionId } : undefined); };
          unsubscribe = eventSource.subscribe(update); update();
        }).catch(() => undefined);
        return () => { closed = true; unsubscribe?.(); reference.release(); };
      }, [sessionId]);
      if (!action || action.sessionId !== sessionId || dismissed?.sessionId === sessionId && action.sequence <= dismissed.sequence) return null;
      return h('div', { className: 'dsh-todo-prepare-card' }, h('span', null, 'Your assistant prepared a To-Do conversation action.'),
        h('button', { type: 'button', onClick: () => {
          const owner = contextStore.getSnapshot();
          if (!owner?.userId || !owner.organisationId || !owner.workspaceId) return;
          pendingTodoPrepare = { taskId: action.taskId, requestId: crypto.randomUUID(), userId: owner.userId, organisationId: owner.organisationId, workspaceId: owner.workspaceId };
          setDismissed({ sessionId, sequence: action.sequence }); ctx.layout.selectPanel('office-todo');
        } }, 'Prepare conversation'));
    };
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
        () => h('button', {
          type: 'button', className: 'dsh-todo-global-trigger', onClick: (event: MouseEvent) => {
            (event.currentTarget as HTMLButtonElement).focus();
            openHelp();
          },
        }, 'Help'),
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
    const EmailIcon = createIcon('M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z M2 7l10 7L22 7');
    const MoreIcon = createIcon('M6 12a1 1 0 1 1-2 0 1 1 0 1 1 2 0z M13 12a1 1 0 1 1-2 0 1 1 0 1 1 2 0z M20 12a1 1 0 1 1-2 0 1 1 0 1 1 2 0z');
    const ComposeIcon = createIcon('M12 7H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6 M17 4l3 3 M10 14l1-4 7-7 3 3-7 7-4 1z');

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
            pendingSignOut = true;
            if (pendingSignOutTimer !== undefined) window.clearTimeout(pendingSignOutTimer);
            pendingSignOutTimer = window.setTimeout(() => { pendingSignOut = false; pendingSignOutTimer = undefined; }, 10_000);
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
          const pending = pendingTodoPrepare, owner = contextStore.getSnapshot();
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
              if (value?.requestId === pendingTodoPrepare?.requestId) pendingTodoPrepare = undefined;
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
            if (data?.type === 'dsh-office:signout-ready' && pendingSignOut && section === 'settings') {
              pendingSignOut = false;
              if (pendingSignOutTimer !== undefined) window.clearTimeout(pendingSignOutTimer);
              pendingSignOutTimer = undefined;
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
            if (value?.sessionId !== chat.sessionId || value.propertyId !== assistantRequest.propertyId
              || assistantRequest.instructionId && value.instructionId !== assistantRequest.instructionId) {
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

    function PropertyWorkTab(ctx: ClientContext): (props: {
      sessionId: string;
      hooks: { tabInfo(): { tab: { visible: boolean; signal: AbortSignal } } };
    }) => unknown {
      return function OfficePropertyWorkTab(props): unknown {
      const context = React.useSyncExternalStore(contextStore.subscribe, contextStore.getSnapshot, contextStore.getSnapshot);
      const { tab } = props.hooks.tabInfo();
      const [state, setState] = React.useState<{ phase: 'loading' | 'ready' | 'unavailable'; binding?: PropertySessionBinding }>({ phase: 'loading' });
      const [results, setResults] = React.useState<readonly PropertyResultReference[]>([]);
      const [selectedResult, setSelectedResult] = React.useState('');
      const [ownerKind, setOwnerKind] = React.useState<'instruction' | 'property'>('property');
      const [classification, setClassification] = React.useState<'generated_report' | 'correspondence' | 'property_media'>('generated_report');
      const [mediaKind, setMediaKind] = React.useState<'photo' | 'floor_plan' | 'map' | 'other'>('other');
      const [shareStatus, setShareStatus] = React.useState('');
      const [sharing, setSharing] = React.useState(false);
      const [attributedConfirmed, setAttributedConfirmed] = React.useState(false);
      const [attributedPreviewOpened, setAttributedPreviewOpened] = React.useState(false);
      const [fileReviewOpen, setFileReviewOpen] = React.useState(false);
      const [privateFiles, setPrivateFiles] = React.useState<readonly PrivatePropertyFile[]>([]);
      const [privateFilesLoading, setPrivateFilesLoading] = React.useState(false);
      const [selectedPrivateFile, setSelectedPrivateFile] = React.useState('');
      const [privateOwnerKind, setPrivateOwnerKind] = React.useState<'instruction' | 'property'>('property');
      const [privateClassification, setPrivateClassification] = React.useState<'generated_report' | 'correspondence' | 'property_media'>('generated_report');
      const [privateMediaKind, setPrivateMediaKind] = React.useState<'photo' | 'floor_plan' | 'map' | 'other'>('other');
      const [unverifiedConfirmed, setUnverifiedConfirmed] = React.useState(false);
      const [privatePreviewOpened, setPrivatePreviewOpened] = React.useState(false);
      const [privateShareStatus, setPrivateShareStatus] = React.useState('');
      const [privateShareError, setPrivateShareError] = React.useState(false);
      const [privateSharing, setPrivateSharing] = React.useState(false);
      const privatePreviewIdentityRef = React.useRef('');
      const selectedResultRef = React.useRef(selectedResult);
      selectedResultRef.current = selectedResult;

      React.useEffect(() => {
        if (!tab.visible) return;
        document.documentElement.dataset.officePropertyWork = props.sessionId;
        return () => {
          if (document.documentElement.dataset.officePropertyWork === props.sessionId) {
            delete document.documentElement.dataset.officePropertyWork;
          }
        };
      }, [props.sessionId, tab.visible]);

      React.useEffect(() => {
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, tab.signal]);
        setState({ phase: 'loading' });
        setResults([]);
        setSelectedResult('');
        setOwnerKind('property');
        setAttributedConfirmed(false);
        setAttributedPreviewOpened(false);
        setShareStatus('');
        fetch(`/sessions/${encodeURIComponent(props.sessionId)}/property-binding`, {
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          signal,
        }).then(async response => {
          if (!response.ok) return setState({ phase: 'unavailable' });
          const binding = propertyWorkBinding(await response.json(), props.sessionId);
          if (!binding) return setState({ phase: 'unavailable' });
          setOwnerKind(binding.instructionId ? 'instruction' : 'property');
          setState({ phase: 'ready', binding });
        }).catch((error: unknown) => {
          if (!(error instanceof DOMException && error.name === 'AbortError')) setState({ phase: 'unavailable' });
        });
        return () => controller.abort();
      }, [props.sessionId, tab.signal]);

      React.useEffect(() => {
        if (state.phase !== 'ready') return;
        const lifecycle = new AbortController();
        let request: AbortController | undefined;
        const refresh = (eventSeq?: number) => {
          request?.abort();
          request = new AbortController();
          const signal = AbortSignal.any([lifecycle.signal, request.signal, tab.signal]);
          resultsAfterPresentation(async loadSignal => {
            const response = await fetch(`/property-results/${encodeURIComponent(props.sessionId)}`, {
              credentials: 'same-origin', headers: { accept: 'application/json' }, signal: loadSignal,
            });
            if (!response.ok) throw new Error('Pinned files could not be refreshed.');
            return propertyResultReferences(await response.json());
          }, eventSeq, signal).then(available => {
            if (signal.aborted) return;
            const selected = selectedResultRef.current;
            setResults(available);
            setSelectedResult(available.some(item => item.referenceId === selected)
              ? selected : available[0]?.referenceId ?? '');
          }).catch((error: unknown) => {
            if (!(error instanceof DOMException && error.name === 'AbortError')) {
              setShareStatus('New pinned files could not be refreshed. Reopen the property chat to try again.');
            }
          });
        };
        let initialPresentationObserved = false;
        const dispose = observePresentedResults(
          ctx.sessions as unknown as Parameters<typeof observePresentedResults>[0],
          props.sessionId,
          eventSeq => {
            initialPresentationObserved = true;
            refresh(eventSeq);
          },
        );
        if (!initialPresentationObserved) refresh();
        return () => {
          lifecycle.abort();
          request?.abort();
          dispose();
        };
      }, [props.sessionId, state.phase, tab.signal]);

      React.useEffect(() => {
        if (!fileReviewOpen) return;
        const controller = new AbortController();
        setPrivateFilesLoading(true);
        fetch('/property-files', {
          credentials: 'same-origin', headers: { accept: 'application/json' }, signal: controller.signal,
        }).then(async response => {
          if (!response.ok) throw new Error('Private files could not be loaded.');
          const files = privatePropertyFiles(await response.json());
          setPrivateFiles(files);
          setPrivateShareStatus(files.length ? '' : 'There are no generated private files available to review.');
          setPrivateShareError(false);
          setPrivateFilesLoading(false);
        }).catch((error: unknown) => {
          if (error instanceof DOMException && error.name === 'AbortError') return;
          setPrivateFiles([]);
          setPrivateShareStatus(error instanceof Error ? error.message : 'Private files could not be loaded.');
          setPrivateShareError(true);
          setPrivateFilesLoading(false);
        });
        return () => controller.abort();
      }, [fileReviewOpen]);

      if (state.phase === 'loading' || context === null) {
        return h('div', { className: 'dsh-property-work__state', role: 'status' }, 'Loading property work…');
      }
      if (state.phase === 'unavailable' || !state.binding || !context.organisationId) {
        return h('div', { className: 'dsh-property-work__state', role: 'status' },
          h('strong', null, 'Property work is unavailable'),
          h('span', null, 'Your private conversation remains available. Refresh after your property access is restored.'),
        );
      }
      const url = new URL('/office-panel', context.accountURL);
      url.searchParams.set('workspace', context.workspaceId);
      url.searchParams.set('organisation', context.organisationId);
      url.hash = propertyAccountDestination(context.organisationId, state.binding.propertyId, state.binding.instructionId ?? undefined);
      const chosen = results.find(item => item.referenceId === selectedResult);
      const chosenVerifiedPresentation = Boolean(chosen?.presentationVerified && chosen.attributed
        && chosen.propertyId === state.binding.propertyId
        && chosen.instructionId === state.binding.instructionId);
      const size = chosen ? chosen.bytes < 1024 * 1024
        ? `${Math.max(1, Math.round(chosen.bytes / 1024))} KB`
        : `${(chosen.bytes / (1024 * 1024)).toFixed(1)} MB` : '';
      const share = async () => {
        if (!chosen || !attributedPreviewOpened || !attributedConfirmed || sharing) return;
        const destinationId = ownerKind === 'instruction' ? state.binding!.instructionId : state.binding!.propertyId;
        if (!destinationId) return setShareStatus('Choose the property-wide destination.');
        setSharing(true);
        setShareStatus('Saving shared copy…');
        try {
          const response = await fetch(`/property-results/${encodeURIComponent(props.sessionId)}/${encodeURIComponent(chosen.referenceId)}/share`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(propertyResultShareRequest(
              state.binding!.propertyId, ownerKind, destinationId, classification, mediaKind,
              chosenVerifiedPresentation,
            )),
          });
          if (!response.ok) {
            const error = await response.json().catch(() => null) as { error?: unknown } | null;
            const message = typeof error?.error === 'string' ? error.error
              : error?.error && typeof error.error === 'object' && typeof (error.error as { message?: unknown }).message === 'string'
                ? (error.error as { message: string }).message : 'The shared copy could not be saved.';
            throw new Error(message);
          }
          const value = await response.json().catch(() => null) as {
            source?: {
              referenceId?: unknown; digest?: unknown; bytes?: unknown; artifactVersion?: unknown;
              propertyId?: unknown; instructionId?: unknown; provenance?: unknown;
            };
          } | null;
          const expectedProvenance = chosenVerifiedPresentation ? 'verified-presentation' : 'unverified';
          if (value?.source?.referenceId !== chosen.referenceId || value.source.digest !== chosen.digest
            || value.source.bytes !== chosen.bytes || value.source.artifactVersion !== chosen.artifactVersion
            || value.source.provenance !== expectedProvenance
            || chosenVerifiedPresentation && (value.source.propertyId !== state.binding!.propertyId
              || value.source.instructionId !== state.binding!.instructionId)) {
            throw new Error('The shared pinned file could not be verified.');
          }
          setShareStatus(chosenVerifiedPresentation
            ? `Saved ${chosen.filename} from its verified presentation.`
            : `Saved ${chosen.filename} as an unverified shared document.`);
          setAttributedConfirmed(false);
          setAttributedPreviewOpened(false);
        } catch (error) {
          setShareStatus(error instanceof Error ? error.message : 'The shared copy could not be saved.');
        } finally {
          setSharing(false);
        }
      };
      const chosenPrivateFile = privateFiles.find(file => file.artifactId === selectedPrivateFile);
      privatePreviewIdentityRef.current = chosenPrivateFile ? `${chosenPrivateFile.artifactId}:${chosenPrivateFile.artifactVersion}:${chosenPrivateFile.digest}` : '';
      const openFileReview = () => {
        setFileReviewOpen(true);
        setPrivateFiles([]);
        setSelectedPrivateFile('');
        setPrivateOwnerKind(state.binding?.instructionId ? 'instruction' : 'property');
        setPrivateClassification('generated_report');
        setPrivateMediaKind('other');
        setUnverifiedConfirmed(false);
        setPrivatePreviewOpened(false);
        setPrivateShareStatus('Loading private files…');
        setPrivateShareError(false);
      };
      const closeFileReview = () => {
        if (privateSharing) return;
        setFileReviewOpen(false);
        setSelectedPrivateFile('');
        setUnverifiedConfirmed(false);
        setPrivatePreviewOpened(false);
        setPrivateShareStatus('');
        setPrivateShareError(false);
      };
      const sharePrivateFile = async () => {
        if (!chosenPrivateFile || !state.binding || !privatePreviewOpened || !unverifiedConfirmed || privateSharing) return;
        const ownerId = privateOwnerKind === 'instruction' ? state.binding.instructionId : state.binding.propertyId;
        if (!ownerId) return;
        setPrivateSharing(true);
        setPrivateShareStatus('Saving the reviewed private file…');
        setPrivateShareError(false);
        try {
          const response = await fetch(`/property-files/${encodeURIComponent(chosenPrivateFile.artifactId)}/share`, {
            method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({
              artifactVersion: chosenPrivateFile.artifactVersion,
              digest: chosenPrivateFile.digest,
              bytes: chosenPrivateFile.bytes,
              propertyId: state.binding.propertyId,
              ownerKind: privateOwnerKind,
              ownerId,
              classification: privateClassification,
              ...(privateClassification === 'property_media' ? { mediaKind: privateMediaKind } : {}),
              confirmedExactPreview: true,
              confirmedUnverifiedOrigin: true,
            }),
          });
          if (!response.ok) {
            const error = await response.json().catch(() => null) as { error?: unknown } | null;
            const message = typeof error?.error === 'string' ? error.error
              : error?.error && typeof error.error === 'object' && typeof (error.error as { message?: unknown }).message === 'string'
                ? (error.error as { message: string }).message : 'The reviewed private file could not be shared.';
            throw new Error(message);
          }
          const value = await response.json().catch(() => null) as {
            source?: { artifactId?: unknown; digest?: unknown; bytes?: unknown; artifactVersion?: unknown; provenance?: unknown };
          } | null;
          if (value?.source?.artifactId !== chosenPrivateFile.artifactId || value.source.digest !== chosenPrivateFile.digest
            || value.source.bytes !== chosenPrivateFile.bytes || value.source.artifactVersion !== chosenPrivateFile.artifactVersion
            || value.source.provenance !== 'unverified') {
            throw new Error('The shared private file could not be verified.');
          }
          setPrivateShareStatus(`Saved ${chosenPrivateFile.filename} as an unverified shared document.`);
          setUnverifiedConfirmed(false);
          setPrivatePreviewOpened(false);
        } catch (error) {
          setPrivateShareStatus(error instanceof Error ? error.message : 'The reviewed private file could not be shared.');
          setPrivateShareError(true);
        } finally {
          setPrivateSharing(false);
        }
      };
      return h(React.Fragment, null,
        h('div', { className: 'dsh-property-work' },
          h('div', { className: 'dsh-property-results' },
            h('span', null, state.binding.bindingMode === 'manual' && state.binding.boundEventSeq > 0
              ? `Linked ${new Date(state.binding.boundAt).toLocaleDateString()}. Earlier messages were not property-scoped.`
              : results.length ? `${results.length} pinned private ${results.length === 1 ? 'file' : 'files'} · ${results.some(result => result.presentationVerified && result.attributed
                && result.propertyId === state.binding!.propertyId && result.instructionId === state.binding!.instructionId)
                ? 'verified and reviewable presentations' : 'unverified origin/presentation'}`
                : 'Private property chat · sharing always requires review'),
            h('div', { className: 'dsh-property-results__actions' },
              results.length > 0 && h('details', null,
                h('summary', null, 'Review pinned file'),
                h('div', { className: 'dsh-property-results__menu' },
                  h('label', null, 'Pinned private file',
                    h('select', {
                      value: selectedResult,
                      onChange: (event: Event) => {
                        setSelectedResult((event.currentTarget as HTMLSelectElement).value);
                        setAttributedPreviewOpened(false); setAttributedConfirmed(false); setShareStatus('');
                      },
                    }, ...results.map(result => h('option', { key: result.referenceId, value: result.referenceId }, `${result.filename} · ${result.bytes < 1024 * 1024 ? `${Math.max(1, Math.round(result.bytes / 1024))} KB` : `${(result.bytes / (1024 * 1024)).toFixed(1)} MB`} · ${result.presentationVerified && result.attributed
                      && result.propertyId === state.binding!.propertyId && result.instructionId === state.binding!.instructionId
                      ? 'presented in this chat' : 'unverified origin'}`))),
                  ),
                  chosen && h('a', {
                    className: 'dsh-property-file-review__preview',
                    href: propertyResultPreviewPath(props.sessionId, chosen.referenceId),
                    target: '_blank', rel: 'noopener noreferrer',
                    onClick: (event: MouseEvent) => {
                      if (!/\.(docx|xlsx|pptx|pdf)$/iu.test(chosen.filename)) { setAttributedPreviewOpened(true); setAttributedConfirmed(false); return; }
                      event.preventDefault(); setAttributedPreviewOpened(false); setAttributedConfirmed(false); setShareStatus('');
                      window.dispatchEvent(new CustomEvent('dsh-office:document-preview', { detail: {
                        source: { owner: 'workspace-result', sessionId: props.sessionId, referenceId: chosen.referenceId },
                        filename: chosen.filename, contentType: chosen.contentType,
                        downloadUrl: propertyResultPreviewPath(props.sessionId, chosen.referenceId),
                        onPageDisplayed: () => { if (selectedResultRef.current === chosen.referenceId) setAttributedPreviewOpened(true); },
                      } }));
                    },
                  }, `Open exact pinned file · ${size}`),
                  h('label', null, 'Shared destination',
                    h('select', {
                      value: ownerKind,
                      onChange: (event: Event) => {
                        setOwnerKind((event.currentTarget as HTMLSelectElement).value as 'instruction' | 'property');
                        setAttributedPreviewOpened(false); setAttributedConfirmed(false); setShareStatus('');
                      },
                    },
                      state.binding.instructionId && h('option', { value: 'instruction' }, 'Selected instruction'),
                      h('option', { value: 'property' }, 'Property-wide'),
                    ),
                  ),
                  h('label', null, 'Document type',
                    h('select', {
                      value: classification,
                      onChange: (event: Event) => {
                        setClassification((event.currentTarget as HTMLSelectElement).value as typeof classification);
                        setAttributedPreviewOpened(false); setAttributedConfirmed(false); setShareStatus('');
                      },
                    },
                      h('option', { value: 'generated_report' }, 'Generated report'),
                      h('option', { value: 'correspondence' }, 'Correspondence'),
                      h('option', { value: 'property_media' }, 'Property media'),
                    ),
                  ),
                  classification === 'property_media' && h('label', null, 'Media type',
                    h('select', {
                      value: mediaKind,
                      onChange: (event: Event) => {
                        setMediaKind((event.currentTarget as HTMLSelectElement).value as typeof mediaKind);
                        setAttributedPreviewOpened(false); setAttributedConfirmed(false); setShareStatus('');
                      },
                    },
                      h('option', { value: 'photo' }, 'Photo'),
                      h('option', { value: 'floor_plan' }, 'Floor plan'),
                      h('option', { value: 'map' }, 'Map'),
                      h('option', { value: 'other' }, 'Other media'),
                    ),
                  ),
                  h('label', { className: 'dsh-property-file-review__warning' },
                    h('input', {
                      type: 'checkbox', checked: attributedConfirmed, disabled: !attributedPreviewOpened,
                      onChange: (event: Event) => setAttributedConfirmed((event.currentTarget as HTMLInputElement).checked),
                    }),
                    h('span', null, chosenVerifiedPresentation
                      ? 'These exact bytes were presented in this chat. I’ve reviewed the file preview and chosen the correct shared destination.'
                      : 'Unverified origin/presentation: Office can verify these exact pinned bytes, but cannot prove this exact file was presented by the assistant for this property. I’ve reviewed the file preview and chosen the correct shared destination.'),
                  ),
                  h('div', { className: 'dsh-property-results__status', role: 'status' }, shareStatus),
                  h('button', { type: 'button', disabled: !chosen || !attributedPreviewOpened || !attributedConfirmed || sharing, onClick: () => share().catch(() => undefined) }, sharing ? 'Saving…' : chosenVerifiedPresentation ? 'Save shared copy' : 'Save unverified shared copy'),
                ),
              ),
              h('button', { type: 'button', className: 'dsh-property-results__other', onClick: openFileReview }, 'Choose another private file'),
            ),
          ),
          h('iframe', {
            className: 'dsh-property-work__frame',
            title: 'Property work',
            src: url.href,
            ...(context.estateAgents?.voiceEnabled ? { allow: 'microphone' } : {}),
          }),
        ),
        h(Modal, {
          open: fileReviewOpen && tab.visible,
          title: 'Review a private file',
          closeLabel: 'Close private file review',
          contentClassName: 'dsh-property-file-review',
          onClose: closeFileReview,
        },
          h('p', null, 'Choose a file deliberately. These files are private and are not automatically part of the property record.'),
          h('label', null, 'Private file',
            h('select', {
              value: selectedPrivateFile, disabled: privateFilesLoading || privateSharing,
              onChange: (event: Event) => {
                setSelectedPrivateFile((event.currentTarget as HTMLSelectElement).value);
                setPrivatePreviewOpened(false); setUnverifiedConfirmed(false); setPrivateShareStatus(''); setPrivateShareError(false);
              },
            },
              h('option', { value: '' }, privateFilesLoading ? 'Loading private files…' : 'Choose a private file…'),
              ...privateFiles.map(file => h('option', { key: file.artifactId, value: file.artifactId }, `${file.filename} · ${file.bytes < 1024 * 1024 ? `${Math.max(1, Math.round(file.bytes / 1024))} KB` : `${(file.bytes / (1024 * 1024)).toFixed(1)} MB`}`)),
            ),
          ),
          chosenPrivateFile && h('a', {
            className: 'dsh-property-file-review__preview',
            href: privatePropertyFilePreviewPath(chosenPrivateFile),
            target: '_blank', rel: 'noopener noreferrer',
            onClick: (event: MouseEvent) => {
              if (!/\.(docx|xlsx|pptx|pdf)$/iu.test(chosenPrivateFile.filename)) { setPrivatePreviewOpened(true); setUnverifiedConfirmed(false); return; }
              event.preventDefault(); setPrivatePreviewOpened(false); setUnverifiedConfirmed(false); setPrivateShareStatus(''); setPrivateShareError(false);
              window.dispatchEvent(new CustomEvent('dsh-office:document-preview', { detail: {
                source: { owner: 'workspace-file', artifactId: chosenPrivateFile.artifactId, artifactVersion: chosenPrivateFile.artifactVersion, digest: chosenPrivateFile.digest, bytes: chosenPrivateFile.bytes },
                filename: chosenPrivateFile.filename, contentType: chosenPrivateFile.contentType,
                downloadUrl: privatePropertyFilePreviewPath(chosenPrivateFile),
                onPageDisplayed: () => { if (privatePreviewIdentityRef.current === `${chosenPrivateFile.artifactId}:${chosenPrivateFile.artifactVersion}:${chosenPrivateFile.digest}`) setPrivatePreviewOpened(true); },
              } }));
            },
          }, 'Open exact private file'),
          h('label', null, 'Shared destination',
            h('select', {
              value: privateOwnerKind, disabled: privateSharing,
              onChange: (event: Event) => {
                setPrivateOwnerKind((event.currentTarget as HTMLSelectElement).value as 'instruction' | 'property');
                setPrivatePreviewOpened(false); setUnverifiedConfirmed(false); setPrivateShareStatus(''); setPrivateShareError(false);
              },
            },
              state.binding.instructionId && h('option', { value: 'instruction' }, 'Selected instruction'),
              h('option', { value: 'property' }, 'Property-wide'),
            ),
          ),
          h('label', null, 'Document type',
            h('select', {
              value: privateClassification, disabled: privateSharing,
              onChange: (event: Event) => {
                setPrivateClassification((event.currentTarget as HTMLSelectElement).value as typeof privateClassification);
                setPrivatePreviewOpened(false); setUnverifiedConfirmed(false); setPrivateShareStatus(''); setPrivateShareError(false);
              },
            },
              h('option', { value: 'generated_report' }, 'Generated report'),
              h('option', { value: 'correspondence' }, 'Correspondence'),
              h('option', { value: 'property_media' }, 'Property media'),
            ),
          ),
          privateClassification === 'property_media' && h('label', null, 'Media type',
            h('select', {
              value: privateMediaKind, disabled: privateSharing,
              onChange: (event: Event) => {
                setPrivateMediaKind((event.currentTarget as HTMLSelectElement).value as typeof privateMediaKind);
                setPrivatePreviewOpened(false); setUnverifiedConfirmed(false); setPrivateShareStatus(''); setPrivateShareError(false);
              },
            },
              h('option', { value: 'photo' }, 'Photo'),
              h('option', { value: 'floor_plan' }, 'Floor plan'),
              h('option', { value: 'map' }, 'Map'),
              h('option', { value: 'other' }, 'Other media'),
            ),
          ),
          h('label', { className: 'dsh-property-file-review__warning' },
            h('input', {
              type: 'checkbox', checked: unverifiedConfirmed, disabled: !chosenPrivateFile || !privatePreviewOpened || privateSharing,
              onChange: (event: Event) => setUnverifiedConfirmed((event.currentTarget as HTMLInputElement).checked),
            }),
            h('span', null, 'Unverified origin/presentation: Office can verify these exact file bytes, but not which property produced or presented them. I’ve reviewed the file preview and chosen the correct shared destination.'),
          ),
          h('p', {
            className: 'dsh-property-file-review__status', role: privateShareError ? 'alert' : 'status',
            ...(privateShareError ? { 'data-error': true } : {}),
          }, privateShareStatus),
          h('div', { className: 'dsh-property-file-review__actions' },
            h('button', { type: 'button', disabled: privateSharing, onClick: closeFileReview }, 'Cancel'),
            h('button', {
              type: 'button', disabled: !chosenPrivateFile || !privatePreviewOpened || !unverifiedConfirmed || privateSharing || privateFilesLoading,
              onClick: () => sharePrivateFile().catch(() => undefined),
            }, privateSharing ? 'Saving…' : 'Save unverified shared copy'),
          ),
        ),
      );
      };
    }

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
        frontend.mountOfficeViews(ctx, contextStore, frontend.style);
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
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register(
          { name: 'sidebar.footer.action', id: 'office-todo-add' },
          () => h('button', { type: 'button', className: 'dsh-todo-global-trigger', onClick: () => { window.dispatchEvent(new Event('dsh-office:open-todo-capture')); } }, 'Add to-do'),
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
                if ([401, 403, 409].includes(response.status)) location.reload();
                return;
              }
              const value = await response.json() as Partial<OfficeContext>;
              if (typeof value.accountURL !== 'string' || typeof value.workspaceId !== 'string'
                || !isAppearance(value.theme?.appearance)) return;
              if (officeContext && (officeContext.workspaceId !== value.workspaceId
                || officeContext.userId !== value.userId
                || officeContext.organisationId !== value.organisationId)) {
                location.reload();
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
            }, PropertiesIcon));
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
