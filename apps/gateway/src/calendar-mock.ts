import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { membership, privateWorkspace } from './db.js';
import { boundedBody, decodeJsonBytes, jsonPrivate } from './security.js';
import { nativeError, nativeOwnerResponse } from './native-errors.js';
import type { AppBindings } from './types.js';

export const MOCK_CALENDAR_STORAGE_KEY = 'mock-calendar:v1';

const sourceId = z.enum(['mock-google-primary', 'mock-outlook-team']);
const eventCreationLimit = 20;
const maximumSavedEvents = eventCreationLimit * sourceId.options.length;
const eventId = z.uuid();
const instant = z.iso.datetime({ offset: true });
const optionalText = (maximum: number) => z.string().trim().max(maximum).optional();
const eventFields = z.object({
  calendarId: sourceId,
  title: z.string().trim().min(1).max(160),
  start: instant,
  end: instant,
  allDay: z.boolean().optional().default(false),
  location: optionalText(200),
  notes: optionalText(1_000),
}).strict();
const eventChanges = eventFields.partial().extend({ allDay: z.boolean().optional(), expectedRevision: z.number().int().positive() }).strict()
  .refine(value => Object.keys(value).some(key => key !== 'expectedRevision'), 'At least one event field is required.');
const revision = z.number().int().positive();

export interface MockCalendarSource {
  id: z.infer<typeof sourceId>;
  name: string;
  provider: 'google' | 'outlook';
  account: string;
  color: string;
  readOnly: boolean;
  mock: true;
}

export interface MockCalendarPreset {
  /** Server-managed readable sources for one private user/organisation workspace. */
  sources: readonly MockCalendarSource[];
}

export interface MockCalendarEvent {
  id: string;
  calendarId: MockCalendarSource['id'];
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  notes?: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  mock: true;
}

interface MockCalendarState {
  version: 1;
  sources: MockCalendarSource[];
  events: MockCalendarEvent[];
}

interface CalendarTransaction {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
}

interface CalendarStorage extends CalendarTransaction {
  transaction<T>(closure: (transaction: CalendarTransaction) => Promise<T>): Promise<T>;
}

class CalendarRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly current?: unknown) {
    super(message);
    this.name = 'CalendarRequestError';
  }
}

export const DEFAULT_MOCK_CALENDAR_PRESET: MockCalendarPreset = {
  sources: [
    {
      id: 'mock-google-primary', name: 'My calendar', provider: 'google', account: 'primary@example.test',
      color: '#2563eb', readOnly: false, mock: true,
    },
    {
      id: 'mock-outlook-team', name: 'Agency', provider: 'outlook', account: 'agency@example.test',
      color: '#d97706', readOnly: true, mock: true,
    },
  ],
};

function presetSources(preset: MockCalendarPreset): MockCalendarSource[] {
  const parsed = z.array(z.object({
    id: sourceId, name: z.string(), provider: z.enum(['google', 'outlook']), account: z.string(), color: z.string(),
    readOnly: z.boolean(), mock: z.literal(true),
  }).strict()).max(2).parse(preset.sources);
  if (new Set(parsed.map(source => source.id)).size !== parsed.length) {
    throw new Error('Mock calendar presets cannot contain duplicate sources.');
  }
  return parsed.map(source => ({ ...source }));
}

function canonicalInstant(value: string): string {
  return new Date(value).toISOString();
}

const allDayBoundary = /^(\d{4}-\d{2}-\d{2})T00:00(?::00(?:\.0+)?)?(?:Z|[+-]\d{2}:\d{2})$/u;

function canonicalAllDayBoundary(value: string): string {
  const match = allDayBoundary.exec(value);
  if (!match?.[1]) {
    throw new CalendarRequestError(400, 'invalid_all_day_boundary', 'All-day events must use midnight calendar-date boundaries with an exclusive end.');
  }
  const canonical = `${match[1]}T00:00:00.000Z`;
  const instant = Date.parse(canonical);
  if (!Number.isFinite(instant) || new Date(instant).toISOString() !== canonical) {
    throw new CalendarRequestError(400, 'invalid_all_day_boundary', 'All-day events must use valid calendar dates.');
  }
  return canonical;
}

