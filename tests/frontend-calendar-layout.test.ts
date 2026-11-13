import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type CalendarEvent } from '../apps/frontend/src/adapters/calendar-client.js';
import { layoutTimedEvents } from '../apps/frontend/src/features/calendar/CalendarPage.js';

const originalTimeZone = process.env['TZ'];

const calendarEvent = (id: string, start: string, end: string): CalendarEvent => ({
  id,
  calendarId: 'calendar',
  title: id,
  start,
  end,
  allDay: false,
  revision: 1,
  createdAt: start,
  updatedAt: start,
  mock: true,
});

describe('calendar timed layout', () => {
  beforeAll(() => { process.env['TZ'] = 'Europe/Dublin'; });
  afterAll(() => {
    if (originalTimeZone === undefined) delete process.env['TZ'];
    else process.env['TZ'] = originalTimeZone;
  });

  it('assigns overlapping events to readable parallel lanes', () => {
    const segments = layoutTimedEvents(new Date(2026, 10, 16), [
      calendarEvent('briefing', '2026-11-16T09:00:00Z', '2026-11-16T10:00:00Z'),
      calendarEvent('viewing', '2026-11-16T09:30:00Z', '2026-11-16T10:30:00Z'),
      calendarEvent('follow-up', '2026-11-16T11:00:00Z', '2026-11-16T11:30:00Z'),
    ]);

    expect(segments.map(segment => ({ id: segment.event.id, column: segment.column, columns: segment.columns }))).toEqual([
      { id: 'briefing', column: 0, columns: 2 },
      { id: 'viewing', column: 1, columns: 2 },
      { id: 'follow-up', column: 0, columns: 1 },
    ]);
  });

  it('clips cross-midnight events at the visible day boundary', () => {
    const [segment] = layoutTimedEvents(new Date(2026, 10, 16), [
      calendarEvent('late-call', '2026-11-16T23:30:00Z', '2026-11-17T00:30:00Z'),
    ]);

    expect(segment).toMatchObject({ startsBefore: false, endsAfter: true });
    expect(segment?.top).toBeCloseTo((23.5 / 24) * 100);
    expect(segment?.height).toBeCloseTo((0.5 / 24) * 100);
  });

  it('positions events by local wall-clock time across the spring clock change', () => {
    const [segment] = layoutTimedEvents(new Date(2026, 2, 29), [
      calendarEvent('spring-viewing', '2026-03-29T08:00:00Z', '2026-03-29T09:00:00Z'),
    ]);

    expect(segment?.top).toBeCloseTo((9 / 24) * 100);
    expect(segment?.height).toBeCloseTo((1 / 24) * 100);
  });
});
