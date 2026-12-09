import type { Context } from '@deepseek-ai/cordis';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { boundedJson, gateway, type GatewayJson } from './client.js';

type JsonValue = GatewayJson;
type CalendarMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

interface CalendarRequestOptions {
  method?: CalendarMethod;
  body?: Record<string, unknown>;
  signal: AbortSignal;
}

export async function mockCalendarRequest(path: string, options: CalendarRequestOptions): Promise<JsonValue> {
  const method = options.method ?? 'GET';
  const response = await fetch(new URL(path, gateway()), {
    method,
    headers: options.body === undefined ? {} : { 'content-type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: 'manual',
    signal: AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]),
  });
  const value = await boundedJson(response, { unreadableMessage: 'The mock calendar returned an unreadable response.' }) as JsonValue;
  if (!response.ok) {
    const envelope = typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
    const nested = typeof envelope.error === 'object' && envelope.error !== null && !Array.isArray(envelope.error) ? envelope.error : {};
    const message = typeof nested.message === 'string' ? nested.message
      : typeof envelope.error === 'string' ? envelope.error
        : envelope.error && typeof envelope.error === 'object' && typeof (envelope.error as { message?: unknown }).message === 'string'
          ? (envelope.error as { message: string }).message
          : `Mock calendar request failed (${response.status}).`;
    throw new Error(message.slice(0, 800));
  }
  return value;
}

function checkedId(value: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)) {
    throw new Error('Calendar event id is invalid. Read the event list again.');
  }
  return value;
}

const output = {
  schema: { type: 'json' } as const,
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
};

const eventParameters = {
  calendar_id: { type: 'string', description: 'Mock source id returned by calendar_sources. Writes require readOnly to be false.' },
  title: { type: 'string', description: 'Event title, 1 to 160 characters.' },
  start: { type: 'string', description: 'ISO 8601 start with a timezone. For an all-day event, use midnight on its first calendar date; the server stores that date at UTC midnight.' },
  end: { type: 'string', description: 'Exclusive ISO 8601 end with a timezone. For an all-day event, use midnight after its last calendar date; never use 23:59:59.' },
  all_day: { type: 'boolean', description: 'Whether the event uses timezone-independent calendar dates. All-day start and exclusive end must both be midnight boundaries.' },
  location: { type: 'string', description: 'Optional location, at most 200 characters. Pass an empty string to clear it.' },
  notes: { type: 'string', description: 'Optional notes, at most 1,000 characters. Pass an empty string to clear them.' },
} as const;

type CalendarRequest = typeof mockCalendarRequest;

export function mockCalendarTools(request: CalendarRequest = mockCalendarRequest): ToolDefinition[] {
  return [
    defineTool({
      name: 'calendar_sources',
      description: 'List the synthetic calendars this private workspace may read. Each source reports readOnly; only sources where it is false may be changed. These are mock sources and never call a real provider.',
      parameters: {}, output,
      execute: (_args, exec) => request('/calendar-mock/sources', { signal: exec.signal }),
    }),
    defineTool({
      name: 'calendar_events',
      description: 'Read mock calendar events that overlap a bounded ISO date range. The range may span at most 93 days.',
      parameters: {
        start: { type: 'string', required: true, description: 'Inclusive ISO 8601 range start with a timezone.' },
        end: { type: 'string', required: true, description: 'Exclusive ISO 8601 range end with a timezone.' },
        calendar_ids: { type: 'array', items: { type: 'string' }, description: 'Optional mock source ids. Omit to read every source.' },
      }, output,
      execute: (args, exec) => {
        const query = new URLSearchParams({ start: args.start, end: args.end });
        for (const calendar of args.calendar_ids ?? []) query.append('calendar', calendar);
        return request(`/calendar-mock/events?${query.toString()}`, { signal: exec.signal });
      },
    }),
    defineTool({
      name: 'calendar_event',
      description: 'Read one mock calendar event by an id returned by calendar_events or a calendar write.',
      parameters: { event_id: { type: 'string', required: true, description: 'Mock calendar event id.' } }, output,
      execute: (args, exec) => request(`/calendar-mock/events/${encodeURIComponent(checkedId(args.event_id))}`, { signal: exec.signal }),
    }),
    defineTool({
      name: 'calendar_create',
      description: 'Create an event only in a mock source returned by calendar_sources with readOnly false. Server access rules are enforced. No Google or Outlook request is made.',
      parameters: {
        calendar_id: { ...eventParameters.calendar_id, required: true },
        title: { ...eventParameters.title, required: true },
        start: { ...eventParameters.start, required: true },
        end: { ...eventParameters.end, required: true },
        all_day: eventParameters.all_day, location: eventParameters.location, notes: eventParameters.notes,
      }, output,
      execute: (args, exec) => request('/calendar-mock/events', { method: 'POST', signal: exec.signal, body: {
        calendarId: args.calendar_id, title: args.title, start: args.start, end: args.end,
        ...(args.all_day === undefined ? {} : { allDay: args.all_day }),
        ...(args.location === undefined ? {} : { location: args.location }),
        ...(args.notes === undefined ? {} : { notes: args.notes }),
      } }),
    }),
    defineTool({
      name: 'calendar_update',
      description: 'Update an event only when its current and destination mock sources are writable. Server access rules are enforced. Use its current revision; a stale revision is rejected.',
      parameters: {
        event_id: { type: 'string', required: true, description: 'Mock calendar event id.' },
        expected_revision: { type: 'integer', required: true, description: 'Current positive event revision.' },
        ...eventParameters,
      }, output,
      execute: (args, exec) => request(`/calendar-mock/events/${encodeURIComponent(checkedId(args.event_id))}`, {
        method: 'PATCH', signal: exec.signal, body: {
          expectedRevision: args.expected_revision,
          ...(args.calendar_id === undefined ? {} : { calendarId: args.calendar_id }),
          ...(args.title === undefined ? {} : { title: args.title }),
          ...(args.start === undefined ? {} : { start: args.start }),
          ...(args.end === undefined ? {} : { end: args.end }),
          ...(args.all_day === undefined ? {} : { allDay: args.all_day }),
          ...(args.location === undefined ? {} : { location: args.location }),
          ...(args.notes === undefined ? {} : { notes: args.notes }),
        },
      }),
    }),
    defineTool({
      name: 'calendar_delete',
      description: 'Delete an event only from a writable mock source, using its current revision. Server access rules are enforced. This cannot delete a real provider event.',
      parameters: {
        event_id: { type: 'string', required: true, description: 'Mock calendar event id.' },
        expected_revision: { type: 'integer', required: true, description: 'Current positive event revision.' },
      }, output,
      execute: async (args, exec) => {
        await request(`/calendar-mock/events/${encodeURIComponent(checkedId(args.event_id))}`, {
          method: 'DELETE', signal: exec.signal, body: { expectedRevision: args.expected_revision },
        });
        return { deleted: true, eventId: args.event_id };
      },
    }),
  ];
}

export function installMockCalendar(ctx: Context): void {
  for (const tool of mockCalendarTools()) ctx.tools.register(tool);
}
