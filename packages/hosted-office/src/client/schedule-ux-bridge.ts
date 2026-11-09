import { OFFICE_SCHEDULE_CATALOG_COPY, officeScheduleDictionaries, officeScheduleLabelCatalog, type ScheduleLabelCatalog } from './schedule-ux-model.js';

export type ScheduleUnknownRecord = Record<string, unknown>;
export type ScheduleComponent = (props: ScheduleUnknownRecord) => unknown;

interface NativeScheduleModule { apply(context: unknown): void }

function bindProxy<T extends object>(target: T, overrides: Partial<Record<PropertyKey, unknown>>): T {
  return new Proxy(target, {
    get(object, key) {
      if (Object.prototype.hasOwnProperty.call(overrides, key)) return overrides[key];
      const value = Reflect.get(object, key, object);
      return typeof value === 'function' ? value.bind(object) : value;
    },
  });
}

/**
 * Run native schedule registration through receiver-safe presentation seams.
 * Every unmodified Context method remains bound to its owning service.
 */
export function applyNativeScheduleBridge(
  context: unknown,
  nativeSchedule: NativeScheduleModule,
  wrapMain: (component: ScheduleComponent, labels: () => ScheduleLabelCatalog) => ScheduleComponent,
): void {
  const ctx = context as { readonly locale: object; readonly slots: object };
  let managerLabels = officeScheduleLabelCatalog({});
  const locale = bindProxy(ctx.locale, {
    register: (...args: unknown[]) => {
      const register = Reflect.get(ctx.locale, 'register', ctx.locale) as (...values: unknown[]) => unknown;
      if (args[0] === 'schedule.manager' && args.length === 2) {
        args[1] = officeScheduleDictionaries(args[1] as Record<string, Record<string, string>>);
        managerLabels = officeScheduleLabelCatalog(args[1] as Record<string, Record<string, string>>);
      } else if (args[0] === 'schedule.catalog' && args.length === 2) {
        const dictionaries = args[1] as Record<string, Record<string, string>>;
        args[1] = dictionaries.en === undefined ? dictionaries : {
          ...dictionaries,
          en: { ...dictionaries.en, ...OFFICE_SCHEDULE_CATALOG_COPY },
        };
      }
      return Reflect.apply(register, ctx.locale, args);
    },
  });
  const slots = bindProxy(ctx.slots, {
    register: (registration: ScheduleUnknownRecord, component: ScheduleComponent) => {
      const register = Reflect.get(ctx.slots, 'register', ctx.slots) as (
        value: ScheduleUnknownRecord,
        face: ScheduleComponent,
      ) => unknown;
      const wrapped = registration.name === 'main' && registration.key === 'schedules'
        ? wrapMain(component, () => managerLabels)
        : component;
      return Reflect.apply(register, ctx.slots, [registration, wrapped]);
    },
  });
  nativeSchedule.apply(bindProxy(context as object, { locale, slots }));
}
