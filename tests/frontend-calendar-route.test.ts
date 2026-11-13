import { describe, expect, it } from 'vitest';
import { calendarRouteHash, isCalendarRoute, parseCalendarRoute } from '../apps/frontend/src/features/calendar/route.js';

describe('calendar routes', () => {
  it('round-trips each calendar view using a local calendar date', () => {
    const date = new Date(2026, 10, 13);
    for (const view of ['month', 'week', 'day'] as const) {
      const hash = calendarRouteHash(view, date);
      expect(hash).toBe(`#calendar/${view}/2026-11-13`);
      expect(parseCalendarRoute(hash)).toMatchObject({ view });
      expect(parseCalendarRoute(hash)?.date.getFullYear()).toBe(2026);
      expect(parseCalendarRoute(hash)?.date.getMonth()).toBe(10);
      expect(parseCalendarRoute(hash)?.date.getDate()).toBe(13);
    }
  });

  it('accepts the root default but rejects malformed and impossible dated routes', () => {
    expect(isCalendarRoute('#calendar')).toBe(true);
    for (const hash of [
      '#calendar/year/2026-11-13', '#calendar/week/2026-02-29', '#calendar/day/2026-13-01',
      '#calendar/month/0000-01-01', '#calendar/day/2026-1-01', '#calendar/day/2026-11-13/extra',
    ]) expect(isCalendarRoute(hash)).toBe(false);
  });
});
