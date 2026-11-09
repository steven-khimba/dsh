import { describe, expect, it } from 'vitest';
import {
  activeScheduleWorkspace,
  OFFICE_SCHEDULE_CATALOG_COPY,
  officeScheduleDictionaries,
  officeScheduleLabelCatalog,
  preferredScheduleWorkspace,
  scheduleReview,
  workspacePathChoice,
} from '../packages/hosted-office/src/client/schedule-ux-model.js';
import {
  applyNativeScheduleBridge,
  type ScheduleComponent,
} from '../packages/hosted-office/src/client/schedule-ux-bridge.js';

describe('scheduled task UX model', () => {
  it('defaults to the Workspace containing the active main-view Session', () => {
    const workspaces = [
      { path: '/workspace/qwe', title: 'qwe', sessionIds: ['old'] },
      { path: '/workspace/my-workspace', title: 'My workspace', sessionIds: ['current'] },
    ];
    const sessions = {
      old: { id: 'old', retainedBy: { mainView: 0 } },
      current: { id: 'current', retainedBy: { mainView: 1 } },
    };
    expect(activeScheduleWorkspace(sessions, workspaces)).toEqual(workspaces[1]);
  });

  it('does not guess a Workspace when there is no active Session', () => {
    expect(activeScheduleWorkspace({ idle: { id: 'idle', retainedBy: {} } }, [
      { path: '/workspace/qwe', title: 'qwe', sessionIds: ['idle'] },
    ])).toBeUndefined();
  });

  it('does not choose a stale Workspace during a two-reference navigation handover', () => {
    const sessions = {
      old: { id: 'old', retainedBy: { mainView: 1 } },
      next: { id: 'next', retainedBy: { mainView: 1 } },
    };
    const workspaces = [
      { path: '/workspace/old', title: 'Old', sessionIds: ['old'] },
      { path: '/workspace/next', title: 'Next', sessionIds: ['next'] },
    ];
    expect(activeScheduleWorkspace(sessions, workspaces)).toBeUndefined();
  });

  it('uses the canonical hosted root when no Session is active, never the first arbitrary Workspace', () => {
    const workspaces = [
      { path: '/workspace/qwe', title: 'qwe', sessionIds: [] },
      { path: '/workspace', title: 'My workspace', sessionIds: [] },
    ];
    expect(preferredScheduleWorkspace({}, workspaces, '/workspace')).toEqual(workspaces[1]);
  });

  it('builds a readable review with time zone and result location', () => {
    expect(scheduleReview({
      repeat: 'Monday to Friday', time: '09:00', timeZone: 'Europe/Dublin',
      details: ['Interval: 2', 'Days: Monday, Wednesday, Friday'],
      workspace: 'My workspace', sessionBehaviour: 'Create one session and reuse it',
    })).toEqual({
      when: 'Monday to Friday · Interval: 2 · Days: Monday, Wednesday, Friday · 09:00 · (Europe/Dublin)',
      result: 'My workspace · Create one session and reuse it',
    });
  });

  it('includes month-day and custom-rule detail without dropping the time zone', () => {
    expect(scheduleReview({
      repeat: 'Custom', details: ['Day of the month: 15', 'Rule: FREQ=MONTHLY;BYDAY=MO'],
      timeZone: 'Europe/Dublin', workspace: 'My workspace',
    }).when).toBe('Custom · Day of the month: 15 · Rule: FREQ=MONTHLY;BYDAY=MO · (Europe/Dublin)');
  });

  it('uses a linked Session as the result location when no Workspace selector is present', () => {
    expect(scheduleReview({
      repeat: 'Once', time: '09:00', workspace: '', sessionBehaviour: 'Current linked session',
    }).result).toBe('Current linked session');
  });

  it('rewords only the English native dictionary and preserves its other keys', () => {
    const source = { en: { panel: 'Automation tasks', retained: 'keep' }, fr: { panel: 'Automatisations' } };
    const result = officeScheduleDictionaries(source);
    expect(result.en).toMatchObject({ panel: 'Scheduled tasks', retained: 'keep' });
    expect(result.fr).toEqual(source.fr);
    expect(source.en.panel).toBe('Automation tasks');
    expect(OFFICE_SCHEDULE_CATALOG_COPY['trigger.other']).toBe('{count} scheduled tasks');
  });

  it('discovers scheduler controls from every registered locale, not English copy', () => {
    const dictionaries = officeScheduleDictionaries({
      en: {
        'host.create': 'Create', 'new.action': 'New', 'host.createMethod': 'Choose a creation method',
        'host.manualCreate': 'Create manually', 'host.project': 'Linked workspace', 'host.target': 'Run in',
      },
      es: {
        'host.create': 'Crear', 'new.action': 'Nuevo', 'host.createMethod': 'Elegir método de creación',
        'host.manualCreate': 'Configurar manualmente', 'host.project': 'Ejecutar en', 'host.target': 'Comportamiento de sesión',
      },
    });
    const labels = officeScheduleLabelCatalog(dictionaries);
    expect(labels.newTask).toEqual(['New scheduled task', 'Nuevo']);
    expect(labels.moreCreate).toEqual(['More ways to create', 'Elegir método de creación']);
    expect(labels.manualCreate).toEqual(['Set up manually', 'Configurar manualmente']);
    expect(labels.workspace).toEqual(['Where will the result be?', 'Ejecutar en']);
    expect(labels.behaviour).toEqual(['Session behaviour', 'Comportamiento de sesión']);
  });

  it('selects a Workspace by exact path rather than an ambiguous title or prefix', () => {
    expect(workspacePathChoice(['My workspace', '/workspace/my-workspace'], '/workspace/my-workspace')).toBe(true);
    expect(workspacePathChoice(['My workspace', '/workspace/my-workspace-copy'], '/workspace/my-workspace')).toBe(false);
    expect(workspacePathChoice(['My workspace'], '/workspace/my-workspace')).toBe(false);
  });

  it('preserves service receivers and callback props while wrapping native registration', () => {
    const manager = {
      en: { panel: 'Automation tasks', retained: 'keep' },
      es: { panel: 'Automatizaciones', 'new.action': 'Nuevo', 'host.manualCreate': 'Configurar manualmente' },
    };
    const catalog = { en: { 'trigger.label': 'Automation tasks', retained: 'keep' } };
    const registrations: Array<{ config: Record<string, unknown>; component: ScheduleComponent }> = [];
    const locale = {
      dictionaries: [] as unknown[],
      register(this: { dictionaries: unknown[] }, namespace: string, dictionaries: unknown) {
        this.dictionaries.push({ namespace, dictionaries });
        return () => undefined;
      },
    };
    const slots = {
      registry: registrations,
      register(
        this: { registry: typeof registrations },
        config: Record<string, unknown>,
        component: ScheduleComponent,
      ) {
        this.registry.push({ config, component });
        return () => undefined;
      },
    };
    const nativeComponent: ScheduleComponent = props => props;
    const wrappedComponent: ScheduleComponent = props => nativeComponent(props);
    const nativeSchedule = {
      apply(value: unknown) {
        const ctx = value as { locale: typeof locale; slots: typeof slots };
        ctx.locale.register('schedule.manager', manager);
        ctx.locale.register('schedule.catalog', catalog);
        ctx.slots.register({ name: 'main', key: 'schedules' }, nativeComponent);
      },
    };

    applyNativeScheduleBridge({ locale, slots }, nativeSchedule, (component, getLabels) => {
      expect(component).toBe(nativeComponent);
      const labels = getLabels();
      expect(labels.newTask).toEqual(['New scheduled task', 'Nuevo']);
      expect(labels.manualCreate).toEqual(['Set up manually', 'Configurar manualmente']);
      return wrappedComponent;
    });

    expect(locale.dictionaries).toHaveLength(2);
    expect(locale.dictionaries[0]).toMatchObject({
      namespace: 'schedule.manager',
      dictionaries: {
        en: { panel: 'Scheduled tasks', retained: 'keep' },
        es: { panel: 'Automatizaciones', 'new.action': 'Nuevo', 'host.manualCreate': 'Configurar manualmente' },
      },
    });
    expect(locale.dictionaries[1]).toMatchObject({
      namespace: 'schedule.catalog',
      dictionaries: { en: { 'trigger.label': 'Scheduled tasks', retained: 'keep' } },
    });
    expect(registrations[0]?.component).toBe(wrappedComponent);
    const onCreateTask = (request: unknown) => request;
    const props = { onCreateTask, marker: Symbol('request') };
    expect(registrations[0]?.component(props)).toBe(props);
    expect((registrations[0]?.component(props) as typeof props).onCreateTask).toBe(onCreateTask);
  });

  it('updates wrapped scheduler labels even if locale registration follows the slot', () => {
    let labels: (() => ReturnType<typeof officeScheduleLabelCatalog>) | undefined;
    const locale = { register: (_namespace: string, _dictionaries: unknown) => () => undefined };
    const slots = { register: (_registration: Record<string, unknown>, _component: ScheduleComponent) => () => undefined };
    applyNativeScheduleBridge({ locale, slots }, {
      apply(value: unknown) {
        const ctx = value as { locale: typeof locale; slots: typeof slots };
        ctx.slots.register({ name: 'main', key: 'schedules' }, () => null);
        ctx.locale.register('schedule.manager', { es: { 'new.action': 'Nuevo' } });
      },
    }, (component, getLabels) => {
      labels = getLabels;
      return component;
    });
    expect(labels?.().newTask).toEqual(['Nuevo']);
  });
});
