import { describe, expect, it, vi } from 'vitest';
import {
  applyNativeScheduleBridge,
  OFFICE_SCHEDULE_CATALOG_COPY,
  OFFICE_SCHEDULE_COPY,
  officeScheduleDictionaries,
  type ScheduleComponent,
} from '../packages/hosted-office/src/client/schedule-ux-bridge.js';

describe('native schedule registration bridge', () => {
  it('rewords only the English manager dictionary and preserves every other entry', () => {
    const source = {
      en: { panel: 'Automation tasks', retained: 'keep' },
      fr: { panel: 'Automatisations' },
    };
    const result = officeScheduleDictionaries(source);

    expect(result.en).toMatchObject({ panel: 'Scheduled tasks', retained: 'keep' });
    expect(result.fr).toEqual(source.fr);
    expect(source.en.panel).toBe('Automation tasks');
    expect(OFFICE_SCHEDULE_CATALOG_COPY['trigger.other']).toBe('{count} scheduled tasks');
    expect(OFFICE_SCHEDULE_COPY['delete.confirm']).toBe('Delete scheduled task');
    expect(OFFICE_SCHEDULE_COPY['delete.description']).toContain('delivered to chats stay available');
    expect(OFFICE_SCHEDULE_COPY['toast.deleted']).toBe('Scheduled task deleted.');
    expect(OFFICE_SCHEDULE_COPY['host.target']).toBe('Send results to');
    expect(OFFICE_SCHEDULE_COPY['host.targetNewOnce']).toBe('One chat');
    expect(OFFICE_SCHEDULE_COPY['host.targetNew']).toBe('A new chat each time');
    expect(OFFICE_SCHEDULE_COPY['rule.title']).toBe('Schedule');
    expect(OFFICE_SCHEDULE_COPY['guided.details']).toBe('Details');
    expect(OFFICE_SCHEDULE_COPY['guided.schedule']).toBe('Schedule');
    expect(OFFICE_SCHEDULE_COPY['guided.next']).toBe('Next');
  });

  it('wraps only main:schedules and preserves service receivers and callback props', () => {
    const manager = { en: { panel: 'Automation tasks', retained: 'keep' } };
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
    const main: ScheduleComponent = props => props;
    const chatCard: ScheduleComponent = props => props;
    const detail: ScheduleComponent = props => props;
    const wrapped: ScheduleComponent = props => main(props);
    const wrapMain = vi.fn(() => wrapped);

    applyNativeScheduleBridge({ locale, slots }, {
      apply(value: unknown) {
        const ctx = value as { locale: typeof locale; slots: typeof slots };
        ctx.locale.register('schedule.manager', manager);
        ctx.locale.register('schedule.catalog', catalog);
        ctx.slots.register({ name: 'main', key: 'schedules' }, main);
        ctx.slots.register({ name: 'conversation.chat.turnTail', id: 'schedule-created' }, chatCard);
        ctx.slots.register({ name: 'sidebar.right.pane.tab', key: 'schedule-task' }, detail);
      },
    }, wrapMain);

    expect(wrapMain).toHaveBeenCalledExactlyOnceWith(main);
    expect(registrations.map(entry => entry.component)).toEqual([wrapped, chatCard, detail]);
    expect(locale.dictionaries).toEqual([
      {
        namespace: 'schedule.manager',
        dictionaries: { en: expect.objectContaining({
          panel: 'Scheduled tasks',
          retained: 'keep',
          'host.manualCreate': 'New scheduled task',
          'detail.name': 'Name',
          'detail.instruction': 'Instructions',
        }) },
      },
      {
        namespace: 'schedule.catalog',
        dictionaries: { en: expect.objectContaining({ 'trigger.label': 'Scheduled tasks', retained: 'keep' }) },
      },
    ]);

    const onCreateTask = (request: unknown) => request;
    const props = { onCreateTask, marker: Symbol('controller') };
    expect(registrations[0]?.component(props)).toBe(props);
    expect((registrations[0]?.component(props) as typeof props).onCreateTask).toBe(onCreateTask);
  });

  it('leaves dictionaries without English entries untouched', () => {
    const manager = { fr: { panel: 'Automatisations' } };
    const registered = vi.fn();
    const context = {
      locale: { register: registered },
      slots: { register: vi.fn() },
    };

    applyNativeScheduleBridge(context, {
      apply(value: unknown) {
        (value as typeof context).locale.register('schedule.manager', manager);
      },
    }, component => component);

    expect(registered).toHaveBeenCalledWith('schedule.manager', manager);
  });
});
