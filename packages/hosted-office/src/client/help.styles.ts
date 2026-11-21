export const OFFICE_HELP_CSS = `
.dsh-help-card,.dsh-help-panel {
  --help-accent:var(--office-accent,var(--dsw-alias-state-business-primary));
  box-sizing:border-box;
  color:var(--dsw-alias-label-primary);
  font:14px/1.45 var(--dsh-font-family-text,system-ui);
}

.dsh-help-card *,.dsh-help-panel * {
  box-sizing:border-box;
}

.dsh-help-card {
  width:min(760px,100%);
  margin:10px 0;
  padding:18px;
  border:1px solid var(--dsw-alias-border-l3);
  border-radius:14px;
  background:var(--dsw-alias-bg-layer-1);
}

.dsh-help-card button,.dsh-help-panel button,.dsh-help-panel input {
  font:inherit;
}

.dsh-help-card.dsh-help-index {
  padding:0;
  border:0;
  border-radius:0;
  background:none;
}

.dsh-help-index h2 {
  margin:0 0 10px;
  font-size:27px;
  line-height:1.15;
  font-weight:680;
  letter-spacing:-.035em;
}

.dsh-help-index__list {
  margin:0;
  padding:0;
  list-style:none;
}

.dsh-help-index__list li + li {
  border-top:1px solid var(--dsw-alias-border-l3);
}

.dsh-help-index__link {
  display:grid;
  grid-template-columns:20px minmax(0,1fr) 16px;
  align-items:center;
  gap:12px;
  min-height:54px;
  padding:8px 4px;
  border-radius:8px;
  color:inherit;
  text-decoration:none;
  font-size:15px;
  line-height:1.35;
  font-weight:600;
}

.dsh-help-index__icon {
  color:var(--help-accent);
}

.dsh-help-index__chevron {
  width:16px;
  height:16px;
  color:var(--dsw-alias-label-secondary);
}

.dsh-help-workspace-title,.dsh-help-new-chat {
  display:none;
}

.dsh-help-eyebrow {
  margin:0 0 5px!important;
  color:var(--help-accent)!important;
  font-size:11px!important;
  font-weight:750!important;
  letter-spacing:.07em;
  text-transform:uppercase;
}

.dsh-help-guide__header {
  display:flex;
  align-items:flex-start;
  justify-content:space-between;
  gap:20px;
}

.dsh-help-guide__header h2 {
  margin:0;
  font-size:20px;
  line-height:1.2;
  letter-spacing:-.02em;
}

.dsh-help-guide__header p {
  max-width:610px;
  margin:7px 0 0;
  color:var(--dsw-alias-label-secondary);
}

.dsh-help-requirement {
  flex:none;
  max-width:220px!important;
  margin:0!important;
  padding:7px 10px;
  border-radius:7px;
  background:color-mix(in srgb,var(--help-accent) 9%,transparent);
  color:var(--dsw-alias-label-primary)!important;
  font-size:12px;
}

.dsh-help-layout {
  display:flex;
  align-items:center;
  gap:4px;
  margin:17px 0 16px;
  padding:0;
  border:0;
}

.dsh-help-layout legend {
  float:left;
  margin-right:8px;
  color:var(--dsw-alias-label-secondary);
  font-size:12px;
}

.dsh-help-layout__option {
  min-height:36px;
  padding:6px 10px;
  border:0;
  border-radius:7px;
  background:transparent;
  color:var(--dsw-alias-label-secondary);
  cursor:pointer;
}

.dsh-help-layout__option[aria-pressed=true] {
  background:color-mix(in srgb,var(--help-accent) 12%,transparent);
  color:var(--help-accent);
  font-weight:700;
}

.dsh-help-flow {
  display:flex;
  align-items:stretch;
  min-width:0;
  margin:0 0 18px;
  overflow-x:auto;
  padding:2px;
  scroll-snap-type:x proximity;
  scrollbar-width:thin;
}

.dsh-help-flow__line {
  flex:0 0 14px;
  align-self:center;
  height:1px;
  background:var(--dsw-alias-border-l2);
}

.dsh-help-flow__step {
  display:flex;
  flex:1 0 112px;
  align-items:center;
  gap:7px;
  min-width:0;
  min-height:48px;
  padding:6px 8px;
  border:0;
  border-radius:8px;
  background:transparent;
  color:var(--dsw-alias-label-secondary);
  font-size:12px;
  line-height:15px;
  text-align:left;
  white-space:normal;
  cursor:pointer;
  scroll-snap-align:start;
}

.dsh-help-flow__step>span {
  display:grid;
  place-items:center;
  flex:none;
  width:22px;
  height:22px;
  border:1px solid var(--dsw-alias-border-l2);
  border-radius:50%;
  font-size:11px;
}

.dsh-help-flow__step[aria-current=step] {
  background:var(--dsw-alias-interactive-bg-hover);
  color:var(--dsw-alias-label-primary);
  font-weight:650;
}

.dsh-help-flow__step[aria-current=step]>span {
  border-color:var(--help-accent);
  background:var(--help-accent);
  color:var(--accent-label,#fff);
}

.dsh-help-guide__workspace {
  display:grid;
  grid-template-columns:minmax(270px,1.15fr) minmax(230px,.85fr);
  gap:22px;
  align-items:center;
}

.dsh-help-screen {
  position:relative;
  box-sizing:border-box;
  width:100%;
  margin:auto;
  border:1px solid var(--dsw-alias-border-l2);
  border-radius:12px;
  background:var(--dsw-alias-bg-base);
  box-shadow:0 10px 30px rgb(0 0 0/.08);
  overflow:hidden;
  transition:max-width .18s ease,aspect-ratio .18s ease;
}

.dsh-help-screen--desktop {
  max-width:560px;
  aspect-ratio:16/10;
}

.dsh-help-screen--tablet {
  max-width:390px;
  aspect-ratio:4/5;
}

.dsh-help-screen--phone {
  max-width:220px;
  aspect-ratio:9/16;
  border-radius:20px;
}

.dsh-help-screen__image {
  display:block;
  width:100%;
  height:100%;
  object-fit:contain;
  background:var(--dsw-alias-bg-base);
}

.dsh-help-screen__placeholder-label {
  position:absolute;
  z-index:2;
  top:31px;
  right:9px;
  padding:3px 6px;
  border-radius:4px;
  background:var(--dsw-alias-bg-layer-1);
  color:var(--dsw-alias-label-tertiary);
  font-size:8px;
  font-weight:700;
  letter-spacing:.04em;
  text-transform:uppercase;
}

.dsh-help-screen__chrome {
  display:flex;
  gap:4px;
  height:24px;
  padding:9px 10px;
  border-bottom:1px solid var(--dsw-alias-border-l3);
}

.dsh-help-screen__chrome span {
  width:5px;
  height:5px;
  border-radius:50%;
  background:var(--dsw-alias-border-l2);
}

.dsh-help-screen__shell {
  display:grid;
  grid-template-columns:26% 1fr;
  height:calc(100% - 24px);
}

.dsh-help-screen--phone .dsh-help-screen__shell {
  grid-template-columns:1fr;
  grid-template-rows:1fr 34px;
}

.dsh-help-screen__rail {
  display:grid;
  align-content:start;
  gap:10px;
  padding:14px 10px;
  border-right:1px solid var(--dsw-alias-border-l3);
  background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 94%,var(--help-accent));
}

.dsh-help-screen--phone .dsh-help-screen__rail {
  grid-row:2;
  display:flex;
  align-items:center;
  justify-content:space-around;
  padding:7px;
  border-top:1px solid var(--dsw-alias-border-l3);
  border-right:0;
}

.dsh-help-screen__rail span {
  font-size:8px;
  font-weight:800;
}

.dsh-help-screen__rail i {
  height:6px;
  border-radius:4px;
  background:var(--dsw-alias-border-l3);
}

.dsh-help-screen--phone .dsh-help-screen__rail i {
  width:18px;
}

.dsh-help-screen__page {
  position:relative;
  display:grid;
  align-content:start;
  gap:8px;
  padding:9%;
}

.dsh-help-screen__page small {
  color:var(--dsw-alias-label-tertiary);
  font-size:8px;
}

.dsh-help-screen__page b {
  font-size:clamp(9px,1.4vw,15px);
}

.dsh-help-screen__lines {
  display:grid;
  gap:5px;
}

.dsh-help-screen__lines i {
  height:5px;
  border-radius:3px;
  background:var(--dsw-alias-border-l3);
}

.dsh-help-screen__lines i:last-child {
  width:67%;
}

.dsh-help-screen__target {
  position:absolute;
  right:8%;
  bottom:10%;
  left:8%;
  display:grid;
  place-items:center;
  min-height:24%;
  padding:8px;
  border:2px solid var(--help-accent);
  border-radius:8px;
  background:color-mix(in srgb,var(--help-accent) 9%,var(--dsw-alias-bg-layer-1));
  color:var(--dsw-alias-label-primary);
  font-size:clamp(8px,1vw,12px);
  font-weight:700;
  text-align:center;
  box-shadow:0 0 0 3px color-mix(in srgb,var(--help-accent) 13%,transparent);
}

.dsh-help-step__count {
  margin:0 0 6px;
  color:var(--dsw-alias-label-tertiary);
  font-size:11px;
  font-weight:650;
}

.dsh-help-step h3 {
  margin:0;
  font-size:18px;
  line-height:1.25;
}

.dsh-help-step>p:not(.dsh-help-step__count) {
  margin:8px 0 0;
  color:var(--dsw-alias-label-secondary);
}

.dsh-help-step__instruction {
  padding-left:11px;
  border-left:2px solid var(--help-accent);
}

.dsh-help-step__actions {
  display:flex;
  flex-wrap:wrap;
  gap:7px;
  margin-top:15px;
}

.dsh-help-step__actions button,.dsh-help-open {
  display:inline-flex;
  align-items:center;
  justify-content:center;
  min-height:40px;
  padding:8px 11px;
  border:1px solid var(--dsw-alias-border-l2);
  border-radius:8px;
  background:var(--dsw-alias-bg-base);
  color:var(--dsw-alias-label-primary);
  font-weight:650;
  text-decoration:none;
  cursor:pointer;
}

.dsh-help-step__actions .dsh-help-primary {
  border-color:transparent;
  background:var(--help-accent);
  color:var(--accent-label,#fff);
}

.dsh-help-error {
  color:var(--dsw-alias-state-error-primary,#b42318)!important;
  font-size:12px;
}

.dsh-help-steps-list {
  margin-top:18px;
  border-top:1px solid var(--dsw-alias-border-l3);
}

.dsh-help-steps-list summary {
  min-height:44px;
  padding:12px 0;
  color:var(--dsw-alias-label-secondary);
  font-weight:650;
  cursor:pointer;
}

.dsh-help-steps-list ol {
  display:grid;
  gap:12px;
  margin:0;
  padding:0 0 6px 23px;
}

.dsh-help-steps-list p {
  margin:3px 0 0;
  color:var(--dsw-alias-label-secondary);
}

.dsh-help-video {
  display:grid;
  grid-template-columns:160px 1fr;
  gap:15px;
  align-items:center;
  margin-top:18px;
  padding-top:18px;
  border-top:1px solid var(--dsw-alias-border-l3);
}

.dsh-help-video__frame,.dsh-help-video__media {
  display:grid;
  place-items:center;
  width:100%;
  aspect-ratio:16/9;
  border:1px dashed var(--dsw-alias-border-l2);
  border-radius:8px;
  background:linear-gradient(135deg,var(--dsw-alias-bg-base),var(--dsw-alias-interactive-bg-hover));
  color:var(--dsw-alias-label-tertiary);
  font-size:11px;
  font-weight:700;
}

.dsh-help-video__media {
  border-style:solid;
  background:#000;
}

.dsh-help-video h3 {
  margin:0;
  font-size:14px;
}

.dsh-help-video p:not(.dsh-help-eyebrow) {
  margin:4px 0 0;
  color:var(--dsw-alias-label-secondary);
  font-size:12px;
}

.dsh-help-open {
  margin-top:16px;
  width:100%;
}

.dsh-help-panel {
  position:fixed;
  inset:0 0 0 auto;
  width:min(1120px,calc(100vw - 48px));
  height:100dvh;
  max-width:none;
  max-height:none;
  margin:0;
  padding:0;
  border:0;
  border-left:1px solid var(--dsw-alias-border-l3);
  background:var(--dsw-alias-bg-layer-1);
  box-shadow:-18px 0 55px rgb(0 0 0/.22);
}

.dsh-help-panel[open] {
  display:grid;
  grid-template-rows:auto minmax(0,1fr);
}

.dsh-help-panel::backdrop {
  background:rgb(0 0 0/.42);
}

.dsh-help-panel__header {
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:20px;
  padding:19px 24px;
  border-bottom:1px solid var(--dsw-alias-border-l3);
}

.dsh-help-panel__header h1 {
  margin:0;
  font-size:22px;
  line-height:1.2;
}

.dsh-help-close {
  min-height:44px;
  padding:8px 13px;
  border:0;
  border-radius:8px;
  background:transparent;
  color:var(--dsw-alias-label-secondary);
  cursor:pointer;
}

.dsh-help-panel__body {
  display:grid;
  grid-template-columns:290px minmax(0,1fr);
  min-height:0;
}

.dsh-help-library {
  padding:18px 12px;
  border-right:1px solid var(--dsw-alias-border-l3);
  overflow:auto;
}

.dsh-help-search {
  display:grid;
  gap:6px;
  padding:0 6px 15px;
  color:var(--dsw-alias-label-secondary);
  font-size:12px;
  font-weight:650;
}

.dsh-help-search input {
  width:100%;
  min-height:44px;
  padding:9px 11px;
  border:1px solid var(--dsw-alias-border-l2);
  border-radius:9px;
  background:var(--dsw-alias-bg-base);
  color:var(--dsw-alias-label-primary);
}

.dsh-help-library nav {
  display:grid;
  gap:4px;
}

.dsh-help-library nav button {
  display:grid;
  gap:3px;
  width:100%;
  min-height:64px;
  padding:10px;
  border:0;
  border-radius:9px;
  background:transparent;
  color:var(--dsw-alias-label-primary);
  text-align:left;
  cursor:pointer;
}

.dsh-help-library nav button:hover,.dsh-help-library nav button[aria-current=page] {
  background:var(--dsw-alias-interactive-bg-hover);
}

.dsh-help-library nav strong {
  font-size:13px;
}

.dsh-help-library nav span {
  display:-webkit-box;
  overflow:hidden;
  color:var(--dsw-alias-label-secondary);
  font-size:11px;
  line-height:16px;
  -webkit-box-orient:vertical;
  -webkit-line-clamp:2;
}

.dsh-help-panel__content {
  padding:26px 30px 48px;
  overflow:auto;
}

.dsh-help-panel .dsh-help-guide__eyebrow {
  display:none;
}

.dsh-help-empty {
  margin:12px;
  color:var(--dsw-alias-label-secondary);
}

.dsh-help-card button:focus-visible,.dsh-help-card a:focus-visible,.dsh-help-panel button:focus-visible,.dsh-help-panel input:focus-visible,.dsh-help-panel summary:focus-visible {
  outline:2px solid var(--dsw-focus-ring-color);
  outline-offset:2px;
}

@media(hover:hover) {
  .dsh-help-flow__step:hover,.dsh-help-layout__option:hover,.dsh-help-step__actions button:hover,.dsh-help-open:hover,.dsh-help-close:hover,.dsh-help-index__link:hover {
    background:var(--dsw-alias-interactive-bg-hover);
  }
}

@media(max-width:767px) {
  [data-dsh-help-redundant-reply],
  [data-dsh-help-run-summary]:not(:has([data-turn-process][aria-expanded="true"])),
  [data-dsh-help-catalogue-tail] > :last-child:not([data-help-index],:has([data-help-index])) {
    display:none;
  }

  /* The native header keeps the conversation actions reachable in one row. */
  html:has(.dsh-mobile-shell[data-office-chat-active]):has([data-center-col] [data-help-index]:not([hidden] *)) .dsh-mobile-topbar {
    display:none;
  }
  html:has(.dsh-mobile-shell[data-office-chat-active]) [data-center-col]:has([data-help-index]:not([hidden] *)) {
    padding-top:0;
  }
  html:has(.dsh-mobile-shell[data-office-chat-active]) [data-center-col]:has([data-help-index]:not([hidden] *)) header:has(> [data-conversation-header-leading]) {
    min-height:var(--dsh-frame-header-inset);
    padding:var(--dsh-mobile-safe-top) 12px 0 18px;
  }
  html:has(.dsh-mobile-shell[data-office-chat-active]) [data-center-col]:has([data-help-index]:not([hidden] *)) div:has(> nav):has(.dsh-help-workspace-title) {
    margin:0;
    padding:0;
    mask-image:none;
  }
  html:has(.dsh-mobile-shell[data-office-chat-active]) [data-center-col]:has([data-help-index]:not([hidden] *)) div:has(> nav):has(.dsh-help-workspace-title) > nav {
    display:none;
  }
  html:has(.dsh-mobile-shell[data-office-chat-active]) [data-center-col]:has([data-help-index]:not([hidden] *)) div:has(> nav):has(.dsh-help-workspace-title) + div {
    gap:4px;
    margin-inline-start:6px;
  }
  html:has(.dsh-mobile-shell[data-office-chat-active]) [data-center-col]:has([data-help-index]:not([hidden] *)) .dsh-help-workspace-title {
    display:block;
    margin:0;
    color:var(--dsw-alias-label-primary);
    font-size:15px;
    font-weight:680;
  }
  html:has(.dsh-mobile-shell[data-office-chat-active]) [data-center-col]:has([data-help-index]:not([hidden] *)) [data-conversation-header-corner] {
    margin:0;
  }
  html:has(.dsh-mobile-shell[data-office-chat-active]) [data-center-col]:has([data-help-index]:not([hidden] *)) .dsh-help-new-chat {
    display:block;
    margin:0;
    min-height:44px;
    padding:0 9px;
    border:0;
    border-radius:8px;
    background:transparent;
    color:var(--office-accent,var(--dsw-alias-state-business-primary));
    font:650 13px/1 var(--dsh-font-family-text,system-ui);
    white-space:nowrap;
  }
  html:has(.dsh-mobile-shell[data-office-chat-active]) [data-center-col]:has([data-help-index]:not([hidden] *)) .dsh-help-new-chat:is(:hover,:focus-visible) {
    background:var(--dsw-alias-interactive-bg-hover);
  }

  /* The editor and its normal control row share a track when the draft is empty. */
  [data-conversation-content]:has([data-help-index]) [data-composer-card]:has(> [data-input-scroll] [data-composer-placeholder]) {
    --help-composer-trailing:50px;
    position:relative;
    display:grid;
    align-items:center;
    min-height:52px;
    border:1px solid var(--dsw-alias-border-l3);
    border-radius:14px;
    box-shadow:none;
  }
  [data-conversation-content]:has([data-help-index]) [data-composer-card]:has(> [data-input-scroll] [data-composer-placeholder]):has(.dsh-composer-mic) {
    --help-composer-trailing:96px;
  }
  [data-conversation-content]:has([data-help-index]) [data-composer-card]:has(> [data-input-scroll] [data-composer-placeholder]) > [data-input-scroll] {
    z-index:1;
    grid-area:1/1;
    margin:0 var(--help-composer-trailing) 0 48px;
  }
  [data-conversation-content]:has([data-help-index]) [data-composer-card]:has(> [data-input-scroll] [data-composer-placeholder]) > [data-input-scroll] + div {
    grid-area:1/1;
    gap:4px;
    padding:3px;
    pointer-events:none;
  }
  [data-conversation-content]:has([data-help-index]) [data-composer-card]:has(> [data-input-scroll] [data-composer-placeholder]) > [data-input-scroll] + div > div {
    gap:2px;
    pointer-events:auto;
  }
  [data-conversation-content]:has([data-help-index]) [data-composer-card]:has(> [data-input-scroll] [data-composer-placeholder]) > [data-input-scroll] + div > div > button {
    min-width:44px;
    min-height:44px;
    border-radius:10px;
    transform:none;
  }
  [data-conversation-content]:has([data-help-index]) [data-composer-card] :is([data-composer-input],[data-composer-placeholder]) {
    padding-inline-start:4px;
  }
  [data-conversation-content]:has([data-help-index]) [data-composer-placeholder] {
    inset-inline-start:0;
    font-size:0;
  }
  [data-conversation-content]:has([data-help-index]) [data-composer-placeholder]::before {
    content:"Message DSH…";
    font-size:15px;
  }
  [data-conversation-content]:has([data-help-index]) [data-composer-dock] {
    min-height:0;
    padding-top:0;
  }

  .dsh-help-panel {
    inset:0;
    width:100vw;
    height:100dvh;
    border:0;
  }
  .dsh-help-panel__header {
    padding:calc(8px + env(safe-area-inset-top,0px)) 16px 8px;
  }
  .dsh-help-panel__body {
    display:block;
    overflow:auto;
  }
  .dsh-help-library {
    padding:9px 10px;
    border-right:0;
    border-bottom:1px solid var(--dsw-alias-border-l3);
    overflow:visible;
  }
  .dsh-help-search {
    padding:0 2px 8px;
  }
  .dsh-help-library nav {
    display:flex;
    gap:5px;
    overflow-x:auto;
    padding-bottom:2px;
    scroll-snap-type:x proximity;
  }
  .dsh-help-library nav button {
    flex:0 0 220px;
    min-height:52px;
    padding:8px;
    scroll-snap-align:start;
  }
  .dsh-help-library nav span {
    -webkit-line-clamp:1;
  }
  .dsh-help-panel__content {
    padding:16px 16px calc(30px + env(safe-area-inset-bottom,0px));
    overflow:visible;
  }
  .dsh-help-guide__header {
    display:block;
  }
  .dsh-help-requirement {
    margin-top:10px!important;
  }
  .dsh-help-layout {
    display:grid;
    grid-template-columns:repeat(4,1fr);
    gap:3px;
  }
  .dsh-help-layout legend {
    grid-column:1/-1;
    float:none;
    margin:0 0 3px;
  }
  .dsh-help-layout__option {
    padding:5px 3px;
  }
  .dsh-help-guide__workspace {
    grid-template-columns:1fr;
    gap:18px;
  }
  .dsh-help-video {
    grid-template-columns:1fr;
  }
  .dsh-help-flow__step {
    flex:0 0 126px;
    min-width:126px;
    padding:6px 7px;
    font-size:11px;
  }
  .dsh-help-card {
    padding:14px;
    border-radius:12px;
  }
  .dsh-help-step__actions button {
    flex:1 1 auto;
    min-height:44px;
  }
}

@media(max-width:360px) {
  .dsh-help-index__link {
    min-height:49px;
    padding-block:6px;
  }
}

@media(prefers-reduced-motion:reduce) {
  .dsh-help-screen {
    transition:none;
  }
}

@media (max-width: 767px) {
  .dsh-help-card .dsh-help-guide__workspace {
    grid-template-columns: minmax(80px, .8fr) minmax(0, 1.2fr);
    align-items: start;
    gap: 12px;
  }
  .dsh-help-card .dsh-help-screen {
    margin: 0 auto;
  }
  .dsh-help-card .dsh-help-screen--phone {
    max-width: 124px;
  }
  .dsh-help-card .dsh-help-video {
    grid-template-columns: 84px minmax(0, 1fr);
    gap: 10px;
  }
}
`;
