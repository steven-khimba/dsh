import { describe, expect, it } from 'vitest';
import { mobileShellModel } from '../packages/hosted-office/src/client/mobile-shell.js';

describe('mobile shell navigation model', () => {
  it('keeps work destinations primary and groups supporting destinations under More', () => {
    expect(mobileShellModel('estate-people', true, {})).toMatchObject({
      title: 'People',
      primaryIds: ['office-today', 'estate-properties', 'estate-people'],
      moreActive: false,
    });
    expect(mobileShellModel('office-calendar', true, {})).toMatchObject({ title: 'Calendar', moreActive: true });
    expect(mobileShellModel(null, false, {})).toMatchObject({
      title: 'My workspace',
      primaryIds: ['office-today', 'estate-properties'],
      moreActive: false,
    });
  });

  it('never marks More active for a primary People destination', () => {
    const destinations = [
      'office-today',
      'estate-properties',
      'estate-people',
      'office-calendar',
      'dsh-email.workbench',
      'schedules',
      'office-settings',
    ] as const;

    for (const active of destinations) {
      const model = mobileShellModel(active, true, {});
      const selected = [
        ...model.primaryIds.filter(id => id === active),
        ...(model.moreActive ? ['more'] : []),
      ];
      expect(selected, active).toHaveLength(1);
    }
  });

  it('shows every user conversation newest first and excludes blank and subagent sessions', () => {
    const model = mobileShellModel(null, true, {
      old: { updatedAt: 1, displayTitle: 'Old' },
      newest: { updatedAt: 5, displayTitle: 'Newest' },
      blank: { updatedAt: 9, blank: true },
      agent: { updatedAt: 8, origin: 'subagent' },
      second: { updatedAt: 4 },
      third: { updatedAt: 3 },
      fourth: { updatedAt: 2 },
    });
    expect(model.conversations.map(([id]) => id)).toEqual(['newest', 'second', 'third', 'fourth', 'old']);
  });

  it('projects the retained conversation title into the mobile top bar', () => {
    expect(mobileShellModel(null, true, {
      older: { updatedAt: 2, displayTitle: 'Older chat' },
      active: { updatedAt: 1, displayTitle: 'Current valuation notes', retainedBy: { mainView: 1 } },
    }).title).toBe('Current valuation notes');
    expect(mobileShellModel(null, true, {
      blank: { updatedAt: 2, displayTitle: 'Draft title', blank: true, retainedBy: { mainView: 1 } },
    }).title).toBe('My workspace');
  });
});
