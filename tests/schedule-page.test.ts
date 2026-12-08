import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import {
  createOfficeSchedulePage,
  filterScheduleRecords,
  OFFICE_SCHEDULE_PAGE_STYLE,
  scheduleEmptyKey,
} from '../packages/hosted-office/src/client/schedule-page.js';
import {
  assertNativeScheduleViewFacade,
  assertScheduleViewContract,
  SCHEDULE_FACADE_REQUIRED_EXPORTS,
  SCHEDULE_VIEW_REQUIRED_CALLBACKS,
  type NativeScheduleViewFacade,
  type ScheduleCatalogSnapshot,
  type ScheduleRecord,
  type ScheduleViewContract,
  type ScheduleViewProps,
} from '../packages/hosted-office/src/client/schedule-view-contract.js';
import { transformScheduleViewClient } from '../runtime/patch-schedule-view.mjs';

interface TestElement {
  readonly type: unknown;
  readonly props: Readonly<Record<string, unknown>> | null;
  readonly children: readonly unknown[];
}

type StateUpdate<T> = T | ((current: T) => T);

class HookHarness {
  readonly states: unknown[] = [];
  readonly refs: Array<{ current: unknown }> = [];
  private stateCursor = 0;
  private refCursor = 0;

  readonly React = {
    createElement(
      type: unknown,
      props: Readonly<Record<string, unknown>> | null = null,
      ...children: readonly unknown[]
    ): TestElement {
      return { type, props, children };
    },
    useEffect: (_effect: () => void | (() => void), _dependencies: readonly unknown[]): void => undefined,
    useMemo: <T>(factory: () => T, _dependencies: readonly unknown[]): T => factory(),
    useRef: <T>(initial: T): { current: T } => {
      const index = this.refCursor;
      this.refCursor += 1;
      if (this.refs[index] === undefined) this.refs[index] = { current: initial };
      return this.refs[index] as { current: T };
    },
    useState: <T>(initial: T | (() => T)): readonly [T, (value: StateUpdate<T>) => void] => {
      const index = this.stateCursor;
      this.stateCursor += 1;
      if (!(index in this.states)) this.states[index] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (value: StateUpdate<T>): void => {
        const current = this.states[index] as T;
        this.states[index] = typeof value === 'function' ? (value as (previous: T) => T)(current) : value;
      };
      return [this.states[index] as T, setState];
    },
  };

  render(Page: (props: ScheduleViewProps) => unknown, props: ScheduleViewProps): TestElement {
    this.stateCursor = 0;
    this.refCursor = 0;
    return Page(props) as TestElement;
  }
}

const activeTask: ScheduleRecord = {
  id: 'task-active',
  title: 'Daily reading digest',
  prompt: 'Summarise saved reading with source links',
  status: 'active',
  scheduledAt: '2027-02-01T09:00:00.000Z',
  target: { kind: 'session', sessionId: 'session-reading' },
};

const endedTask: ScheduleRecord = {
  id: 'task-ended',
  title: 'Quarter close',
  prompt: 'Prepare the quarter close pack',
  status: 'ended',
  scheduledAt: '2027-01-01T09:00:00.000Z',
};

function catalog(records: readonly ScheduleRecord[] = [activeTask, endedTask]): ScheduleCatalogSnapshot {
  return {
    records,
    status: 'ready',
    deleting: [],
    settled: true,
    readRequest: 1,
    readSettled: 1,
  };
}

function scheduleProps(
  snapshot: ScheduleCatalogSnapshot,
  overrides: Readonly<Record<string, unknown>> = {},
): ScheduleViewProps {
  return {
    useCatalog: (selector: (value: ScheduleCatalogSnapshot) => ScheduleCatalogSnapshot) => selector(snapshot),
    onNewTask: vi.fn(),
    onClearEnded: vi.fn(async () => undefined),
    onRetry: vi.fn(async () => undefined),
    onCreateTask: vi.fn(async () => ({ created: activeTask })),
    onDelete: vi.fn(async () => 'deleted'),
    onOpenSession: vi.fn(),
    loadHistory: vi.fn(async () => ({ ok: true, value: {} })),
    useSessions: vi.fn(() => ({ ids: [], byId: {} })),
    useStore: vi.fn(() => undefined),
    useWorkspaces: vi.fn(() => ({ items: [] })),
    actions: { setDraft: vi.fn(), clearDraft: vi.fn() },
    hostActions: {
      edit: vi.fn(async () => 'saved'),
      run: vi.fn(async () => 'queued'),
      loadNewSessionInterval: vi.fn(async () => 60),
    },
    t: (key: string, parameters?: Readonly<Record<string, unknown>>) => parameters?.count === undefined
      ? key
      : `${key}:${String(parameters.count)}`,
    ...overrides,
  };
}

