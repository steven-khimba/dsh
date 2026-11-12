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
  --schedule-content: 1100px;
  box-sizing: border-box;
  display: grid;
  grid-template-rows: auto auto minmax(0, 1fr);
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  font-family: var(--dsh-font-family-text, system-ui, sans-serif);
}
.office-schedule *, .office-schedule *::before, .office-schedule *::after { box-sizing: border-box; }
.office-schedule__header,
.office-schedule__toolbar,
.office-schedule__list-inner { width: min(100%, var(--schedule-content)); margin-inline: auto; }
.office-schedule__header {
  display: flex; align-items: end; justify-content: space-between; gap: 24px;
  padding: 28px 32px 20px;
}
.office-schedule__header h1 { margin: 0; font-size: 26px; line-height: 1.2; letter-spacing: -.025em; }
.office-schedule__actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.office-schedule button, .office-schedule input { font: inherit; }
.office-schedule__button {
  min-height: 38px; padding: 8px 13px; border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 9px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base);
  font-size: 13px; font-weight: 600; cursor: pointer;
}
.office-schedule__button:hover { background: var(--dsw-alias-interactive-bg-hover); }
.office-schedule__button--primary {
  border-color: transparent; color: var(--accent-label, #fff);
  background: var(--office-accent, var(--dsw-alias-state-business-primary));
}
.office-schedule__button--primary:hover { filter: brightness(.96); }
.office-schedule__button--danger { color: var(--dsw-alias-state-error, #b42318); }
.office-schedule__button:disabled, .office-schedule__button[aria-disabled="true"] { opacity: .55; cursor: default; }
.office-schedule__toolbar {
  display: grid; grid-template-columns:minmax(0, auto) minmax(220px, 1fr) auto; gap: 16px; align-items: center;
  padding: 0 32px 18px;
}
.office-schedule__filters { display: flex; gap: 3px; padding: 3px; border-radius: 10px; background: var(--dsw-alias-bg-layer-2); }
.office-schedule__filter {
  min-height: 32px; padding: 5px 10px; border: 0; border-radius: 7px; color: var(--dsw-alias-label-secondary);
  background: transparent; font-size: 12px; font-weight: 600; cursor: pointer;
}
.office-schedule__filter[aria-pressed="true"] { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); box-shadow: 0 1px 2px rgb(0 0 0 / 8%); }
.office-schedule__search { position: relative; min-width: 0; }
.office-schedule__search input {
  width: 100%; min-height: 38px; padding: 8px 38px 8px 12px; border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 9px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base);
}
.office-schedule__search-clear {
  position: absolute; inset: 4px 4px 4px auto; width: 30px; border: 0; border-radius: 7px;
  color: var(--dsw-alias-label-secondary); background: transparent; cursor: pointer;
}
.office-schedule__body { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; min-height: 0; border-top: 1px solid var(--dsw-alias-border-l3); }
.office-schedule__body--detail { grid-template-columns: minmax(360px, 1fr) minmax(420px, 46%); }
.office-schedule__list-pane { min-width: 0; min-height: 0; overflow: auto; }
.office-schedule__list-inner { padding: 24px 32px 48px; }
.office-schedule__feedback { display: grid; justify-items: start; gap: 12px; padding: 48px 4px; color: var(--dsw-alias-label-secondary); }
.office-schedule__feedback p { margin: 0; }
.office-schedule__rows { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
.office-schedule__row {
  display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 12px; align-items: start;
  width: 100%; min-height: 76px; padding: 14px 15px; border: 1px solid var(--dsw-alias-border-l3);
  border-radius: 11px; text-align: left; color: inherit; background: var(--dsw-alias-bg-base); cursor: pointer;
}
.office-schedule__row:hover { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-interactive-bg-hover); }
.office-schedule__row[aria-expanded="true"] { border-color: var(--office-accent, var(--dsw-alias-state-business-primary)); box-shadow: 0 0 0 1px var(--office-accent, var(--dsw-alias-state-business-primary)); }
.office-schedule__status { width: 8px; height: 8px; margin-top: 6px; border-radius: 50%; background: var(--dsw-alias-label-tertiary); }
.office-schedule__status--active { background: var(--dsw-alias-state-success, #2e8b57); }
.office-schedule__status--paused { background: var(--dsw-alias-state-warning, #b7791f); }
.office-schedule__row-copy { min-width: 0; }
.office-schedule__row-title { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; font-weight: 650; }
.office-schedule__row-prompt { display: block; overflow: hidden; margin-top: 3px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 17px; text-overflow: ellipsis; white-space: nowrap; }
.office-schedule__row-meta { display: flex; flex-wrap: wrap; gap: 5px 12px; margin-top: 8px; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
.office-schedule__next { display: grid; justify-items: end; gap: 3px; color: var(--dsw-alias-label-secondary); font-size: 11px; white-space: nowrap; }
.office-schedule__next-relative { color: var(--dsw-alias-label-tertiary); }
.office-schedule :where(button, input):focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--office-accent)); outline-offset: 2px; }
.office-schedule__dialog-backdrop { position: fixed; inset: 0; z-index: 1000; display: grid; place-items: center; padding: 24px; background: rgb(0 0 0 / 35%); }
.office-schedule__dialog { width: min(100%, 440px); padding: 22px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 13px; background: var(--dsw-alias-bg-base); box-shadow: 0 20px 60px rgb(0 0 0 / 24%); }
.office-schedule__dialog h2 { margin: 0; font-size: 18px; }
.office-schedule__dialog p { margin: 10px 0 20px; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 19px; }
.office-schedule__dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
@media (max-width: 900px) {
  .office-schedule__body--detail { grid-template-columns: minmax(0, 1fr); }
  .office-schedule__body--detail .office-schedule__list-pane { display: none; }
  .office-schedule__toolbar { grid-template-columns: 1fr auto; }
  .office-schedule__filters { grid-column: 1 / -1; overflow-x: auto; }
}
@media (max-width: 620px) {
  .office-schedule__header { align-items: stretch; padding: 20px 16px 16px; }
  .office-schedule__header h1 { font-size: 22px; }
  .office-schedule__actions { display: grid; grid-template-columns: 1fr 1fr; }
  .office-schedule__toolbar { padding: 0 16px 14px; gap: 10px; }
  .office-schedule__list-inner { padding: 16px 16px 40px; }
  .office-schedule__clear { grid-column: 1 / -1; }
  .office-schedule__row { grid-template-columns: auto minmax(0, 1fr); }
  .office-schedule__next { grid-column: 2; justify-items: start; }
}
@media (pointer: coarse) {
  .office-schedule :where(button, input) { min-height: 44px; }
}
@media (prefers-reduced-motion: reduce) {
  .office-schedule *, .office-schedule *::before, .office-schedule *::after { scroll-behavior: auto !important; transition: none !important; animation: none !important; }
}
`;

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
    const [clearConfirm, setClearConfirm] = React.useState(false);
    const [clearing, setClearing] = React.useState(false);
    const returnFocus = React.useRef<FocusTarget | null>(null);
    const heading = React.useRef<FocusTarget | null>(null);
    const clearCancel = React.useRef<FocusTarget | null>(null);
    const now = nativeView.useRelativeClock();
    const detail = nativeView.useTaskDetail(props, catalog, selectedId ?? undefined);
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

    const closeDetails = (): void => {
      setSelectedId(null);
      setManualOpen(false);
    };
    const openManual = (target: FocusTarget): void => {
      returnFocus.current = target;
      setSelectedId(null);
      setManualOpen(true);
      detail.props.onTabChange('rule');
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
    const detailVisible = manualOpen || detail.task !== undefined;

    return React.createElement('section', {
      className: 'office-schedule',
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
      React.createElement('h1', { ref: heading, tabIndex: -1 }, t('title')),
      React.createElement('div', { className: 'office-schedule__actions' },
        React.createElement('button', {
          className: 'office-schedule__button',
          type: 'button',
          onClick: props.onNewTask,
        }, t('host.chatCreate')),
        React.createElement('button', {
          className: 'office-schedule__button office-schedule__button--primary',
          type: 'button',
          onClick: (event: ButtonEvent) => openManual(event.currentTarget),
        }, t('host.manualCreate')),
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
      React.createElement('div', { className: 'office-schedule__search' },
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
        className: 'office-schedule__button office-schedule__button--danger office-schedule__clear',
        type: 'button',
        disabled: clearing || catalog.status !== 'ready',
        onClick: (event: ButtonEvent) => {
          returnFocus.current = event.currentTarget;
          setClearConfirm(true);
        },
      }, t(clearing ? 'clear.pending' : 'clear.action')) : null,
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
            className: 'office-schedule__button',
            type: 'button',
            onClick: () => { props.onRetry().catch(() => undefined); },
          }, t('list.retry'))) : null,
          catalog.status === 'ready' && rows.length === 0 ? React.createElement('div', {
            className: 'office-schedule__feedback',
            role: 'status',
          },
          React.createElement('p', null, t(scheduleEmptyKey(filter, search))),
          React.createElement('button', {
            className: 'office-schedule__button',
            type: 'button',
            onClick: (event: ButtonEvent) => openManual(event.currentTarget),
          }, t('empty.action'))) : null,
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
                  detail.props.onTabChange('rule');
                },
              },
              React.createElement('span', {
                className: `office-schedule__status office-schedule__status--${record.status}`,
                'aria-hidden': 'true',
              }),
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
      manualOpen ? React.createElement(nativeView.TaskDetail, {
        ...detail.props,
        onCreateTask: props.onCreateTask,
        onClose: closeDetails,
        onDeleted: closeDetails,
        onCreated: (task: ScheduleRecord) => {
          setManualOpen(false);
          setSearch('');
          setFilter('all');
          setSelectedId(task.id);
          detail.props.onTabChange('rule');
        },
      }) : detail.task === undefined ? null : React.createElement(nativeView.TaskDetail, {
        ...detail.props,
        task: detail.task,
        authoritative: detail.record !== undefined,
        onDeleted: closeDetails,
        onClose: closeDetails,
      }),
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
        className: 'office-schedule__button office-schedule__button--danger',
        type: 'button',
        'aria-disabled': clearing,
        onClick: confirmClear,
      }, t(clearing ? 'clear.pending' : 'clear.confirm')),
    ))) : null);
  };
}
