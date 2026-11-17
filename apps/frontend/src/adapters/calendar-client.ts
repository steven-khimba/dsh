import type { OfficeClient } from './office-client.js';

export type CalendarProvider = 'google' | 'outlook';

export interface CalendarSource {
  readonly id: string;
  readonly name: string;
  readonly provider: CalendarProvider;
  readonly account: string;
  readonly color: string;
  readonly readOnly: boolean;
  readonly mock: true;
}

export interface CalendarEvent {
  readonly id: string;
  readonly calendarId: string;
  readonly title: string;
  readonly start: string;
  readonly end: string;
  readonly allDay: boolean;
  readonly location?: string;
  readonly notes?: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly mock: true;
}

export interface CalendarEventFields {
  readonly calendarId: string;
  readonly title: string;
  readonly start: string;
  readonly end: string;
  readonly allDay?: boolean;
  readonly location?: string;
  readonly notes?: string;
}

export interface CalendarClient {
  initial(input: { readonly start: string; readonly end: string }, signal?: AbortSignal): Promise<{
    readonly sources: readonly CalendarSource[];
    readonly events: readonly CalendarEvent[];
  }>;
  sources(signal?: AbortSignal): Promise<readonly CalendarSource[]>;
  events(input: { readonly start: string; readonly end: string; readonly calendars?: readonly string[] }, signal?: AbortSignal): Promise<readonly CalendarEvent[]>;
  event(id: string, signal?: AbortSignal): Promise<CalendarEvent>;
  create(fields: CalendarEventFields, signal?: AbortSignal): Promise<CalendarEvent>;
  update(id: string, expectedRevision: number, fields: CalendarEventFields, signal?: AbortSignal): Promise<CalendarEvent>;
  delete(id: string, expectedRevision: number, signal?: AbortSignal): Promise<void>;
  dispose(): void;
}

export class CalendarClientError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = 'CalendarClientError';
  }
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): value is string => typeof value === 'string';

function isSource(value: unknown): value is CalendarSource {
  const item = object(value);
  return item !== undefined && text(item['id']) && text(item['name'])
    && (item['provider'] === 'google' || item['provider'] === 'outlook')
    && text(item['account']) && text(item['color']) && typeof item['readOnly'] === 'boolean' && item['mock'] === true;
}

function isEvent(value: unknown): value is CalendarEvent {
  const item = object(value);
  return item !== undefined && text(item['id']) && text(item['calendarId']) && text(item['title'])
    && text(item['start']) && text(item['end']) && typeof item['allDay'] === 'boolean'
    && (item['location'] === undefined || text(item['location']))
    && (item['notes'] === undefined || text(item['notes']))
    && typeof item['revision'] === 'number' && text(item['createdAt']) && text(item['updatedAt'])
    && item['mock'] === true;
}

export function createCalendarClient(office: Pick<OfficeClient, 'request'>): CalendarClient {
  let disposed = false;

  const request = async <T>(path: string, init: RequestInit = {}, signal?: AbortSignal): Promise<T> => {
    if (disposed) throw new CalendarClientError('The calendar client has been closed.', 0, 'client_closed');
    try {
      return await office.request<T>(path, { ...init, ...(signal ? { signal } : {}) });
    } catch (reason) {
      if (reason instanceof Error) throw reason;
      throw new CalendarClientError('Calendar action failed.', 0, 'request_failed');
    }
  };

  const json = async (path: string, init?: RequestInit, signal?: AbortSignal): Promise<Record<string, unknown>> => {
    const body = object(await request<unknown>(path, init, signal));
    if (!body) throw new CalendarClientError('The calendar service returned an invalid response.', 502, 'invalid_response');
    return body;
  };

  const eventFrom = (body: Record<string, unknown>): CalendarEvent => {
    if (!isEvent(body['event'])) throw new CalendarClientError('The calendar service returned an invalid event.', 502, 'invalid_response');
    return body['event'];
  };
  const mutation = (method: 'POST' | 'PATCH', body: Record<string, unknown>): RequestInit => ({
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  return {
    async initial(input, signal) {
      const query = new URLSearchParams({ start: input.start, end: input.end });
      const body = await json(`/api/calendar-mock/initial?${query.toString()}`, undefined, signal);
      if (!Array.isArray(body['sources']) || !body['sources'].every(isSource)
        || !Array.isArray(body['events']) || !body['events'].every(isEvent)) {
        throw new CalendarClientError('The calendar service returned an invalid initial view.', 502, 'invalid_response');
      }
      return { sources: body['sources'], events: body['events'] };
    },
    async sources(signal) {
      const body = await json('/api/calendar-mock/sources', undefined, signal);
      if (!Array.isArray(body['sources']) || !body['sources'].every(isSource)) throw new CalendarClientError('The calendar service returned invalid sources.', 502, 'invalid_response');
      return body['sources'];
    },
    async events(input, signal) {
      if (input.calendars?.length === 0) return [];
      const query = new URLSearchParams({ start: input.start, end: input.end });
      for (const calendar of input.calendars ?? []) query.append('calendar', calendar);
      const body = await json(`/api/calendar-mock/events?${query.toString()}`, undefined, signal);
      if (!Array.isArray(body['events']) || !body['events'].every(isEvent)) throw new CalendarClientError('The calendar service returned invalid events.', 502, 'invalid_response');
      return body['events'];
    },
    async event(id, signal) { return eventFrom(await json(`/api/calendar-mock/events/${encodeURIComponent(id)}`, undefined, signal)); },
    async create(fields, signal) { return eventFrom(await json('/api/calendar-mock/events', mutation('POST', { ...fields }), signal)); },
    async update(id, expectedRevision, fields, signal) {
      return eventFrom(await json(`/api/calendar-mock/events/${encodeURIComponent(id)}`, mutation('PATCH', { expectedRevision, ...fields }), signal));
    },
    async delete(id, expectedRevision, signal) {
      await request(`/api/calendar-mock/events/${encodeURIComponent(id)}`, {
        method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision }),
      }, signal);
    },
    dispose() { disposed = true; },
  };
}