function nativeFacade(snapshot: ScheduleCatalogSnapshot): NativeScheduleViewFacade {
  const TaskDetail = (): null => null;
  return {
    TaskDetail,
    useTaskDetail: vi.fn((props: ScheduleViewContract, _catalog: ScheduleCatalogSnapshot, id: string | undefined) => ({
      record: snapshot.records.find(record => record.id === id),
      task: snapshot.records.find(record => record.id === id),
      props: {
        id: 'native-detail',
        confirmId: null,
        onConfirm: vi.fn(),
        onTabChange: vi.fn(),
        controllerMarker: props.hostActions,
      },
    })),
    taskName: record => record.title,
    taskNextRunAt: record => record.deliveryFloorEndsAt ?? record.scheduledAt,
    taskSessionId: record => typeof record.target === 'object' && record.target !== null
      ? String((record.target as Readonly<Record<string, unknown>>).sessionId ?? '') || undefined
      : undefined,
    formatScheduleFrequency: record => `frequency:${String(record.kind ?? 'once')}`,
    nextRunParts: scheduledAt => ({ absolute: scheduledAt.slice(0, 10), relative: '(soon)' }),
    zoneLabel: zone => zone,
    useRelativeClock: () => Date.parse('2027-01-01T00:00:00.000Z'),
  };
}

function elements(root: unknown): readonly TestElement[] {
  if (typeof root !== 'object' || root === null || !('children' in root)) return [];
  const element = root as TestElement;
  return [element, ...element.children.flatMap(child => elements(child))];
}

function textContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || value === null || !('children' in value)) return '';
  return (value as TestElement).children.map(child => textContent(child)).join('');
}

function button(root: TestElement, text: string): TestElement {
  const match = elements(root).find(element => element.type === 'button'
    && (textContent(element) === text || element.props?.['aria-label'] === text));
  if (match === undefined) throw new Error(`Button not found: ${text}`);
  return match;
}

function click(element: TestElement): void {
  const onClick = element.props?.onClick as ((event: { currentTarget: { isConnected: boolean; focus(): void } }) => void) | undefined;
  onClick?.({ currentTarget: { isConnected: true, focus: vi.fn() } });
}

