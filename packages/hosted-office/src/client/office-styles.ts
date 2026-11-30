import { VOICE_COMPOSER_CSS } from './composer-voice.js';
import { LIVE_VOICE_CSS } from './live-voice.js';

export const OFFICE_CSS = `
${VOICE_COMPOSER_CSS}
${LIVE_VOICE_CSS}
.dsh-todo-global{border:1px solid var(--dsw-alias-border-l3);border-radius:12px;padding:24px;width:min(430px,calc(100vw - 32px));box-sizing:border-box;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:14px/1.5 var(--dsh-font-family-text,system-ui)}
.dsh-todo-global::backdrop{background:rgb(0 0 0 / .48)}.dsh-todo-global h2{margin:0 0 16px;font-size:20px}.dsh-todo-global label{display:grid;gap:6px}.dsh-todo-global input{box-sizing:border-box;width:100%;min-height:44px;padding:8px;border:1px solid var(--dsw-alias-border-l3);border-radius:8px;background:transparent;color:inherit;font:inherit}.dsh-todo-global__actions{display:flex;justify-content:flex-end;gap:8px;margin-top:20px}.dsh-todo-global button{min-height:44px;padding:0 14px;border:1px solid var(--dsw-alias-border-l3);border-radius:8px;background:var(--dsw-alias-button-elevated-fill);color:inherit;font:inherit;cursor:pointer}.dsh-todo-global__actions button:first-child{border-color:transparent;background:transparent}.dsh-todo-global__actions button:last-child{border-color:transparent;background:var(--office-accent,var(--dsw-alias-state-business-primary));color:var(--accent-label,#fff);font-weight:650}.dsh-todo-global button:disabled{cursor:default;opacity:.55}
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
.dsh-office-sidebar-action{
  box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:7px;
  min-height:44px;padding:0 9px;border:0;border-radius:var(--dsw-radius-md,8px);background:transparent;
  color:var(--dsw-alias-label-secondary);font:550 13px/18px var(--dsh-font-family-text,system-ui);
  white-space:nowrap;cursor:pointer;
}
.dsh-office-sidebar-action[title]{width:36px;padding:0}
.dsh-office-sidebar-action:hover,.dsh-office-sidebar-action:active{
  background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)
}
.dsh-office-sidebar-action:focus-visible{outline:2px solid var(--dsw-focus-ring-color);outline-offset:-2px}
@media (min-width:768px) and (pointer:fine){.dsh-office-sidebar-action{min-height:34px}}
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

