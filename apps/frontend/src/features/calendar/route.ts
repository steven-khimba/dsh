export type CalendarView = 'month' | 'week' | 'day';

export interface CalendarRoute {
  readonly view: CalendarView;
  readonly date: Date;
}

const calendarRoute = /^#calendar\/(month|week|day)\/(\d{4})-(\d{2})-(\d{2})$/u;
const calendarEventRoute = /^#calendar\/event\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/iu;

export function calendarEventId(hash: string): string | undefined { return calendarEventRoute.exec(hash)?.[1]; }

export function parseCalendarRoute(hash: string): CalendarRoute | undefined {
  const match = calendarRoute.exec(hash);
  if (!match) return undefined;
  const view = match[1] as CalendarView;
  const year = Number(match[2]), month = Number(match[3]), day = Number(match[4]);
  if (year === 0 || month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const date = new Date(0);
  date.setHours(0, 0, 0, 0);
  date.setFullYear(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return undefined;
  return { view, date };
}

export function calendarRouteHash(view: CalendarView, date: Date): string {
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `#calendar/${view}/${year}-${month}-${day}`;
}

export function isCalendarRoute(hash: string): boolean {
  return hash === '#calendar' || parseCalendarRoute(hash) !== undefined || calendarEventId(hash) !== undefined;
}