describe('Office schedule page', () => {
  it('filters the native catalogue by status, title, prompt and linked Session without mutating it', () => {
    const source = [activeTask, endedTask];
    const facade = nativeFacade(catalog(source));

    expect(filterScheduleRecords(source, 'active', '', facade)).toEqual([activeTask]);
    expect(filterScheduleRecords(source, 'all', 'close pack', facade)).toEqual([endedTask]);
    expect(filterScheduleRecords(source, 'all', 'session-reading', facade)).toEqual([activeTask]);
    expect(source).toEqual([activeTask, endedTask]);
    expect(scheduleEmptyKey('paused', '')).toBe('list.emptyPaused');
    expect(scheduleEmptyKey('active', 'missing')).toBe('list.noMatches');
  });

  it('renders a real custom list while passing the complete slot props and catalogue to native detail state', () => {
    const snapshot = catalog();
    const facade = nativeFacade(snapshot);
    const props = scheduleProps(snapshot, { futureNativeCapability: Symbol('kept') });
    const hooks = new HookHarness();
    const Page = createOfficeSchedulePage(hooks.React, facade);

    const page = hooks.render(Page, props);
    expect(page.type).toBe('section');
    expect(page.props?.['data-testid']).toBe('office-schedule-page');
    expect(elements(page).some(element => element.props?.className === 'office-schedule__rows')).toBe(true);
    expect(button(page, 'new.action').props?.className).toContain('office-schedule__button--ghost');
    const toolbar = elements(page).find(element => element.props?.className === 'office-schedule__toolbar');
    expect(toolbar?.children).toContain(button(page, 'new.action'));
    expect(elements(page).some(element => element.props?.['data-testid'] === 'task-manager-page')).toBe(false);
    expect(facade.useTaskDetail).toHaveBeenCalledWith(props, snapshot, undefined);
  });

  it('selects a custom row and renders the native detail with the same controller actions', () => {
    const snapshot = catalog();
    const facade = nativeFacade(snapshot);
    const props = scheduleProps(snapshot);
    const hooks = new HookHarness();
    const Page = createOfficeSchedulePage(hooks.React, facade);

    click(button(hooks.render(Page, props), activeTask.title));
    const selected = hooks.render(Page, props);
    const detail = elements(selected).find(element => element.type === facade.TaskDetail);

    expect(selected.props?.className).toBe('office-schedule office-schedule--detail');
    expect(detail?.props?.task).toBe(activeTask);
    expect(detail?.props?.authoritative).toBe(true);
    expect(detail?.props?.controllerMarker).toBe((props as Readonly<Record<string, unknown>>).hostActions);
    expect(facade.useTaskDetail).toHaveBeenLastCalledWith(props, snapshot, activeTask.id);
  });

  it('keeps the phone editor full-height with persistent 44px actions', () => {
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('.office-schedule--detail > .office-schedule__toolbar { display: none; }');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('.office-schedule__detail-pane :where(button) { min-height: 44px; }');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('.office-schedule__detail-pane { display: flex; height: 100%; overflow: hidden; padding-bottom: 0; border-left: 0; }');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('@media (max-width: 480px)');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('fieldset button[aria-haspopup="menu"]:has(> span + span)');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('white-space: normal;');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('overflow-wrap: anywhere;');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('html:not(:has(.dsh-mobile-shell)) .office-schedule__detail-pane');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('padding-left: 64px;');
  });

  it('carries Office primary and destructive actions through the native editor', () => {
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('.office-schedule__guided-native > aside > footer:last-child button:last-child');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('background: var(--office-accent, var(--dsw-alias-state-business-primary));');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('[data-office-schedule-delete-dialog] button:last-child:not([aria-label])');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('background: var(--dsw-alias-state-error-primary, #b42318);');
  });

  it('uses the same guided details and schedule steps for creation and editing', () => {
    const snapshot = catalog();
    const facade = nativeFacade(snapshot);
    const clearDraft = vi.fn();
    const props = scheduleProps(snapshot, { actions: { setDraft: vi.fn(), clearDraft } });
    const hooks = new HookHarness();
    const Page = createOfficeSchedulePage(hooks.React, facade);

    click(button(hooks.render(Page, props), 'new.action'));
    let page = hooks.render(Page, props);
    let guided = elements(page).find(element => element.props?.className === 'office-schedule__guided');
    let detail = elements(page).find(element => element.type === facade.TaskDetail);
    expect(guided?.props?.['data-guided-step']).toBe('details');
    expect(detail?.props?.guidedHeader).toBeDefined();
    expect(detail?.props?.guidedFooter).toBeDefined();

    const focusMissing = vi.fn();
    const guidedRef = hooks.refs.at(-1);
    if (guidedRef === undefined) throw new Error('Guided editor ref was not created');
    guidedRef.current = {
      querySelectorAll: () => [{ value: '', focus: focusMissing }, { value: 'Instructions', focus: vi.fn() }],
    };
    click(button(detail?.props?.guidedFooter as TestElement, 'guided.next'));
    page = hooks.render(Page, props);
    guided = elements(page).find(element => element.props?.className === 'office-schedule__guided');
    detail = elements(page).find(element => element.type === facade.TaskDetail);
    expect(guided?.props?.['data-guided-step']).toBe('details');
    expect(focusMissing).toHaveBeenCalledOnce();
    expect(textContent(detail?.props?.guidedHeader)).toContain('guided.required');

    guidedRef.current = {
      querySelectorAll: () => [{ value: 'Daily brief', focus: vi.fn() }, { value: 'Instructions', focus: vi.fn() }],
    };
    click(button(detail?.props?.guidedFooter as TestElement, 'guided.next'));
    page = hooks.render(Page, props);
    guided = elements(page).find(element => element.props?.className === 'office-schedule__guided');
    detail = elements(page).find(element => element.type === facade.TaskDetail);
    expect(guided?.props?.['data-guided-step']).toBe('schedule');
    expect(detail?.props?.guidedFooter).toBeNull();

    click(button(detail?.props?.guidedHeader as TestElement, 'guided.details'));
    page = hooks.render(Page, props);
    expect(elements(page).find(element => element.props?.className === 'office-schedule__guided')?.props?.['data-guided-step']).toBe('details');

    detail = elements(page).find(element => element.type === facade.TaskDetail);
    click(button(detail?.props?.guidedFooter as TestElement, 'guided.discard'));
    page = hooks.render(Page, props);
    expect(elements(page).some(element => element.props?.className === 'office-schedule__guided')).toBe(false);
    expect(clearDraft).toHaveBeenCalledWith('new');

    click(button(page, activeTask.title));
    page = hooks.render(Page, props);
    expect(elements(page).find(element => element.props?.className === 'office-schedule__guided')?.props?.['data-guided-step']).toBe('details');
    expect(elements(page).find(element => element.type === facade.TaskDetail)?.props?.task).toBe(activeTask);
  });

  it('keeps hidden editor fields mounted while excluding them from focus and layout', () => {
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('[data-guided-step="details"] .office-schedule__guided-native fieldset > section[aria-label]');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('[data-guided-step="schedule"] .office-schedule__guided-native fieldset > :nth-child(-n + 3)');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('aside > footer:last-child { display: none; }');
  });

  it('uses simple divided rows instead of a stack of cards', () => {
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('border-bottom: 1px solid var(--dsw-alias-border-l2); border-radius: 0;');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('background: transparent; cursor: pointer;');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).not.toContain('transform: translateY(-2px)');
  });

  it('keeps manual creation on the injected mutation observed by other schedule surfaces', async () => {
    const snapshot = catalog([]);
    const facade = nativeFacade(snapshot);
    let sharedRevision = 0;
    const onCreateTask = vi.fn(async () => {
      sharedRevision += 1;
      return { created: activeTask };
    });
    const props = scheduleProps(snapshot, { onCreateTask });
    const hooks = new HookHarness();
    const Page = createOfficeSchedulePage(hooks.React, facade);

    const initial = hooks.render(Page, props);
    const rendered = elements(initial);
    expect(rendered.some(element => element.children.includes('host.intro'))).toBe(false);
    expect(rendered.some(element => element.children.includes('host.chatCreate'))).toBe(false);
    expect(rendered.some(element => element.children.includes('host.manualCreate'))).toBe(false);
    click(button(initial, 'empty.action'));
    const creating = hooks.render(Page, props);
    const detail = elements(creating).find(element => element.type === facade.TaskDetail);
    const create = detail?.props?.onCreateTask as (() => Promise<unknown>) | undefined;

    await create?.();
    expect(onCreateTask).toHaveBeenCalledOnce();
    expect(sharedRevision).toBe(1);
  });

  it('retains ended-task confirmation and authoritative clear callbacks', async () => {
    const snapshot = catalog();
    const onClearEnded = vi.fn(async () => undefined);
    const props = scheduleProps(snapshot, { onClearEnded });
    const hooks = new HookHarness();
    const Page = createOfficeSchedulePage(hooks.React, nativeFacade(snapshot));

    let page = hooks.render(Page, props);
    click(button(page, 'status.ended'));
    page = hooks.render(Page, props);
    click(button(page, 'clear.action'));
    page = hooks.render(Page, props);
    expect(elements(page).some(element => element.props?.role === 'alertdialog')).toBe(true);
    click(button(page, 'clear.confirm'));
    await Promise.resolve();
    expect(onClearEnded).toHaveBeenCalledOnce();
  });

  it('guards the actual rendered editor/detail contract, not only the top-level callbacks', () => {
    const props = scheduleProps(catalog());
    expect(() => assertScheduleViewContract(props)).not.toThrow();
    expect('state' in props).toBe(false);
    expect(typeof props.useStore).toBe('function');

    for (const missing of SCHEDULE_VIEW_REQUIRED_CALLBACKS) {
      expect(() => assertScheduleViewContract({ ...props, [missing]: undefined }))
        .toThrow(`Harness schedule view contract is missing: ${missing}`);
    }
    expect(() => assertScheduleViewContract({ ...props, actions: {} })).toThrow('Harness schedule editor actions is missing');
    expect(() => assertScheduleViewContract({ ...props, hostActions: {} })).toThrow('Harness schedule host actions is missing');
  });

  it('guards every member of the pinned additive presentation facade', () => {
    const facade = nativeFacade(catalog());
    expect(() => assertNativeScheduleViewFacade(facade)).not.toThrow();
    for (const missing of SCHEDULE_FACADE_REQUIRED_EXPORTS) {
      expect(() => assertNativeScheduleViewFacade({ ...facade, [missing]: undefined }))
        .toThrow(`Harness schedule presentation facade is missing: ${missing}`);
    }
  });

  it('uses stable semantic classes with responsive, focus and reduced-motion treatment', () => {
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('.office-schedule__body--detail');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('min-height: 44px');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain(':focus-visible');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).toContain('@media (prefers-reduced-motion: reduce)');
    expect(OFFICE_SCHEDULE_PAGE_STYLE).not.toMatch(/(?:^|[\s,{])\.t-[A-Za-z0-9_-]+/mu);
  });
});

describe('Pinned schedule presentation facade patch', () => {
  it('adds only the named view facade and is idempotent', async () => {
    const source = await readFile('node_modules/@deepseek-ai/dsh-client-ui-schedule/lib/client.js', 'utf8');
    const transformed = transformScheduleViewClient(source);

    expect(transformed).toContain('exports.__officeScheduleView=Object.freeze({');
    expect(transformed).toContain('props.guidedHeader');
    expect(transformed).toContain('props.guidedFooter');
    expect(transformed).toContain('TaskDetail,');
    expect(transformed).toContain('useTaskDetail,');
    expect(transformed).toContain('exports.apply=apply;');
    expect(transformScheduleViewClient(transformed)).toBe(transformed);
  });

  it('fails closed when the pinned native bundle drifts', async () => {
    const source = await readFile('node_modules/@deepseek-ai/dsh-client-ui-schedule/lib/client.js', 'utf8');
    expect(() => transformScheduleViewClient(source.replace('exports.inject=inject;', 'exports.inject=changed;')))
      .toThrow('Harness schedule client changed from pinned 0.2.3-alpha.4');
  });
});
