import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { handleMockCalendarRequest } from '../apps/gateway/src/calendar-mock.js';
import { mockCalendarTools } from '../packages/hosted-office/src/mock-calendar.js';

const exec = { signal: new AbortController().signal } as any;
const officePersona = readFileSync('runtime/persona.mjs', 'utf8');

function realOwnerRequest() {
  const values = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  const transaction = {
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async (key: string, value: unknown) => { values.set(key, structuredClone(value)); },
    delete: async (key: string) => values.delete(key),
  };
  const storage = {
    ...transaction,
    transaction<T>(closure: (store: typeof transaction) => Promise<T>): Promise<T> {
      const result = chain.then(() => closure(transaction));
      chain = result.catch(() => undefined);
      return result;
    },
  };
  return async (path: string, options: any): Promise<any> => {
    const response = await handleMockCalendarRequest(new Request(`http://office.internal${path}`, {
      method: options.method ?? 'GET',
      headers: options.body === undefined ? {} : { 'content-type': 'application/json' },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    }), storage);
    const value = response.status === 204 ? {} : await response.json() as any;
    if (!response.ok) throw new Error(value.error?.message ?? `Calendar request failed (${response.status}).`);
    return value;
  };
}

describe('hosted mock calendar tools', () => {
  it('exposes full synthetic-calendar CRUD without changing provider tool scope', () => {
    const tools = mockCalendarTools();
    expect(tools.map(tool => tool.name)).toEqual([
      'calendar_sources', 'calendar_events', 'calendar_event', 'calendar_create', 'calendar_update', 'calendar_delete',
    ]);
    const create = tools.find(tool => tool.name === 'calendar_create') as any;
    expect(create.parameters.properties.start.description).toContain('UTC midnight');
    expect(create.parameters.properties.end.description).toContain('Exclusive');
    expect(create.parameters.properties.all_day.description).toContain('timezone-independent calendar dates');
    expect(officePersona).toContain('private synthetic calendar is the only exception');
    expect(officePersona).toContain('only in sources returned with readOnly false');
    expect(officePersona).toContain('Never describe a mock-calendar change as a Google or Outlook provider change');
    expect(officePersona).toContain('real provider calendars and files are read-only');
  });

  it('cannot use agent tools to bypass a read-only source', async () => {
    const tools = mockCalendarTools(realOwnerRequest());
    const find = (name: string) => tools.find(tool => tool.name === name)!;
    const listed = await find('calendar_events').execute({
      start: '2026-11-01T00:00:00Z', end: '2027-01-01T00:00:00Z', calendar_ids: ['mock-outlook-team'],
    }, exec) as any;
    const agencyEvent = listed.events[0];
    expect(agencyEvent).toMatchObject({ calendarId: 'mock-outlook-team', revision: 1 });

    await expect(find('calendar_create').execute({
      calendar_id: 'mock-outlook-team', title: 'Agent bypass',
      start: '2026-11-20T09:00:00Z', end: '2026-11-20T10:00:00Z',
    }, exec)).rejects.toThrow('read-only');
    await expect(find('calendar_update').execute({
      event_id: agencyEvent.id, expected_revision: agencyEvent.revision, title: 'Agent bypass',
    }, exec)).rejects.toThrow('read-only');
    await expect(find('calendar_delete').execute({
      event_id: agencyEvent.id, expected_revision: agencyEvent.revision,
    }, exec)).rejects.toThrow('read-only');
  });

  it('maps bounded reads and writes to the private mock endpoint', async () => {
    const request = vi.fn(async (_path: string, _options: unknown): Promise<any> => ({ event: { revision: 1 } }));
    const tools = mockCalendarTools(request);
    const find = (name: string) => tools.find(tool => tool.name === name)!;

    await find('calendar_events').execute({
      start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z', calendar_ids: ['mock-google-primary', 'mock-outlook-team'],
    }, exec);
    expect(request.mock.calls.at(-1)).toEqual([
      '/calendar-mock/events?start=2026-11-01T00%3A00%3A00Z&end=2026-12-01T00%3A00%3A00Z&calendar=mock-google-primary&calendar=mock-outlook-team',
      expect.objectContaining({ signal: exec.signal }),
    ]);

    await find('calendar_create').execute({
      calendar_id: 'mock-google-primary', title: 'Created by agent',
      start: '2026-11-20T09:00:00Z', end: '2026-11-20T10:00:00Z', all_day: false,
    }, exec);
    expect(request.mock.calls.at(-1)).toEqual(['/calendar-mock/events', {
      method: 'POST', signal: exec.signal,
      body: { calendarId: 'mock-google-primary', title: 'Created by agent', start: '2026-11-20T09:00:00Z', end: '2026-11-20T10:00:00Z', allDay: false },
    }]);

    const eventId = '123e4567-e89b-42d3-a456-426614174000';
    await find('calendar_update').execute({ event_id: eventId, expected_revision: 2, title: 'Changed' }, exec);
    expect(request.mock.calls.at(-1)).toEqual([`/calendar-mock/events/${eventId}`, {
      method: 'PATCH', signal: exec.signal, body: { expectedRevision: 2, title: 'Changed' },
    }]);

    await expect(find('calendar_delete').execute({ event_id: eventId, expected_revision: 3 }, exec))
      .resolves.toEqual({ deleted: true, eventId });
    expect(request.mock.calls.at(-1)).toEqual([`/calendar-mock/events/${eventId}`, {
      method: 'DELETE', signal: exec.signal, body: { expectedRevision: 3 },
    }]);
  });

  it('creates all-day dates through the agent contract without applying the supplied offset', async () => {
    const tools = mockCalendarTools(realOwnerRequest());
    const create = tools.find(tool => tool.name === 'calendar_create')!;
    const result = await create.execute({
      calendar_id: 'mock-google-primary', title: 'Agent-created leave', all_day: true,
      start: '2026-07-13T00:00:00+01:00', end: '2026-07-14T00:00:00+01:00',
    }, exec) as any;
    expect(result.event).toMatchObject({
      start: '2026-07-13T00:00:00.000Z', end: '2026-07-14T00:00:00.000Z', allDay: true,
    });
  });

  it('rejects event ids before sending a request', async () => {
    const request = vi.fn(async (): Promise<any> => ({}));
    const tool = mockCalendarTools(request).find(candidate => candidate.name === 'calendar_event')!;
    await expect(tool.execute({ event_id: '../real-provider-event' }, exec)).rejects.toThrow('Calendar event id is invalid');
    expect(request).not.toHaveBeenCalled();
  });
});
