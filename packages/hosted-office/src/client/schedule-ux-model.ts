export interface ScheduleWorkspace {
  readonly path: string;
  readonly title: string;
  readonly sessionIds: readonly string[];
}

export interface ScheduleSession {
  readonly id: string;
  readonly retainedBy?: Readonly<Record<string, number | undefined>>;
}

export interface ScheduleSummaryInput {
  readonly repeat: string;
  readonly details?: readonly string[];
  readonly date?: string;
  readonly time?: string;
  readonly timeZone?: string;
  readonly workspace: string;
  readonly sessionBehaviour?: string;
}

export const OFFICE_SCHEDULE_COPY = {
  panel: 'Scheduled tasks',
  title: 'Scheduled tasks',
  'new.action': 'New scheduled task',
  'empty.action': 'New scheduled task',
  'host.create': 'Create scheduled task',
  'host.createMethod': 'More ways to create',
  'host.chatCreate': 'Create with chat',
  'host.createPrompt': 'Please create a scheduled task based on the requirements.',
  'host.manualCreate': 'Set up manually',
  'host.target': 'Session behaviour',
  'host.targetNewOnce': 'Create one session and reuse it',
  'host.targetNewOnceHelp': 'Keep future results together in one session',
  'host.targetNew': 'Create a new session for every run',
  'host.targetNewHelp': 'Keep every result in its own session',
  'host.project': 'Where will the result be?',
  'rule.title': 'When should it run?',
  'detail.name': 'Task name',
  'detail.namePlaceholder': 'E.g. Daily reading digest',
  'detail.instruction': 'What should happen?',
  'detail.instructionPlaceholder': 'Describe the work and the result you want.',
  'detail.more': 'Scheduled task actions',
  'search.placeholder': 'Search scheduled tasks',
  'list.emptyActive': 'No active scheduled tasks',
  'list.emptyPaused': 'No paused scheduled tasks',
  'list.emptyInactive': 'No ended scheduled tasks',
} as const;

export const OFFICE_SCHEDULE_CATALOG_COPY = {
  'trigger.label': 'Scheduled tasks',
  'list.loading': 'Loading scheduled tasks…',
  'list.error': 'Could not load scheduled tasks.',
  'delete.label': 'Delete scheduled task: {title}',
  'list.open': 'Open scheduled task details: {title}',
  'trigger.one': '{count} scheduled task',
  'trigger.other': '{count} scheduled tasks',
  'list.aria': 'Enabled scheduled tasks',
  'mark.aria': '{count} scheduled tasks',
} as const;

const SCHEDULE_LABEL_KEYS = {
  createGroup: 'host.create',
  newTask: 'new.action',
  moreCreate: 'host.createMethod',
  manualCreate: 'host.manualCreate',
  repeat: 'rule.repeat',
  date: 'timing.date',
  time: 'timing.time',
  zone: 'timing.zone',
  workspace: 'host.project',
  behaviour: 'host.target',
  interval: 'host.interval',
  monthDay: 'host.monthDay',
  weekdayOption: 'rule.weekdayOption',
  customRule: 'host.customRule',
} as const;

export type ScheduleLabelName = keyof typeof SCHEDULE_LABEL_KEYS;
export type ScheduleLabelCatalog = Readonly<Record<ScheduleLabelName, readonly string[]>>;

/** Collect every registered locale's visible labels for copy-independent DOM matching. */
export function officeScheduleLabelCatalog(dicts: Record<string, Record<string, string>>): ScheduleLabelCatalog {
  return Object.fromEntries(Object.entries(SCHEDULE_LABEL_KEYS).map(([name, key]) => [
    name,
    [...new Set(Object.values(dicts).map(dictionary => dictionary[key]).filter((value): value is string => typeof value === 'string' && value !== ''))],
  ])) as unknown as ScheduleLabelCatalog;
}

export function officeScheduleDictionaries<T extends Record<string, Record<string, string>>>(dicts: T): T {
  if (dicts.en === undefined) return dicts;
  return { ...dicts, en: { ...dicts.en, ...OFFICE_SCHEDULE_COPY } };
}

/** Match the native Workspace menu's dedicated path label, never its ambiguous title. */
export function workspacePathChoice(labels: readonly string[], expectedPath: string): boolean {
  return labels.some(label => label.replace(/\s+/g, ' ').trim() === expectedPath);
}

/** Resolve the Workspace owning the Session retained by the native main view. */
export function activeScheduleWorkspace(
  sessions: Readonly<Record<string, ScheduleSession | undefined>>,
  workspaces: readonly ScheduleWorkspace[],
): ScheduleWorkspace | undefined {
  const activeSessions = Object.values(sessions)
    .filter((session): session is ScheduleSession => (session?.retainedBy?.mainView ?? 0) > 0);
  if (activeSessions.length !== 1) return undefined;
  return workspaces.find(workspace => workspace.sessionIds.includes(activeSessions[0]!.id));
}

/** Prefer the current Workspace, then the canonical hosted root—not list order. */
export function preferredScheduleWorkspace(
  sessions: Readonly<Record<string, ScheduleSession | undefined>>,
  workspaces: readonly ScheduleWorkspace[],
  canonicalRoot: string,
): ScheduleWorkspace | undefined {
  return activeScheduleWorkspace(sessions, workspaces)
    ?? workspaces.find(workspace => workspace.path === canonicalRoot);
}

function clean(value: string | undefined): string | undefined {
  const normalized = value?.replace(/\s+/g, ' ').trim();
  return normalized === '' ? undefined : normalized;
}

/** Produce the compact, plain-language review shown before a native task save. */
export function scheduleReview(input: ScheduleSummaryInput): { when: string; result: string } {
  const repeat = clean(input.repeat) ?? 'Schedule not selected';
  const details = input.details?.map(clean).filter((value): value is string => value !== undefined) ?? [];
  const date = clean(input.date);
  const time = clean(input.time);
  const zone = clean(input.timeZone);
  const workspace = clean(input.workspace);
  const behaviour = clean(input.sessionBehaviour);
  const timing = [date, time].filter((value): value is string => value !== undefined).join(' at ');
  const when = [repeat, ...details, timing === '' ? undefined : timing, zone === undefined ? undefined : `(${zone})`]
    .filter((value): value is string => value !== undefined)
    .join(' · ');
  const result = workspace === undefined
    ? behaviour ?? 'Result location not selected'
    : behaviour === undefined ? workspace : `${workspace} · ${behaviour}`;
  return { when, result };
}
