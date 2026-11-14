import { boundProxy } from './bound-proxy.js';

export type ScheduleUnknownRecord = Record<string, unknown>;
export type ScheduleComponent = (props: ScheduleUnknownRecord) => unknown;

interface NativeScheduleModule { apply(context: unknown): void }

export const OFFICE_SCHEDULE_COPY = {
  panel: 'Scheduled tasks',
  title: 'Scheduled tasks',
  'new.action': 'New scheduled task',
  'empty.action': 'New scheduled task',
  'host.create': 'Create scheduled task',
  'host.intro': 'Manage the work you want to run on a schedule.',
  'host.emptyDescription': 'Set up a task to run once or repeat when you need it.',
  'host.searchDescription': 'Try a different search or choose another status.',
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
  'delete.title': 'Delete this scheduled task?',
  'delete.description': 'This removes the task and its schedule. Results already delivered to chats stay available.',
  'delete.close': 'Close without deleting',
  'delete.cancel': 'Keep scheduled task',
  'delete.confirm': 'Delete scheduled task',
  'clear.action': 'Clear ended tasks',
  'clear.title': 'Clear {count} ended scheduled tasks?',
  'clear.description': 'This removes the ended tasks from this list. Results already delivered to chats stay available.',
  'clear.confirm': 'Clear ended tasks',
  'toast.deleted': 'Scheduled task deleted.',
  'toast.deleteFailed': 'Scheduled task could not be deleted.',
  'toast.cleared.one': '{count} ended scheduled task cleared.',
  'toast.cleared.other': '{count} ended scheduled tasks cleared.',
  'toast.clearedNone': 'There are no ended scheduled tasks to clear.',
  'toast.clearFailed': 'Ended scheduled tasks could not be cleared.',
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

export function officeScheduleDictionaries<T extends Record<string, Record<string, string>>>(dicts: T): T {
  if (dicts.en === undefined) return dicts;
  return { ...dicts, en: { ...dicts.en, ...OFFICE_SCHEDULE_COPY } };
}

/**
 * Replace only the native main schedule face while keeping the owning plugin's
 * registration order, locale dictionaries, catalogue and every ambient surface.
 * Bound proxies preserve service receivers for unmodified Context methods.
 */
export function applyNativeScheduleBridge(
  context: unknown,
  nativeSchedule: NativeScheduleModule,
  wrapMain: (component: ScheduleComponent) => ScheduleComponent,
): void {
  const ctx = context as { readonly locale: object; readonly slots: object };
  const locale = boundProxy(ctx.locale, {
    overrides: {
      register: (...args: unknown[]) => {
        const register = Reflect.get(ctx.locale, 'register', ctx.locale) as (...values: unknown[]) => unknown;
        if (args[0] === 'schedule.manager' && args.length === 2) {
          args[1] = officeScheduleDictionaries(args[1] as Record<string, Record<string, string>>);
        } else if (args[0] === 'schedule.catalog' && args.length === 2) {
          const dictionaries = args[1] as Record<string, Record<string, string>>;
          args[1] = dictionaries.en === undefined ? dictionaries : {
            ...dictionaries,
            en: { ...dictionaries.en, ...OFFICE_SCHEDULE_CATALOG_COPY },
          };
        }
        return Reflect.apply(register, ctx.locale, args);
      },
    },
  });
  const slots = boundProxy(ctx.slots, {
    overrides: {
      register: (registration: ScheduleUnknownRecord, component: ScheduleComponent) => {
        const register = Reflect.get(ctx.slots, 'register', ctx.slots) as (
          value: ScheduleUnknownRecord,
          face: ScheduleComponent,
        ) => unknown;
        const wrapped = registration.name === 'main' && registration.key === 'schedules'
          ? wrapMain(component)
          : component;
        return Reflect.apply(register, ctx.slots, [registration, wrapped]);
      },
    },
  });
  nativeSchedule.apply(boundProxy(context as object, { overrides: { locale, slots } }));
}
