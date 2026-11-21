import {
  assertNativeScheduleViewFacade,
  assertScheduleViewContract,
  type NativeScheduleViewFacade,
  type ScheduleRecord,
  type ScheduleViewComponent,
  type ScheduleViewContract,
  type ScheduleViewProps,
} from './schedule-view-contract.js';

type StateUpdate<T> = T | ((current: T) => T);
type StateSetter<T> = (value: StateUpdate<T>) => void;

interface ReactPageApi {
  createElement(
    type: unknown,
    props?: Readonly<Record<string, unknown>> | null,
    ...children: readonly unknown[]
  ): unknown;
  useEffect(effect: () => void | (() => void), dependencies: readonly unknown[]): void;
  useMemo<T>(factory: () => T, dependencies: readonly unknown[]): T;
  useRef<T>(initial: T): { current: T };
  useState<T>(initial: T | (() => T)): readonly [T, StateSetter<T>];
}

interface FocusTarget {
  readonly isConnected?: boolean;
  focus(options?: Readonly<{ preventScroll?: boolean }>): void;
}

interface InputChangeEvent {
  readonly currentTarget: { readonly value: string };
}

interface ButtonEvent {
  readonly currentTarget: FocusTarget;
}

interface KeyEvent {
  readonly key: string;
  readonly defaultPrevented: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

interface DialogKeyEvent extends KeyEvent {
  readonly currentTarget: {
    querySelectorAll(selector: string): ArrayLike<FocusTarget>;
  };
  readonly shiftKey: boolean;
  readonly target: unknown;
}

interface MarkerElement {
  readonly textContent?: string | null;
  getAttribute(name: string): string | null;
  querySelector(selector: string): MarkerElement | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

interface GuidedInputElement extends FocusTarget {
  readonly value?: string;
}

interface GuidedEditorElement {
  querySelectorAll(selector: string): ArrayLike<GuidedInputElement>;
}

interface BrowserDocument {
  readonly body: unknown;
  querySelectorAll(selector: string): ArrayLike<MarkerElement>;
}

interface BrowserMutationObserver {
  observe(target: unknown, options: Readonly<{ childList: boolean; subtree: boolean }>): void;
  disconnect(): void;
}

interface ScheduleBrowserRuntime {
  readonly document?: BrowserDocument;
  readonly MutationObserver?: new (listener: () => void) => BrowserMutationObserver;
}

export type ScheduleStatusFilter = ScheduleRecord['status'] | 'all';

export function filterScheduleRecords(
  records: readonly ScheduleRecord[],
  filter: ScheduleStatusFilter,
  search: string,
  nativeView: Pick<NativeScheduleViewFacade, 'taskName' | 'taskNextRunAt' | 'taskSessionId'>,
): readonly ScheduleRecord[] {
  const query = search.trim().toLocaleLowerCase();
  return records
    .filter(record => filter === 'all' || record.status === filter)
    .filter(record => query === '' || [
      nativeView.taskName(record),
      record.prompt,
      nativeView.taskSessionId(record) ?? '',
    ].some(value => value.toLocaleLowerCase().includes(query)))
    .toSorted((left, right) => Date.parse(nativeView.taskNextRunAt(left)) - Date.parse(nativeView.taskNextRunAt(right)));
}

export function scheduleEmptyKey(filter: ScheduleStatusFilter, search: string): string {
  if (search.trim() !== '') return 'list.noMatches';
  if (filter === 'active') return 'list.emptyActive';
  if (filter === 'paused') return 'list.emptyPaused';
  if (filter === 'ended') return 'list.emptyInactive';
  return 'list.empty';
}

export const OFFICE_SCHEDULE_PAGE_STYLE = `
.office-schedule {
  --schedule-content: 1120px;
  box-sizing: border-box; display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: auto auto minmax(0, 1fr);
  width: 100%; height: 100%; min-width: 0; min-height: 0;
  color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base);
  font-family: var(--dsh-font-family-text, system-ui, sans-serif);
}
.office-schedule *, .office-schedule *::before, .office-schedule *::after { box-sizing: border-box; }
.office-schedule__header, .office-schedule__toolbar, .office-schedule__list-inner { width: min(100%, var(--schedule-content)); margin-inline: auto; }
.office-schedule__header { display: flex; align-items: center; justify-content: space-between; gap: 24px; padding: 28px 40px 24px; margin-bottom: 0; }
.office-schedule__heading { min-width: 0; }
.office-schedule__header h1 { margin: 0; color: var(--dsw-alias-label-primary); font-size: 28px; font-weight: 600; line-height: 34px; letter-spacing: -.025em; overflow-wrap: anywhere; }
.office-schedule button, .office-schedule input { font-family: inherit; }
.office-schedule__button { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 42px; padding: 9px 15px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 9px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); font-size: 13px; font-weight: 600; cursor: pointer; transition: background .16s, border-color .16s, transform .16s; }
.office-schedule__button:active { transform: translateY(0); }
.office-schedule__button--ghost { border-color: transparent; background: transparent; }
.office-schedule__button--primary { border-color: transparent; color: var(--accent-label, #fff); background: var(--office-accent, var(--dsw-alias-state-business-primary)); }
.office-schedule__button--danger { color: var(--dsw-alias-state-error-primary, #b42318); }
.office-schedule__button--destructive { border-color: transparent; color: #fff; background: var(--dsw-alias-state-error-primary, #b42318); }
.office-schedule__button:disabled, .office-schedule__button[aria-disabled="true"] { opacity: .55; cursor: default; transform: none; }
.office-schedule__icon { display: block; flex: none; width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.office-schedule__toolbar { display: flex; flex-wrap: wrap; gap: 16px; align-items: center; justify-content: space-between; padding: 0 40px; }
.office-schedule__filters { display: flex; gap: 24px; min-width: 0; overflow-x: auto; }
.office-schedule__new { width: 44px; min-width: 44px; height: 44px; padding: 0; }
.office-schedule__filter { position: relative; min-height: 48px; padding: 0 1px; border: 0; color: var(--dsw-alias-label-secondary); background: transparent; font-size: 13px; font-weight: 550; white-space: nowrap; cursor: pointer; }
.office-schedule__filter[aria-pressed="true"] { color: var(--dsw-alias-label-primary); }
.office-schedule__filter[aria-pressed="true"]::after { content: ''; position: absolute; right: 0; bottom: 0; left: 0; height: 2px; border-radius: 2px; background: var(--office-accent, var(--dsw-alias-state-business-primary)); }
.office-schedule__search { position: relative; width: min(100%, 250px); min-width: 0; }
.office-schedule__search > .office-schedule__icon { position: absolute; top: 50%; left: 12px; color: var(--dsw-alias-label-secondary); transform: translateY(-50%); pointer-events: none; }
.office-schedule__search input { width: 100%; min-height: 40px; padding: 8px 36px 8px 38px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 9px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); font-size: 13px; }
.office-schedule__search input::placeholder { color: var(--dsw-alias-label-secondary); opacity: 1; }
.office-schedule__search-clear { position: absolute; inset: 4px 4px 4px auto; width: 32px; border: 0; border-radius: 7px; color: var(--dsw-alias-label-secondary); background: transparent; cursor: pointer; }
.office-schedule__body { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; min-height: 0; border-top: 1px solid var(--dsw-alias-border-l2); }
.office-schedule__body--detail { grid-template-columns: minmax(360px, 1fr) minmax(420px, 46%); }
.office-schedule__list-pane { min-width: 0; min-height: 0; overflow: auto; }
.office-schedule__detail-pane { min-width: 0; min-height: 0; overflow: auto; border-left: 1px solid var(--dsw-alias-border-l2); overscroll-behavior: contain; }
.office-schedule__guided { display: flex; flex: 1 1 auto; flex-direction: column; min-width: 0; min-height: 0; }
.office-schedule__guided-native { display: flex; flex: 1 1 auto; min-width: 0; min-height: 0; overflow: hidden; }
.office-schedule__guided-native > aside { flex: 1 1 auto; min-width: 0; min-height: 0; }
.office-schedule__guided-progress { display: grid; gap: 14px; padding: 18px 24px; border-bottom: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); }
.office-schedule__guided-kicker { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.4; }
.office-schedule__guided-steps { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); max-width: 390px; }
.office-schedule__guided-step { position: relative; display: flex; align-items: center; gap: 9px; min-height: 36px; padding: 0; border: 0; color: var(--dsw-alias-label-secondary); background: transparent; font: inherit; font-size: 13px; font-weight: 600; text-align: left; cursor: pointer; }
.office-schedule__guided-step::after { content: ''; flex: 1 1 auto; min-width: 8px; height: 1px; margin-right: 12px; background: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); }
.office-schedule__guided-step:last-child::after { display: none; }
.office-schedule__guided-number { position: relative; z-index: 1; display: grid; place-items: center; flex: none; width: 30px; height: 30px; border: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); border-radius: 50%; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-base); font-size: 12px; }
.office-schedule__guided-step[aria-current="step"] { color: var(--office-accent, var(--dsw-alias-state-business-primary)); }
.office-schedule__guided-step[aria-current="step"] .office-schedule__guided-number { border-color: var(--office-accent, var(--dsw-alias-state-business-primary)); color: var(--accent-label, #fff); background: var(--office-accent, var(--dsw-alias-state-business-primary)); }
.office-schedule__guided-error { margin: 0; color: var(--dsw-alias-state-error-primary, #b42318); font-size: 12px; line-height: 1.45; }
.office-schedule__guided[data-guided-step="details"] .office-schedule__guided-native fieldset > section[aria-label],
.office-schedule__guided[data-guided-step="details"] .office-schedule__guided-native fieldset > section[aria-label] ~ * { display: none; }
.office-schedule__guided[data-guided-step="schedule"] .office-schedule__guided-native fieldset > :nth-child(-n + 3) { display: none; }
.office-schedule__guided[data-guided-step="details"] .office-schedule__guided-native aside > footer:last-child { display: none; }
.office-schedule__guided-footer { display: flex; align-items: center; justify-content: flex-end; gap: 8px; min-height: 64px; padding: 10px 24px; border-top: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); }
.office-schedule__guided-native > aside > footer:last-child button:last-child { color: var(--accent-label, #fff); background: var(--office-accent, var(--dsw-alias-state-business-primary)); }
.office-schedule__list-inner { padding: 24px 40px 48px; }
.office-schedule__feedback { display: grid; justify-items: center; text-align: center; gap: 10px; padding: clamp(54px, 11vh, 110px) 20px; color: var(--dsw-alias-label-secondary); }
.office-schedule__feedback p { margin: 0; }
.office-schedule__empty-icon { display: grid; place-items: center; width: 68px; height: 68px; margin-bottom: 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 20px; color: var(--office-accent, var(--dsw-alias-state-business-primary)); background: var(--dsw-alias-bg-layer-1); }
.office-schedule__empty-icon .office-schedule__icon { width: 29px; height: 29px; stroke-width: 1.3; }
.office-schedule__feedback .office-schedule__empty-title { color: var(--dsw-alias-label-primary); font-size: 16px; font-weight: 650; line-height: 1.4; }
.office-schedule__empty-description { max-width: 340px; font-size: 13px; line-height: 1.6; }
.office-schedule__feedback .office-schedule__button { margin-top: 10px; }
.office-schedule__rows { display: grid; margin: 0; padding: 0; border-top: 1px solid var(--dsw-alias-border-l2); list-style: none; }
.office-schedule__row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 14px; align-items: center; width: 100%; min-height: 78px; padding: 13px 8px; border: 0; border-bottom: 1px solid var(--dsw-alias-border-l2); border-radius: 0; text-align: left; color: inherit; background: transparent; cursor: pointer; transition: background .16s, box-shadow .16s; }
@media (hover: hover) { .office-schedule__row:hover { background: var(--dsw-alias-interactive-bg-hover); } }
.office-schedule__row[aria-expanded="true"] { background: color-mix(in srgb, var(--office-accent, var(--dsw-alias-state-business-primary)) 7%, transparent); box-shadow: inset 3px 0 var(--office-accent, var(--dsw-alias-state-business-primary)); }
.office-schedule__row-icon { position: relative; display: grid; place-items: center; width: 34px; height: 34px; color: var(--dsw-alias-label-secondary); }
.office-schedule__row-icon .office-schedule__icon { width: 19px; height: 19px; }
.office-schedule__status { position: absolute; right: -2px; bottom: -2px; width: 9px; height: 9px; border: 2px solid var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base)); border-radius: 50%; background: var(--dsw-alias-label-tertiary); }
.office-schedule__status--active { background: var(--dsw-alias-state-success-primary, #2e8b57); }
.office-schedule__status--paused { background: var(--dsw-alias-state-warn-primary, #b7791f); }
.office-schedule__row-copy { min-width: 0; }
.office-schedule__row-title { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; font-weight: 650; }
.office-schedule__row-prompt { display: block; overflow: hidden; margin-top: 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; text-overflow: ellipsis; white-space: nowrap; }
.office-schedule__row-meta { display: flex; flex-wrap: wrap; gap: 5px 12px; margin-top: 7px; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; }
.office-schedule__next { display: grid; justify-items: end; gap: 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; white-space: nowrap; }
.office-schedule__next-relative { color: var(--dsw-alias-label-secondary); font-size: 11px; }
.office-schedule :where(button, input):focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--office-accent)); outline-offset: 2px; }
.office-schedule__dialog-backdrop { position: fixed; inset: 0; z-index: 1000; display: grid; place-items: center; padding: 24px; background: rgb(0 0 0 / 35%); }
.office-schedule__dialog { width: min(100%, 440px); padding: 22px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 13px; background: var(--dsw-alias-bg-base); box-shadow: 0 20px 60px rgb(0 0 0 / 24%); }
.office-schedule__dialog h2 { margin: 0; font-size: 18px; }
.office-schedule__dialog p { margin: 10px 0 20px; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 19px; }
.office-schedule__dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
[data-office-schedule-delete-dialog] button:last-child:not([aria-label]) { color: #fff; background: var(--dsw-alias-state-error-primary, #b42318); }
@media (max-width: 900px) {
  .office-schedule__body--detail { grid-template-columns: minmax(0, 1fr); }
  .office-schedule__body--detail .office-schedule__list-pane { display: none; }
}
@media (max-width: 767px) {
  .office-schedule { height: 100%; }
  .office-schedule__header { align-items: flex-start; flex-direction: column; gap: 18px; padding: 10px 20px 20px; }
  .office-schedule .office-schedule__header .office-schedule__heading > h1 { height: 28px; min-height: 28px; margin-inline-start: max(32px, calc(var(--dsh-frame-leading-clearance, 48px) - 20px)); padding: 0; border: 0; font-size: 22px; line-height: 28px; }
  html:has(.dsh-mobile-shell) .office-schedule { grid-template-rows: auto minmax(0, 1fr); }
  html:has(.dsh-mobile-shell) .office-schedule__header { display: none; }
  html:has(.dsh-mobile-shell) .office-schedule__heading { display: none; }
  .office-schedule__toolbar { gap: 10px; padding: 10px 20px 14px; }
  .office-schedule__filters { flex: 1 1 0; width: auto; gap: 16px; }
  .office-schedule__search { width: 100%; }
  .office-schedule__list-inner { padding: 16px 20px 40px; }
  .office-schedule__clear { width: 100%; }
  .office-schedule__row { grid-template-columns: auto minmax(0, 1fr); gap: 10px; min-height: 76px; padding: 12px 4px; }
  .office-schedule__next { grid-column: 2; justify-items: start; }
  .office-schedule--detail > .office-schedule__header,
  .office-schedule--detail > .office-schedule__toolbar { display: none; }
  .office-schedule--detail .office-schedule__body { flex: 1 1 auto; min-height: 0; }
  .office-schedule__detail-pane { display: flex; height: 100%; overflow: hidden; padding-bottom: 0; border-left: 0; }
  .office-schedule__detail-pane > aside { flex: 1 1 auto; width: 100%; min-height: 0; }
  html:not(:has(.dsh-mobile-shell)) .office-schedule__detail-pane .office-schedule__guided-native > aside > div:first-child,
  html:not(:has(.dsh-mobile-shell)) .office-schedule__detail-pane > aside > div:first-child { padding-left: 64px; }
  .office-schedule__guided-progress { gap: 10px; padding: 14px 20px 12px; }
  .office-schedule__guided-steps { max-width: none; }
  .office-schedule__guided-footer { min-height: 68px; padding: 10px 20px; }
  .office-schedule__guided-footer .office-schedule__button { min-width: 104px; }
  .office-schedule__detail-pane :where(button) { min-height: 44px; }
  .office-schedule__dialog-backdrop { align-items: end; padding: 12px; }
  .office-schedule__dialog { padding: 20px; border-radius: 16px; }
  .office-schedule__dialog-actions { flex-direction: column; }
  .office-schedule__dialog-actions .office-schedule__button { width: 100%; min-height: 44px; }
  [data-office-schedule-delete-dialog] button { min-height: 44px; }
}
@media (max-width: 480px) {
  /* Native schedule menu rows put their label and selected value on one line.
     Give the value its own line on a phone so long workspace and time-zone
     names stay visible before the user saves the task. */
  .office-schedule__detail-pane fieldset button[aria-haspopup="menu"]:has(> span + span) {
    align-items: stretch;
    flex-direction: column;
    gap: 2px;
    padding-block: 8px;
  }
  .office-schedule__detail-pane fieldset button[aria-haspopup="menu"]:has(> span + span) > span:last-child {
    flex: 1 1 auto;
    justify-content: space-between;
    width: 100%;
    padding-inline: 0;
  }
  .office-schedule__detail-pane fieldset button[aria-haspopup="menu"]:has(> span + span) > span:last-child > span:first-child {
    overflow: visible;
    white-space: normal;
    text-align: left;
    text-overflow: clip;
    overflow-wrap: anywhere;
  }
}
@media (pointer: coarse) { .office-schedule :where(button, input) { min-height: 44px; } }
@media (hover: hover) {
  .office-schedule__button:hover { background: var(--dsw-alias-interactive-bg-hover); transform: translateY(-1px); }
  .office-schedule__button--primary:hover { background: var(--office-accent-hover, var(--office-accent, var(--dsw-alias-state-business-primary))); }
  .office-schedule__button--destructive:hover { background: var(--dsw-alias-state-error-primary, #b42318); filter: brightness(.92); }
  .office-schedule__filter:hover { color: var(--dsw-alias-label-primary); }
}
@media (prefers-reduced-motion: reduce) { .office-schedule *, .office-schedule *::before, .office-schedule *::after { scroll-behavior: auto !important; transition: none !important; animation: none !important; } }
`;

function scheduleIcon(React: ReactPageApi, name: 'calendar' | 'search' | 'plus' | 'refresh' | 'trash'): unknown {
  const paths = {
    calendar: ['M5 4.5h14a1.5 1.5 0 0 1 1.5 1.5v13a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 19V6A1.5 1.5 0 0 1 5 4.5Z', 'M7.5 2.5v4M16.5 2.5v4M3.5 9h17', 'M8 13h3M8 16.5h6'],
    refresh: ['M20 7v5h-5M4 17v-5h5', 'M6.1 6.1A8 8 0 0 1 20 12M4 12a8 8 0 0 0 13.9 5.9'],
    trash: ['M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7'],
    search: ['M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14ZM16 16l4 4'],
    plus: ['M12 5v14M5 12h14'],
  };
  return React.createElement('svg', { className: 'office-schedule__icon', viewBox: '0 0 24 24', 'aria-hidden': 'true' },
    ...paths[name].map((d, index) => React.createElement('path', { key: index, d })));
}

const STATUS_FILTERS: readonly ScheduleStatusFilter[] = ['active', 'paused', 'ended', 'all'];

function filterLabel(filter: ScheduleStatusFilter, t: ScheduleViewContract['t']): string {
  return t(filter === 'all' ? 'statusFilter.all' : `status.${filter}`);
}

/**
 * Replace only the native `main:schedules` presentation. The catalogue hook,
 * mutation callbacks, editor store and detail actions are the original slot
 * props; the native TaskDetail remains the only recurrence/editor engine.
 */
export function createOfficeSchedulePage(
  React: ReactPageApi,
  nativeViewValue: unknown,
): ScheduleViewComponent {
  assertNativeScheduleViewFacade(nativeViewValue);
  const nativeView = nativeViewValue;

  return function OfficeSchedulePage(rawProps: ScheduleViewProps): unknown {
    assertScheduleViewContract(rawProps);
    const props = rawProps;
    const catalog = props.useCatalog(snapshot => snapshot);
    const [search, setSearch] = React.useState('');
    const [filter, setFilter] = React.useState<ScheduleStatusFilter>('active');
    const [selectedId, setSelectedId] = React.useState<string | null>(null);
    const [manualOpen, setManualOpen] = React.useState(false);
    const [guidedStep, setGuidedStep] = React.useState<'details' | 'schedule'>('details');
    const [guidedError, setGuidedError] = React.useState(false);
    const [clearConfirm, setClearConfirm] = React.useState(false);
    const [clearing, setClearing] = React.useState(false);
    const returnFocus = React.useRef<FocusTarget | null>(null);
    const heading = React.useRef<FocusTarget | null>(null);
    const clearCancel = React.useRef<FocusTarget | null>(null);
    const guidedEditor = React.useRef<GuidedEditorElement | null>(null);
    const now = nativeView.useRelativeClock();
    const detail = nativeView.useTaskDetail(props, catalog, selectedId ?? undefined);
    const detailVisible = manualOpen || detail.task !== undefined;
    const rows = React.useMemo(
      () => filterScheduleRecords(catalog.records, filter, search, nativeView),
      [catalog.records, filter, search],
    );
    const endedCount = React.useMemo(
      () => catalog.records.filter(record => record.status === 'ended').length,
      [catalog.records],
    );

    React.useEffect(() => {
      if (catalog.status !== 'ready') return;
      if (selectedId !== null && detail.task === undefined) setSelectedId(null);
      if (detail.props.confirmId !== null && !catalog.records.some(record => record.id === detail.props.confirmId)) {
        detail.props.onConfirm(null);
      }
    }, [catalog.records, catalog.status, detail.props, detail.task, selectedId]);

    React.useEffect(() => {
      if (selectedId !== null || manualOpen || clearConfirm) return;
      const target = returnFocus.current?.isConnected === false ? heading.current : returnFocus.current;
      target?.focus({ preventScroll: true });
      returnFocus.current = null;
    }, [clearConfirm, manualOpen, selectedId]);

    React.useEffect(() => {
      if (clearConfirm) clearCancel.current?.focus({ preventScroll: true });
    }, [clearConfirm]);

    React.useEffect(() => {
      if (!detailVisible) return undefined;
      const browser = globalThis as unknown as ScheduleBrowserRuntime;
      const browserDocument = browser.document;
      const Observer = browser.MutationObserver;
      if (browserDocument === undefined || Observer === undefined) return undefined;
      const marker = 'data-office-schedule-delete-dialog';
      const backMarker = 'data-office-native-back';
      const annotate = (): void => {
        for (const button of Array.from(browserDocument.querySelectorAll('.office-schedule__detail-pane button[aria-label]'))) {
          const label = button.getAttribute('aria-label');
          if (label === props.t('detail.close') || label === props.t('host.closeCreate')) button.setAttribute(backMarker, '');
        }
        for (const dialog of Array.from(browserDocument.querySelectorAll('[role="dialog"]'))) {
          const title = dialog.querySelector('h1, h2, h3');
          if (title?.textContent?.trim() === props.t('delete.title')) dialog.setAttribute(marker, '');
        }
      };
      annotate();
      const observer = new Observer(annotate);
      observer.observe(browserDocument.body, { childList: true, subtree: true });
      return () => {
        observer.disconnect();
        for (const dialog of Array.from(browserDocument.querySelectorAll(`[${marker}]`))) dialog.removeAttribute(marker);
        for (const button of Array.from(browserDocument.querySelectorAll(`.office-schedule__detail-pane [${backMarker}]`))) button.removeAttribute(backMarker);
      };
    }, [detailVisible, props.t]);

    const closeDetails = (): void => {
      setSelectedId(null);
      setManualOpen(false);
      setGuidedStep('details');
      setGuidedError(false);
    };
    const openManual = (target: FocusTarget): void => {
      returnFocus.current = target;
      setSelectedId(null);
      setManualOpen(true);
      setGuidedStep('details');
      setGuidedError(false);
      detail.props.onTabChange('rule');
    };
    const openGuidedSchedule = (): void => {
      const required = Array.from(guidedEditor.current?.querySelectorAll('[aria-required="true"]') ?? []);
      const missing = required.find(control => (control.value ?? '').trim() === '');
      if (missing !== undefined) {
        setGuidedError(true);
        missing.focus({ preventScroll: false });
        return;
      }
      setGuidedError(false);
      setGuidedStep('schedule');
    };
    const discardGuidedDraft = (task: ScheduleRecord | undefined): void => {
      const clearDraft = props.actions.clearDraft as unknown as (key: string) => void;
      clearDraft(task === undefined ? 'new' : `task:${task.id}`);
      closeDetails();
    };
    const confirmClear = (): void => {
      if (clearing) return;
      setClearing(true);
      const settled = (): void => {
        setClearing(false);
        setClearConfirm(false);
      };
      props.onClearEnded().then(settled, settled);
    };
    const t = props.t;
    const frequencyZone = {
      system: Intl.DateTimeFormat().resolvedOptions().timeZone,
      label: (zone: string) => nativeView.zoneLabel(zone, t),
    };
    const renderTaskDetail = (
      task: ScheduleRecord | undefined,
      nativeProps: Readonly<Record<string, unknown>>,
    ): unknown => {
      if (task !== undefined && detail.props.tab === 'records') {
        return React.createElement(nativeView.TaskDetail, nativeProps);
      }
      const guidedHeader = React.createElement('div', { className: 'office-schedule__guided-progress' },
        React.createElement('p', { className: 'office-schedule__guided-kicker' }, t('guided.intro')),
        React.createElement('nav', {
          className: 'office-schedule__guided-steps',
          'aria-label': t('guided.progress'),
        },
        React.createElement('button', {
          className: 'office-schedule__guided-step',
          type: 'button',
          'aria-label': t('guided.details'),
          'aria-current': guidedStep === 'details' ? 'step' : undefined,
          onClick: () => {
            setGuidedStep('details');
            setGuidedError(false);
          },
        }, React.createElement('span', { className: 'office-schedule__guided-number', 'aria-hidden': 'true' }, '1'), t('guided.details')),
        React.createElement('button', {
          className: 'office-schedule__guided-step',
          type: 'button',
          'aria-label': t('guided.schedule'),
          'aria-current': guidedStep === 'schedule' ? 'step' : undefined,
          onClick: openGuidedSchedule,
        }, React.createElement('span', { className: 'office-schedule__guided-number', 'aria-hidden': 'true' }, '2'), t('guided.schedule'))),
        guidedError ? React.createElement('p', {
          className: 'office-schedule__guided-error',
          role: 'alert',
        }, t('guided.required')) : null,
      );
      const guidedFooter = guidedStep === 'details' ? React.createElement('footer', {
        className: 'office-schedule__guided-footer',
      },
      React.createElement('button', {
        className: 'office-schedule__button office-schedule__button--ghost',
        type: 'button',
        onClick: () => discardGuidedDraft(task),
      }, t('guided.discard')),
      React.createElement('button', {
        className: 'office-schedule__button office-schedule__button--primary',
        type: 'button',
        onClick: openGuidedSchedule,
      }, t('guided.next'))) : null;
      return React.createElement('div', {
        className: 'office-schedule__guided',
        'data-guided-step': guidedStep,
        ref: guidedEditor,
      }, React.createElement('div', { className: 'office-schedule__guided-native' }, React.createElement(nativeView.TaskDetail, {
        ...nativeProps,
        guidedHeader,
        guidedFooter,
      })));
    };
    return React.createElement('section', {
      className: `office-schedule${detailVisible ? ' office-schedule--detail' : ''}`,
      'aria-label': t('title'),
      'data-office-schedule-page': '',
      'data-testid': 'office-schedule-page',
      onKeyDown: (event: KeyEvent) => {
        if (event.key !== 'Escape' || event.defaultPrevented || detail.props.confirmId !== null || clearConfirm || !detailVisible) return;
        event.preventDefault();
        event.stopPropagation();
        closeDetails();
      },
    },
    React.createElement('style', null, OFFICE_SCHEDULE_PAGE_STYLE),
    React.createElement('header', { className: 'office-schedule__header' },
      React.createElement('div', { className: 'office-schedule__heading' },
        React.createElement('h1', { ref: heading, tabIndex: -1 }, t('title')),
      ),
    ),
    React.createElement('div', { className: 'office-schedule__toolbar' },
      React.createElement('div', {
        className: 'office-schedule__filters',
        role: 'group',
        'aria-label': t('statusFilter.label'),
      }, ...STATUS_FILTERS.map(value => React.createElement('button', {
        className: 'office-schedule__filter',
        type: 'button',
        'aria-pressed': filter === value,
        onClick: () => setFilter(value),
      }, filterLabel(value, t)))),
      React.createElement('button', {
        className: 'office-schedule__button office-schedule__button--ghost office-schedule__new',
        type: 'button',
        'aria-label': t('new.action'),
        title: t('new.action'),
        onClick: (event: ButtonEvent) => openManual(event.currentTarget),
      }, scheduleIcon(React, 'plus')),
      React.createElement('div', { className: 'office-schedule__search' },
        scheduleIcon(React, 'search'),
        React.createElement('input', {
          type: 'search',
          'aria-label': t('search.label'),
          placeholder: t('search.placeholder'),
          value: search,
          onChange: (event: InputChangeEvent) => setSearch(event.currentTarget.value),
        }),
        search === '' ? null : React.createElement('button', {
          className: 'office-schedule__search-clear',
          type: 'button',
          'aria-label': t('search.clear'),
          onClick: () => setSearch(''),
        }, '×'),
      ),
      filter !== 'active' && endedCount > 0 ? React.createElement('button', {
        className: 'office-schedule__button office-schedule__button--ghost office-schedule__button--danger office-schedule__clear',
        type: 'button',
        disabled: clearing || catalog.status !== 'ready',
        onClick: (event: ButtonEvent) => {
          returnFocus.current = event.currentTarget;
          setClearConfirm(true);
        },
      }, scheduleIcon(React, 'trash'), t(clearing ? 'clear.pending' : 'clear.action')) : null,
    ),
    React.createElement('div', {
      className: `office-schedule__body${detailVisible ? ' office-schedule__body--detail' : ''}`,
    },
      React.createElement('div', { className: 'office-schedule__list-pane' },
        React.createElement('div', { className: 'office-schedule__list-inner' },
          catalog.status === 'loading' && rows.length === 0 ? React.createElement('div', {
            className: 'office-schedule__feedback',
            role: 'status',
          }, React.createElement('p', null, t('list.loading'))) : null,
          catalog.status === 'error' && rows.length === 0 ? React.createElement('div', {
            className: 'office-schedule__feedback',
            role: 'alert',
          },
          React.createElement('p', null, t('list.error')),
          React.createElement('button', {
            className: 'office-schedule__button office-schedule__button--ghost',
            type: 'button',
            onClick: () => { props.onRetry().catch(() => undefined); },
          }, scheduleIcon(React, 'refresh'), t('list.retry'))) : null,
          catalog.status === 'ready' && rows.length === 0 ? React.createElement('div', {
            className: 'office-schedule__feedback',
            role: 'status',
          },
          React.createElement('span', { className: 'office-schedule__empty-icon', 'aria-hidden': 'true' }, scheduleIcon(React, search.trim() === '' ? 'calendar' : 'search')),
          React.createElement('p', { className: 'office-schedule__empty-title' }, t(scheduleEmptyKey(filter, search))),
          React.createElement('p', { className: 'office-schedule__empty-description' }, t(search.trim() === '' ? 'host.emptyDescription' : 'host.searchDescription')),
          React.createElement('button', {
            className: 'office-schedule__button',
            type: 'button',
            onClick: (event: ButtonEvent) => openManual(event.currentTarget),
          }, scheduleIcon(React, 'plus'), t('empty.action'))) : null,
          React.createElement('ul', {
            className: 'office-schedule__rows',
            'aria-label': t('list.label'),
            'aria-busy': catalog.status === 'loading',
          }, ...rows.map(record => {
            const nextRunAt = nativeView.taskNextRunAt(record);
            const next = nativeView.nextRunParts(nextRunAt, t('time.locale'), now, t);
            return React.createElement('li', { key: record.id },
              React.createElement('button', {
                className: 'office-schedule__row',
                type: 'button',
                'aria-label': nativeView.taskName(record),
                'aria-expanded': selectedId === record.id,
                'aria-controls': selectedId === record.id ? detail.props.id : undefined,
                onClick: (event: ButtonEvent) => {
                  returnFocus.current = event.currentTarget;
                  setManualOpen(false);
                  setSelectedId(record.id);
                  setGuidedStep('details');
                  setGuidedError(false);
                  detail.props.onTabChange('rule');
                },
              },
              React.createElement('span', { className: 'office-schedule__row-icon', 'aria-hidden': 'true' },
                scheduleIcon(React, 'calendar'),
                React.createElement('span', { className: `office-schedule__status office-schedule__status--${record.status}` }),
              ),
              React.createElement('span', { className: 'office-schedule__row-copy' },
                React.createElement('span', { className: 'office-schedule__row-title' }, nativeView.taskName(record)),
                React.createElement('span', { className: 'office-schedule__row-prompt' }, record.prompt),
                React.createElement('span', { className: 'office-schedule__row-meta' },
                  record.status === 'active' ? null : React.createElement('span', null, t(`status.${record.status}`)),
                  React.createElement('span', null, nativeView.formatScheduleFrequency(record, t, frequencyZone)),
                ),
              ),
              React.createElement('span', { className: 'office-schedule__next' },
                React.createElement('time', { dateTime: nextRunAt }, next.absolute),
                React.createElement('span', { className: 'office-schedule__next-relative' }, next.relative),
              )));
          })),
        ),
      ),
      manualOpen ? React.createElement('div', { className: 'office-schedule__detail-pane' }, renderTaskDetail(undefined, {
        ...detail.props,
        onCreateTask: props.onCreateTask,
        onClose: closeDetails,
        onDeleted: closeDetails,
        onCreated: (task: ScheduleRecord) => {
          setManualOpen(false);
          setSearch('');
          setFilter('all');
          setSelectedId(task.id);
          setGuidedStep('details');
          setGuidedError(false);
          detail.props.onTabChange('rule');
        },
      })) : detail.task === undefined ? null : React.createElement('div', { className: 'office-schedule__detail-pane' }, renderTaskDetail(detail.task, {
        ...detail.props,
        task: detail.task,
        authoritative: detail.record !== undefined,
        onDeleted: closeDetails,
        onClose: closeDetails,
      })),
    ),
    clearConfirm ? React.createElement('div', {
      className: 'office-schedule__dialog-backdrop',
      role: 'presentation',
      onMouseDown: () => { if (!clearing) setClearConfirm(false); },
    }, React.createElement('div', {
      className: 'office-schedule__dialog',
      role: 'alertdialog',
      tabIndex: -1,
      'aria-modal': 'true',
      'aria-labelledby': 'office-schedule-clear-title',
      'aria-describedby': 'office-schedule-clear-description',
      onMouseDown: (event: { stopPropagation(): void }) => event.stopPropagation(),
      onKeyDown: (event: DialogKeyEvent) => {
        if (event.key === 'Escape' && !clearing) {
          event.preventDefault();
          event.stopPropagation();
          setClearConfirm(false);
          return;
        }
        if (event.key !== 'Tab') return;
        const controls = Array.from(event.currentTarget.querySelectorAll('button:not(:disabled)'));
        const first = controls[0];
        const last = controls.at(-1);
        if (first === undefined || last === undefined) return;
        if (event.shiftKey && event.target === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && event.target === last) {
          event.preventDefault();
          first.focus();
        }
      },
    },
    React.createElement('h2', { id: 'office-schedule-clear-title' }, t('clear.title', { count: endedCount })),
    React.createElement('p', { id: 'office-schedule-clear-description' }, t('clear.description')),
    React.createElement('div', { className: 'office-schedule__dialog-actions' },
      React.createElement('button', {
        ref: clearCancel,
        className: 'office-schedule__button',
        type: 'button',
        disabled: clearing,
        onClick: () => setClearConfirm(false),
      }, t('delete.cancel')),
      React.createElement('button', {
        className: 'office-schedule__button office-schedule__button--danger office-schedule__button--destructive',
        type: 'button',
        'aria-disabled': clearing,
        onClick: confirmClear,
      }, t(clearing ? 'clear.pending' : 'clear.confirm')),
    ))) : null);
  };
}
