export const WORKSPACE_SCREEN_PARAMETER = 'screen';

export interface WorkspaceScreenRoute {
  section: string;
  destination: string;
}

export interface ParsedWorkspaceScreen {
  present: boolean;
  route: WorkspaceScreenRoute | null;
}

const sectionPattern = /^[a-z][a-z-]{0,31}$/u;
const destinationPattern = /^[A-Za-z0-9][A-Za-z0-9_.:%/-]{0,1023}$/u;

function validDestination(value: string): boolean {
  if (!destinationPattern.test(value)) return false;
  const segments = value.split('/');
  if (segments.some(segment => !segment)) return false;
  return segments.every(segment => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    return decoded !== '.' && decoded !== '..' && !decoded.includes('/') && !decoded.includes('\\')
      && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(decoded);
  });
}

/** Read only DSH's screen query parameter, leaving Harness-owned URL state alone. */
export function parseWorkspaceScreen(href: string): ParsedWorkspaceScreen {
  const url = new URL(href);
  const present = url.searchParams.has(WORKSPACE_SCREEN_PARAMETER);
  const value = url.searchParams.get(WORKSPACE_SCREEN_PARAMETER);
  if (!present || value === null || !validDestination(value)) return { present, route: null };
  const section = value.split('/', 1)[0];
  if (!section || !sectionPattern.test(section)) return { present, route: null };
  return { present: true, route: { section, destination: `#${value}` } };
}

/** Build a same-document URL while preserving unrelated query and fragment state. */
export function workspaceScreenHref(href: string, destination: string | null): string {
  const url = new URL(href);
  if (destination === null) url.searchParams.delete(WORKSPACE_SCREEN_PARAMETER);
  else {
    const value = destination.startsWith('#') ? destination.slice(1) : '';
    if (!validDestination(value)) throw new Error('Invalid workspace screen destination.');
    url.searchParams.set(WORKSPACE_SCREEN_PARAMETER, value);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

/** Destination represented by a selected workspace panel; null is native Conversation. */
export function workspacePanelDestination(
  panel: string | null,
  destinations: ReadonlyMap<string, string>,
): string | null | undefined {
  if (panel === null) return null;
  if (panel === 'schedules') return '#scheduled';
  if (panel === 'dsh-email.workbench') return '#email';
  if (panel.startsWith('dsh-email.shared.')) {
    const mailboxId = panel.slice('dsh-email.shared.'.length);
    return /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u.test(mailboxId) ? `#email/${mailboxId}` : undefined;
  }
  const sections: Readonly<Record<string, string>> = {
    'office-todo': 'todo',
    'office-calendar': 'calendar',
    'office-today': 'today',
    'estate-properties': 'properties',
    'estate-people': 'people',
    'office-settings': 'settings',
    'office-website': 'website',
    'office-agency-brand': 'agency-brand',
  };
  const section = sections[panel];
  if (section === undefined) return undefined;
  return destinations.get(section) ?? `#${section}`;
}
