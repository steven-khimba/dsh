export interface MobileShellSession {
  readonly updatedAt: number;
  readonly displayTitle?: string;
  readonly blank?: boolean;
  readonly origin?: 'subagent';
}

export interface MobileShellModel {
  readonly title: string;
  readonly primaryIds: readonly string[];
  readonly moreActive: boolean;
  readonly recent: readonly [string, MobileShellSession][];
}

const panelLabels: Readonly<Record<string, string>> = {
  'office-todo': 'To-Do',
  'office-today': 'Today',
  'estate-properties': 'Properties',
  'estate-people': 'People',
  'office-calendar': 'Calendar',
  schedules: 'Scheduled tasks',
  'dsh-email.workbench': 'Email',
  'office-settings': 'Settings',
  'office-website': 'Website',
};

export function mobileShellModel(
  active: string | null,
  peopleAvailable: boolean,
  sessions: Readonly<Record<string, MobileShellSession | undefined>>,
): MobileShellModel {
  const primaryIds = peopleAvailable
    ? ['office-today', 'estate-properties', 'estate-people']
    : ['office-today', 'estate-properties'];
  return {
    title: active === null ? 'My workspace' : panelLabels[active] ?? 'DSH Office',
    primaryIds,
    moreActive: active !== null && !primaryIds.includes(active),
    recent: Object.entries(sessions)
      .filter((entry): entry is [string, MobileShellSession] => entry[1] !== undefined && entry[1].origin !== 'subagent' && entry[1].blank !== true)
      .toSorted((left, right) => right[1].updatedAt - left[1].updatedAt)
      .slice(0, 3),
  };
}
