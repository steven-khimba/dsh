import { describe, expect, it, vi } from 'vitest';
import { createCalendarClient } from '../apps/frontend/src/adapters/calendar-client.js';
import { createOfficeClient } from '../apps/frontend/src/adapters/office-client.js';

const source = {
  id: 'google-work', name: 'Work', provider: 'google' as const, account: 'steven@example.com',
  color: '#2878d0', readOnly: false as const, mock: true as const,
};
const event = {
  id: 'event-1', calendarId: source.id, title: 'Viewing', start: '2026-11-13T09:00:00.000Z',
  end: '2026-11-13T09:30:00.000Z', allDay: false, revision: 1,
  createdAt: '2026-11-12T10:00:00.000Z', updatedAt: '2026-11-12T10:00:00.000Z', mock: true as const,
};
const response = (body: unknown, init: ResponseInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json');
  headers.set('x-office-organisation', 'org-a');
  return new Response(init.status === 204 ? null : JSON.stringify(body), { ...init, headers });
};

describe('frontend calendar client', () => {
  it('uses one organisation-bound request for the initial view and exact refresh query shapes', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ sources: [source], events: [event] }))
      .mockResolvedValueOnce(response({ sources: [source] }))
      .mockResolvedValueOnce(response({ events: [event] }));
    const office = createOfficeClient({ fetchImpl, organisationId: 'org-a' });
    const calendar = createCalendarClient(office);

    await expect(calendar.initial({
      start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z',
    })).resolves.toEqual({ sources: [source], events: [event] });
    await expect(calendar.sources()).resolves.toEqual([source]);
    await expect(calendar.events({
      start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z', calendars: ['google-work', 'outlook-home'],
    })).resolves.toEqual([event]);

    expect(fetchImpl.mock.calls[0]?.[0]).toBe('/api/calendar-mock/initial?start=2026-11-01T00%3A00%3A00.000Z&end=2026-12-01T00%3A00%3A00.000Z');
    expect(fetchImpl.mock.calls[1]?.[0]).toBe('/api/calendar-mock/sources');
    expect(fetchImpl.mock.calls[2]?.[0]).toBe('/api/calendar-mock/events?start=2026-11-01T00%3A00%3A00.000Z&end=2026-12-01T00%3A00%3A00.000Z&calendar=google-work&calendar=outlook-home');
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get('x-office-organisation')).toBe('org-a');
  });

  it('does not request all calendars when the explicit selection is empty', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const calendar = createCalendarClient(createOfficeClient({ fetchImpl, organisationId: 'org-a' }));
    await expect(calendar.events({ start: event.start, end: event.end, calendars: [] })).resolves.toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends create, update, and delete bodies expected by the mock endpoint', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ event }))
      .mockResolvedValueOnce(response({ event: { ...event, title: 'Updated', revision: 2 } }))
      .mockResolvedValueOnce(response(null, { status: 204 }));
    const calendar = createCalendarClient(createOfficeClient({ fetchImpl, organisationId: 'org-a' }));
    const fields = { calendarId: source.id, title: event.title, start: event.start, end: event.end, allDay: false };

    await calendar.create(fields);
    await calendar.update(event.id, 1, { ...fields, title: 'Updated' });
    await calendar.delete(event.id, 2);

    expect(fetchImpl.mock.calls.map(call => call[1]?.method)).toEqual(['POST', 'PATCH', 'DELETE']);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual(fields);
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toEqual({ expectedRevision: 1, ...fields, title: 'Updated' });
    expect(JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body))).toEqual({ expectedRevision: 2 });
  });

  it('preserves the current event supplied by a revision conflict', async () => {
    const current = { ...event, revision: 3, title: 'Changed elsewhere' };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response({
      error: { code: 'revision_conflict', message: 'The event changed.', current },
    }, { status: 409 }));
    const calendar = createCalendarClient(createOfficeClient({ fetchImpl, organisationId: 'org-a' }));

    await expect(calendar.update(event.id, 1, {
      calendarId: source.id, title: event.title, start: event.start, end: event.end,
    })).rejects.toMatchObject({ code: 'revision_conflict', current });
  });
});
