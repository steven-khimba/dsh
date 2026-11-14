import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type CalendarEvent } from '../apps/frontend/src/adapters/calendar-client.js';
import { calendarAllDayContinuation, calendarEditorEndValue, calendarEditorInstants, calendarEditorStartValue, calendarEventDayBounds, calendarEventsInRange, calendarFetchRange, layoutTimedEvents } from '../apps/frontend/src/features/calendar/CalendarPage.js';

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

  it('rejects a nonexistent local time during the spring clock change', () => {
    expect(() => calendarEditorInstants({
      start: '2027-03-28T01:30', end: '2027-03-28T02:30', allDay: false,
    })).toThrow('Choose a valid local date and time.');
  });

  it('preserves an unchanged instant on either side of an overlapping local time', () => {
    const original = { start: '2026-10-25T00:30:00.000Z', end: '2026-10-25T02:30:00.000Z' };
    expect(calendarEditorInstants({
      start: '2026-10-25T01:30', end: '2026-10-25T02:30', allDay: false, original,
    })).toEqual(original);
  });

  it('keeps an all-day event end as the exclusive next midnight', () => {
    const original = { start: '2026-11-13T00:00:00.000Z', end: '2026-11-14T00:00:00.000Z' };
    expect(calendarEditorInstants({
      start: '2026-11-13T00:00', end: '2026-11-13T00:00', allDay: true, original,
    })).toEqual(original);
    expect(calendarEditorEndValue({ allDay: true, end: original.end })).toBe('2026-11-13T00:00');
  });

  it('preserves a legacy inclusive all-day end until its date changes', () => {
    const legacy = { start: '2026-11-13T00:00:00.000Z', end: '2026-11-13T23:59:59.000Z' };
    expect(calendarEditorEndValue({ allDay: true, end: legacy.end })).toBe('2026-11-13T00:00');
    expect(calendarEditorInstants({
      start: '2026-11-13T00:00', end: '2026-11-13T00:00', allDay: true, original: legacy,
    })).toEqual(legacy);
    expect(calendarEditorInstants({
      start: '2026-11-14T00:00', end: '2026-11-14T00:00', allDay: true, original: legacy,
    })).toEqual({ start: '2026-11-14T00:00:00.000Z', end: '2026-11-15T00:00:00.000Z' });
  });

  it('does not shift unusual all-day instants during an unrelated edit', () => {
    const original = { start: '2026-07-13T00:00:00.000Z', end: '2026-07-14T00:00:00.000Z' };
    expect(calendarEditorStartValue({ allDay: true, start: original.start })).toBe('2026-07-13T00:00');
    expect(calendarEditorEndValue({ allDay: true, end: original.end })).toBe('2026-07-13T00:00');
    expect(calendarEditorInstants({
      start: '2026-07-13T00:00', end: '2026-07-13T00:00', allDay: true, original,
    })).toEqual(original);
    const bounds = calendarEventDayBounds({ allDay: true, ...original });
    expect([bounds.first.getFullYear(), bounds.first.getMonth(), bounds.first.getDate()]).toEqual([2026, 6, 13]);
    expect([bounds.last.getFullYear(), bounds.last.getMonth(), bounds.last.getDate()]).toEqual([2026, 6, 13]);
    expect(calendarAllDayContinuation({ allDay: true, ...original }, new Date(2026, 6, 13)))
      .toEqual({ startsBefore: false, endsAfter: false });
  });

  it('keeps a changed one-day summer event to one inclusive calendar date', () => {
    const original = { start: '2026-07-13T00:00:00.000Z', end: '2026-07-14T00:00:00.000Z' };
    expect(calendarEditorInstants({
      start: '2026-07-14T00:00', end: '2026-07-14T00:00', allDay: true, original,
    })).toEqual({ start: '2026-07-14T00:00:00.000Z', end: '2026-07-15T00:00:00.000Z' });
  });

  it('shows the same canonical all-day event on the same date in Dublin and New York', () => {
    const event = { allDay: true, start: '2026-07-13T00:00:00.000Z', end: '2026-07-14T00:00:00.000Z' };
    for (const timeZone of ['Europe/Dublin', 'America/New_York']) {
      process.env['TZ'] = timeZone;
      expect(calendarEditorStartValue(event)).toBe('2026-07-13T00:00');
      expect(calendarEditorEndValue(event)).toBe('2026-07-13T00:00');
      const bounds = calendarEventDayBounds(event);
      expect([bounds.first.getFullYear(), bounds.first.getMonth(), bounds.first.getDate()]).toEqual([2026, 6, 13]);
      expect([bounds.last.getFullYear(), bounds.last.getMonth(), bounds.last.getDate()]).toEqual([2026, 6, 13]);
    }
  });

  it('recovers old local-midnight all-day dates independently of the viewing timezone', () => {
    const legacyDublinSummer = { allDay: true, start: '2026-07-12T23:00:00.000Z', end: '2026-07-13T23:00:00.000Z' };
    const legacyNewYorkDst = { allDay: true, start: '2026-03-08T05:00:00.000Z', end: '2026-03-09T04:00:00.000Z' };
    for (const timeZone of ['Europe/Dublin', 'America/New_York']) {
      process.env['TZ'] = timeZone;
      expect(calendarEditorStartValue(legacyDublinSummer)).toBe('2026-07-13T00:00');
      expect(calendarEditorEndValue(legacyDublinSummer)).toBe('2026-07-13T00:00');
      expect(calendarEditorStartValue(legacyNewYorkDst)).toBe('2026-03-08T00:00');
      expect(calendarEditorEndValue(legacyNewYorkDst)).toBe('2026-03-08T00:00');
    }
  });

  it('uses the authored date when a legacy endpoint still contains its original offset', () => {
    const legacyWithOffset = { allDay: true, start: '2026-07-13T00:00:00+14:00', end: '2026-07-14T00:00:00+14:00' };
    expect(calendarEditorStartValue(legacyWithOffset)).toBe('2026-07-13T00:00');
    expect(calendarEditorEndValue(legacyWithOffset)).toBe('2026-07-13T00:00');
  });

  it('fetches a UTC+12 legacy date at the UTC-12 query boundary without retaining padding-only timed events', () => {
    process.env['TZ'] = 'Etc/GMT+12';
    const visible = { start: '2026-07-13T12:00:00.000Z', end: '2026-07-14T12:00:00.000Z' };
    const fetch = calendarFetchRange(visible);
    expect(fetch).toEqual({ start: '2026-07-12T12:00:00.000Z', end: '2026-07-15T12:00:00.000Z' });

    const legacy = { ...calendarEvent('legacy-plus-12', '2026-07-12T12:00:00.000Z', '2026-07-13T12:00:00.000Z'), allDay: true };
    const paddingOnly = calendarEvent('padding-only', '2026-07-12T13:00:00.000Z', '2026-07-12T14:00:00.000Z');
    const fetched = [legacy, paddingOnly].filter(event => Date.parse(event.end) > Date.parse(fetch.start) && Date.parse(event.start) < Date.parse(fetch.end));
    expect(fetched.map(event => event.id)).toEqual(['legacy-plus-12', 'padding-only']);
    expect(calendarEventsInRange(fetched, visible).map(event => event.id)).toEqual(['legacy-plus-12']);
    expect(calendarEditorStartValue(legacy)).toBe('2026-07-13T00:00');
  });
});