function checkedTimes(fields: { start: string; end: string; allDay?: boolean }): { start: string; end: string } {
  const start = fields.allDay ? canonicalAllDayBoundary(fields.start) : canonicalInstant(fields.start);
  const end = fields.allDay ? canonicalAllDayBoundary(fields.end) : canonicalInstant(fields.end);
  const duration = Date.parse(end) - Date.parse(start);
  if (duration <= 0) throw new CalendarRequestError(400, 'invalid_event_range', 'The event must end after it starts.');
  if (duration > 7 * 24 * 60 * 60 * 1_000) {
    throw new CalendarRequestError(400, 'event_too_long', 'Mock calendar events cannot be longer than seven days.');
  }
  return { start, end };
}

function cleanOptional(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

function seedState(sources: MockCalendarSource[], at = new Date()): MockCalendarState {
  const anchor = new Date(at);
  anchor.setUTCHours(0, 0, 0, 0);
  const day = (offset: number, hour: number, minute = 0) => {
    const value = new Date(anchor);
    value.setUTCDate(value.getUTCDate() + offset);
    value.setUTCHours(hour, minute, 0, 0);
    return value.toISOString();
  };
  const createdAt = at.toISOString();
  const event = (value: Omit<MockCalendarEvent, 'revision' | 'createdAt' | 'updatedAt' | 'mock'>): MockCalendarEvent => ({
    ...value, revision: 1, createdAt, updatedAt: createdAt, mock: true,
  });
  return {
    version: 1,
    sources: sources.map(source => ({ ...source })),
    events: [
      event({ id: crypto.randomUUID(), calendarId: 'mock-google-primary', title: 'Morning planning', start: day(0, 9), end: day(0, 9, 30), allDay: false }),
      event({ id: crypto.randomUUID(), calendarId: 'mock-outlook-team', title: 'Team check-in', start: day(1, 10), end: day(1, 10, 30), allDay: false, location: 'Office' }),
      event({ id: crypto.randomUUID(), calendarId: 'mock-google-primary', title: 'Focus time', start: day(2, 14), end: day(2, 15, 30), allDay: false }),
      event({ id: crypto.randomUUID(), calendarId: 'mock-outlook-team', title: 'Weekly review', start: day(4, 15), end: day(4, 16), allDay: false }),
    ],
  };
}

function parseState(value: unknown): MockCalendarState {
  return z.object({
    version: z.literal(1),
    sources: z.array(z.object({
      id: sourceId, name: z.string(), provider: z.enum(['google', 'outlook']), account: z.string(), color: z.string(),
      readOnly: z.boolean(), mock: z.literal(true),
    }).strict()),
    events: z.array(z.object({
      id: eventId, calendarId: sourceId, title: z.string(), start: instant, end: instant, allDay: z.boolean(),
      location: z.string().optional(), notes: z.string().optional(), revision,
      createdAt: instant, updatedAt: instant, mock: z.literal(true),
    }).strict()).max(maximumSavedEvents),
  }).strict().parse(value);
}

function sourcesMatch(left: MockCalendarSource[], right: MockCalendarSource[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function readState(storage: CalendarTransaction, sources: MockCalendarSource[]): Promise<MockCalendarState> {
  const saved = await storage.get(MOCK_CALENDAR_STORAGE_KEY);
  if (saved !== undefined) {
    const parsed = parseState(saved);
    if (!sourcesMatch(parsed.sources, sources)) {
      // Source visibility and ACLs are server policy, never persisted user input.
      parsed.sources = sources.map(source => ({ ...source }));
      await storage.put(MOCK_CALENDAR_STORAGE_KEY, parsed);
    }
    return parsed;
  }
  const initial = seedState(sources);
  await storage.put(MOCK_CALENDAR_STORAGE_KEY, initial);
  return initial;
}

function loadState(storage: CalendarStorage, sources: MockCalendarSource[]): Promise<MockCalendarState> {
  return storage.transaction(transaction => readState(transaction, sources));
}

function readableSource(sources: MockCalendarSource[], calendarId: MockCalendarSource['id']): MockCalendarSource {
  const source = sources.find(candidate => candidate.id === calendarId);
  if (!source) throw new CalendarRequestError(403, 'calendar_access_denied', 'This calendar is not available in your workspace.');
  return source;
}

function writableSource(sources: MockCalendarSource[], calendarId: MockCalendarSource['id']): MockCalendarSource {
  const source = readableSource(sources, calendarId);
  if (source.readOnly) throw new CalendarRequestError(403, 'calendar_read_only', 'This calendar is read-only.');
  return source;
}

async function readJson(request: Request): Promise<unknown> {
  const bytes = await boundedBody(request, 16 * 1024);
  try { return decodeJsonBytes(bytes); }
  catch { throw new CalendarRequestError(400, 'invalid_json', 'The calendar request body is not valid JSON.'); }
}

const reply = jsonPrivate;

function failure(error: unknown): Response {
  if (error instanceof HTTPException && error.status === 413) {
    return reply({ error: { code: 'request_too_large', message: 'The calendar request body is too large.' } }, 413);
  }
  if (error instanceof CalendarRequestError) {
    return reply({ error: { code: error.code, message: error.message, ...(error.current === undefined ? {} : { current: error.current }) } }, error.status);
  }
  if (error instanceof z.ZodError) return reply({ error: { code: 'invalid_request', message: 'The calendar request is invalid.' } }, 400);
  console.error(JSON.stringify({ event: 'mock_calendar_failed', category: error instanceof Error ? error.name : 'Unknown' }));
  return reply({ error: { code: 'calendar_unavailable', message: 'The mock calendar is temporarily unavailable.' } }, 500);
}

function eventPath(pathname: string): { collection: true } | { collection: false; id: string } | undefined {
  const path = pathname.replace(/^\/(?:api\/)?calendar-mock/u, '') || '/';
  if (path === '/events') return { collection: true };
  const match = /^\/events\/([^/]+)$/u.exec(path);
  if (!match?.[1]) return undefined;
  let id: string;
  try { id = decodeURIComponent(match[1]); } catch { return undefined; }
  return eventId.safeParse(id).success ? { collection: false, id } : undefined;
}

function calendarEvents(
  url: URL,
  sources: MockCalendarSource[],
  events: readonly MockCalendarEvent[],
): MockCalendarEvent[] {
  const bounds = z.object({ start: instant, end: instant }).parse({
    start: url.searchParams.get('start'), end: url.searchParams.get('end'),
  });
  const start = Date.parse(bounds.start), end = Date.parse(bounds.end);
  if (end <= start) throw new CalendarRequestError(400, 'invalid_range', 'The calendar range must end after it starts.');
  if (end - start > 93 * 24 * 60 * 60 * 1_000) {
    throw new CalendarRequestError(400, 'range_too_large', 'Calendar ranges are limited to 93 days.');
  }
  const calendars = url.searchParams.getAll('calendar').map(value => sourceId.parse(value));
  if (calendars.length > sourceId.options.length || new Set(calendars).size !== calendars.length) {
    throw new CalendarRequestError(400, 'invalid_calendars', 'Choose each mock calendar source at most once.');
  }
  for (const calendar of calendars) readableSource(sources, calendar);
  const selected = new Set(calendars);
  const readable = new Set(sources.map(source => source.id));
  return events
    .filter(event => readable.has(event.calendarId) && Date.parse(event.end) > start && Date.parse(event.start) < end
      && (!selected.size || selected.has(event.calendarId)))
    .sort((left, right) => left.start.localeCompare(right.start) || left.id.localeCompare(right.id));
}

export async function handleMockCalendarRequest(
  request: Request,
  storage: CalendarStorage,
  preset: MockCalendarPreset = DEFAULT_MOCK_CALENDAR_PRESET,
): Promise<Response> {
  try {
    const sources = presetSources(preset);
    const url = new URL(request.url);
    const relative = url.pathname.replace(/^\/(?:api\/)?calendar-mock/u, '') || '/';
    if (relative === '/initial') {
      if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
      const state = await loadState(storage, sources);
      return reply({ sources: state.sources, events: calendarEvents(url, sources, state.events) });
    }
    if (relative === '/sources') {
      if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
      return reply({ sources: (await loadState(storage, sources)).sources });
    }
    const target = eventPath(url.pathname);
    if (!target) throw new CalendarRequestError(404, 'not_found', 'Calendar operation not found.');
    if (target.collection && request.method === 'GET') {
      const state = await loadState(storage, sources);
      return reply({ events: calendarEvents(url, sources, state.events) });
    }
    if (target.collection && request.method === 'POST') {
      const fields = eventFields.parse(await readJson(request));
      writableSource(sources, fields.calendarId);
      const times = checkedTimes(fields);
      const event = await storage.transaction(async transaction => {
        const state = await readState(transaction, sources);
        const readable = new Set(sources.map(source => source.id));
        // Restoring access can take the visible count over the creation limit.
        // Keep those events and wait for space before accepting another write.
        if (state.events.length >= maximumSavedEvents || state.events.filter(item => readable.has(item.calendarId)).length >= eventCreationLimit) {
          throw new CalendarRequestError(409, 'calendar_full', 'Delete visible events until fewer than 20 remain before adding another.');
        }
        const createdAt = new Date().toISOString();
        const location = cleanOptional(fields.location);
        const notes = cleanOptional(fields.notes);
        const created: MockCalendarEvent = {
          id: crypto.randomUUID(), calendarId: fields.calendarId, title: fields.title, ...times,
          allDay: fields.allDay, ...(location ? { location } : {}), ...(notes ? { notes } : {}),
          revision: 1, createdAt, updatedAt: createdAt, mock: true,
        };
        state.events.push(created);
        await transaction.put(MOCK_CALENDAR_STORAGE_KEY, state);
        return created;
      });
      return reply({ event }, 201);
    }
    if (!target.collection && request.method === 'GET') {
      const event = (await loadState(storage, sources)).events.find(candidate => candidate.id === target.id && sources.some(source => source.id === candidate.calendarId));
      if (!event) throw new CalendarRequestError(404, 'event_not_found', 'Calendar event not found.');
      return reply({ event });
    }
    if (!target.collection && request.method === 'PATCH') {
      const body = await readJson(request);
      const deletion = z.object({ expectedRevision: revision, _delete: z.literal(true) }).strict().safeParse(body);
      if (deletion.success) return await deleteEvent(storage, target.id, deletion.data.expectedRevision, sources);
      const update = eventChanges.parse(body);
      const event = await storage.transaction(async transaction => {
        const state = await readState(transaction, sources);
        const readable = new Set(sources.map(source => source.id));
        const index = state.events.findIndex(candidate => candidate.id === target.id && readable.has(candidate.calendarId));
        if (index < 0) throw new CalendarRequestError(404, 'event_not_found', 'Calendar event not found.');
        const current = state.events[index]!;
        writableSource(sources, current.calendarId);
        if (current.revision !== update.expectedRevision) {
          throw new CalendarRequestError(409, 'revision_conflict', 'The event changed. Refresh it before saving.', current);
        }
        const fields = eventFields.parse({
          calendarId: update.calendarId ?? current.calendarId,
          title: update.title ?? current.title,
          start: update.start ?? current.start,
          end: update.end ?? current.end,
          allDay: update.allDay ?? current.allDay,
          location: Object.hasOwn(update, 'location') ? update.location : current.location,
          notes: Object.hasOwn(update, 'notes') ? update.notes : current.notes,
        });
        writableSource(sources, fields.calendarId);
        if (fields.calendarId !== current.calendarId
          && state.events.filter(item => item.calendarId === fields.calendarId).length >= eventCreationLimit) {
          throw new CalendarRequestError(409, 'calendar_full', 'The destination calendar is full. Delete or move an event before trying again.');
        }
        const temporalChanged = fields.start !== current.start || fields.end !== current.end || fields.allDay !== current.allDay;
        const times = temporalChanged ? checkedTimes(fields) : { start: current.start, end: current.end };
        const location = cleanOptional(fields.location);
        const notes = cleanOptional(fields.notes);
        const changed: MockCalendarEvent = {
          ...current, calendarId: fields.calendarId, title: fields.title, ...times, allDay: fields.allDay,
          ...(location ? { location } : { location: undefined }),
          ...(notes ? { notes } : { notes: undefined }),
          revision: current.revision + 1, updatedAt: new Date().toISOString(),
        };
        state.events[index] = changed;
        await transaction.put(MOCK_CALENDAR_STORAGE_KEY, state);
        return changed;
      });
      return reply({ event });
    }
    if (!target.collection && request.method === 'DELETE') {
      const body = z.object({ expectedRevision: revision }).strict().parse(await readJson(request));
      return await deleteEvent(storage, target.id, body.expectedRevision, sources);
    }
    return new Response(null, { status: 405, headers: { allow: target.collection ? 'GET, POST' : 'GET, PATCH, DELETE' } });
  } catch (error) { return failure(error); }
}

async function deleteEvent(
  storage: CalendarStorage,
  id: string,
  expectedRevision: number,
  sources: MockCalendarSource[],
): Promise<Response> {
  await storage.transaction(async transaction => {
    const state = await readState(transaction, sources);
    const readable = new Set(sources.map(source => source.id));
    const index = state.events.findIndex(candidate => candidate.id === id && readable.has(candidate.calendarId));
    if (index < 0) throw new CalendarRequestError(404, 'event_not_found', 'Calendar event not found.');
    const current = state.events[index]!;
    writableSource(sources, current.calendarId);
    if (current.revision !== expectedRevision) {
      throw new CalendarRequestError(409, 'revision_conflict', 'The event changed. Refresh it before deleting.', current);
    }
    state.events.splice(index, 1);
    await transaction.put(MOCK_CALENDAR_STORAGE_KEY, state);
  });
  return new Response(null, { status: 204, headers: { 'cache-control': 'private, no-store' } });
}

/** Account route: authentication and organisation binding are supplied by the parent /api middleware. */
export const mockCalendar = new Hono<AppBindings>();
mockCalendar.all('*', async c => {
  const principal = c.get('principal');
  await membership(c.env, principal);
  const workspace = await privateWorkspace(c.env, principal);
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  const url = new URL(c.req.url);
  url.pathname = `/calendar-mock${url.pathname.replace(/^\/api\/calendar-mock/u, '')}`;
  return stub.calendarRequest(new Request(url, c.req.raw));
});

const nativeCalendarPath = /^\/(?:initial|sources|events(?:\/[0-9a-f-]{36})?)$/iu;

/** Native route: bearer authentication and organisation binding are supplied by the parent mobile router. */
export const nativeMockCalendar = new Hono<AppBindings>();
nativeMockCalendar.all('*', async c => {
  const suffix = c.req.path.replace(/^\/api\/mobile\/v1\/calendar-mock/u, '') || '/';
  if (!nativeCalendarPath.test(suffix)) {
    return nativeError(404, 'Calendar operation not found.', 'not_found');
  }
  const principal = c.get('principal');
  await membership(c.env, principal);
  const workspace = await privateWorkspace(c.env, principal);
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  const url = new URL(c.req.url);
  url.pathname = `/calendar-mock${suffix}`;
  return nativeOwnerResponse(await stub.calendarRequest(new Request(url, c.req.raw)));
});
