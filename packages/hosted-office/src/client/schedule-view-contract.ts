/** Structural boundary between the Harness schedule controller and our view. */
export type OpaqueFunction = (...parameters: never[]) => unknown;
export type ScheduleViewProps = Readonly<Record<string, unknown>>;
export type ScheduleViewComponent = (props: ScheduleViewProps) => unknown;

export interface ScheduleRecord extends Readonly<Record<string, unknown>> {
  readonly id: string;
  readonly title: string;
  readonly prompt: string;
  readonly status: 'active' | 'paused' | 'ended';
  readonly scheduledAt: string;
  readonly deliveryFloorEndsAt?: string;
}

export interface ScheduleCatalogSnapshot extends Readonly<Record<string, unknown>> {
  readonly records: readonly ScheduleRecord[];
  readonly status: 'loading' | 'ready' | 'error';
  readonly deleting: readonly string[];
  readonly settled: boolean;
  readonly readRequest: number;
  readonly readSettled: number;
}

export interface ScheduleViewContract extends ScheduleViewProps {
  readonly useCatalog: (
    selector: (snapshot: ScheduleCatalogSnapshot) => ScheduleCatalogSnapshot,
  ) => ScheduleCatalogSnapshot;
  readonly onNewTask: () => void;
  readonly onClearEnded: () => Promise<void>;
  readonly onRetry: (since?: number) => Promise<void>;
  readonly onCreateTask: OpaqueFunction;
  readonly onDelete: OpaqueFunction;
  readonly onOpenSession: OpaqueFunction;
  readonly loadHistory: OpaqueFunction;
  readonly useSessions: OpaqueFunction;
  readonly useStore: OpaqueFunction;
  readonly useWorkspaces: OpaqueFunction;
  readonly t: (key: string, parameters?: Readonly<Record<string, unknown>>) => string;
  readonly actions: Readonly<Record<string, unknown>> & {
    readonly setDraft: OpaqueFunction;
    readonly clearDraft: OpaqueFunction;
  };
  readonly hostActions: Readonly<Record<string, unknown>> & {
    readonly edit: OpaqueFunction;
    readonly run: OpaqueFunction;
    readonly loadNewSessionInterval: OpaqueFunction;
  };
}

export interface NativeTaskDetailController {
  readonly record: ScheduleRecord | undefined;
  readonly task: ScheduleRecord | undefined;
  readonly props: Readonly<Record<string, unknown>> & {
    readonly id: string;
    readonly confirmId: string | null;
    readonly onConfirm: (id: string | null) => void;
    readonly onTabChange: (tab: 'rule' | 'records') => void;
  };
}

export interface NativeScheduleViewFacade extends Readonly<Record<string, unknown>> {
  readonly TaskDetail: unknown;
  readonly useTaskDetail: (
    props: ScheduleViewContract,
    catalog: ScheduleCatalogSnapshot,
    taskId: string | undefined,
  ) => NativeTaskDetailController;
  readonly taskName: (record: ScheduleRecord) => string;
  readonly taskNextRunAt: (record: ScheduleRecord) => string;
  readonly taskSessionId: (record: ScheduleRecord) => string | undefined;
  readonly formatScheduleFrequency: (
    record: ScheduleRecord,
    translate: ScheduleViewContract['t'],
    zone?: Readonly<{ system: string; label: (zone: string) => string }>,
  ) => string;
  readonly nextRunParts: (
    scheduledAt: string,
    locale: string,
    now: number,
    translate: ScheduleViewContract['t'],
  ) => Readonly<{ absolute: string; relative: string }>;
  readonly zoneLabel: (zone: string, translate: ScheduleViewContract['t']) => string;
  readonly useRelativeClock: () => number;
}

export const SCHEDULE_VIEW_REQUIRED_CALLBACKS = Object.freeze([
  'useCatalog',
  'onNewTask',
  'onClearEnded',
  'onRetry',
  'onCreateTask',
  'onDelete',
  'onOpenSession',
  'loadHistory',
  'useSessions',
  'useStore',
  'useWorkspaces',
  't',
] as const);

export const SCHEDULE_FACADE_REQUIRED_EXPORTS = Object.freeze([
  'TaskDetail',
  'useTaskDetail',
  'taskName',
  'taskNextRunAt',
  'taskSessionId',
  'formatScheduleFrequency',
  'nextRunParts',
  'zoneLabel',
  'useRelativeClock',
] as const);

function assertFunctionMembers(
  value: Readonly<Record<string, unknown>>,
  keys: readonly string[],
  label: string,
): void {
  const missing = keys.filter(key => typeof value[key] !== 'function');
  if (missing.length > 0) throw new TypeError(`${label} is missing: ${missing.join(', ')}`);
}

/**
 * Verify the rendered slot props, including the native detail/editor bindings.
 * Additional framework props remain opaque and flow into useTaskDetail intact.
 */
export function assertScheduleViewContract(props: ScheduleViewProps): asserts props is ScheduleViewContract {
  assertFunctionMembers(props, SCHEDULE_VIEW_REQUIRED_CALLBACKS, 'Harness schedule view contract');
  if (typeof props.actions !== 'object' || props.actions === null) {
    throw new TypeError('Harness schedule view contract is missing: actions');
  }
  assertFunctionMembers(props.actions as Readonly<Record<string, unknown>>, ['setDraft', 'clearDraft'], 'Harness schedule editor actions');
  if (typeof props.hostActions !== 'object' || props.hostActions === null) {
    throw new TypeError('Harness schedule view contract is missing: hostActions');
  }
  assertFunctionMembers(
    props.hostActions as Readonly<Record<string, unknown>>,
    ['edit', 'run', 'loadNewSessionInterval'],
    'Harness schedule host actions',
  );
}

/** Guard the additive export patch separately from the rendered slot contract. */
export function assertNativeScheduleViewFacade(value: unknown): asserts value is NativeScheduleViewFacade {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('Harness schedule presentation facade is unavailable');
  }
  assertFunctionMembers(
    value as Readonly<Record<string, unknown>>,
    SCHEDULE_FACADE_REQUIRED_EXPORTS,
    'Harness schedule presentation facade',
  );
}
