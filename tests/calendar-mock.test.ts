import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import {
  DEFAULT_MOCK_CALENDAR_PRESET,
  handleMockCalendarRequest,
  MOCK_CALENDAR_STORAGE_KEY,
  type MockCalendarPreset,
} from '../apps/gateway/src/calendar-mock.js';
import { accountRequest, environment } from './helpers.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

function memoryStorage() {
  const values = new Map<string, unknown>();
  let chain: Promise<unknown> = Promise.resolve();
  const transaction = {
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async (key: string, value: unknown) => { values.set(key, structuredClone(value)); },
    delete: async (key: string) => values.delete(key),
  };
  return {
    ...transaction,
    values,
    transaction<T>(closure: (storage: typeof transaction) => Promise<T>): Promise<T> {
      const result = chain.then(() => closure(transaction));
      chain = result.catch(() => undefined);
      return result;
    },
  };
}

const call = (
  storage: ReturnType<typeof memoryStorage>,
  path: string,
  method = 'GET',
  body?: unknown,
  preset?: MockCalendarPreset,
) =>
  handleMockCalendarRequest(new Request(`http://office.internal/calendar-mock${path}`, {
    method, headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), storage, preset);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-01T12:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('private mock calendar owner', () => {
  it('reports oversized declared and streamed request bodies as client errors without changing storage', async () => {
    const storage = memoryStorage();
    for (const headers of [new Headers({ 'content-length': '16385' }), new Headers()]) {
      const response = await handleMockCalendarRequest(new Request('http://office.internal/calendar-mock/events', {
        method: 'POST', headers, body: 'x'.repeat(16385),
      }), storage);
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({ error: { code: 'request_too_large' } });
      expect(storage.values.size).toBe(0);
    }
  });
  it('shares a persistent source and event model across reads and revision-checked writes', async () => {
    const storage = memoryStorage();
    const initialResponse = await call(storage, '/initial?start=2026-11-01T00:00:00Z&end=2026-12-01T00:00:00Z');
    expect(initialResponse.status).toBe(200);
    const initial = await initialResponse.json() as { sources: unknown[]; events: unknown[] };
    expect(initial.sources).toHaveLength(2);
    expect(initial.events).toHaveLength(4);
    const sourceResponse = await call(storage, '/sources');
    expect(sourceResponse.status).toBe(200);
    const sources = (await sourceResponse.json() as any).sources;
    expect(sources).toEqual([
      expect.objectContaining({ id: 'mock-google-primary', provider: 'google', readOnly: false, mock: true }),
      expect.objectContaining({ id: 'mock-outlook-team', provider: 'outlook', readOnly: true, mock: true }),
    ]);
    expect(sources.every((source: any) => source.account.endsWith('@example.test'))).toBe(true);

    const createdResponse = await call(storage, '/events', 'POST', {
      calendarId: sources[0].id, title: 'Valuation', start: '2026-11-18T09:00:00Z', end: '2026-11-18T10:00:00Z',
      location: 'Maynooth', notes: 'Synthetic appointment',
    });
    expect(createdResponse.status).toBe(201);
    const created = (await createdResponse.json() as any).event;
    expect(created).toMatchObject({ calendarId: 'mock-google-primary', title: 'Valuation', revision: 1, mock: true });

    const listed = await call(storage, '/events?start=2026-11-18T00:00:00Z&end=2026-11-19T00:00:00Z&calendar=mock-google-primary');
    const listedEvents = (await listed.json() as {
      events: Array<{ id: string; calendarId: string; start: string; end: string }>;
    }).events;
    expect(listedEvents.filter(event => event.id === created.id)).toEqual([created]);
    expect(listedEvents.every(event => event.calendarId === 'mock-google-primary'
      && Date.parse(event.end) > Date.parse('2026-11-18T00:00:00Z')
      && Date.parse(event.start) < Date.parse('2026-11-19T00:00:00Z'))).toBe(true);
    expect(await (await call(storage, `/events/${created.id}`)).json()).toEqual({ event: created });

    const updatedResponse = await call(storage, `/events/${created.id}`, 'PATCH', {
      expectedRevision: 1, title: 'Updated valuation', location: '',
    });
    expect(updatedResponse.status).toBe(200);
    const updated = (await updatedResponse.json() as any).event;
    expect(updated).toMatchObject({ title: 'Updated valuation', revision: 2 });
    expect(updated).not.toHaveProperty('location');

    const stale = await call(storage, `/events/${created.id}`, 'PATCH', { expectedRevision: 1, title: 'Stale overwrite' });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: 'revision_conflict', current: { title: 'Updated valuation', revision: 2 } } });

    const removed = await call(storage, `/events/${created.id}`, 'PATCH', { expectedRevision: 2, _delete: true });
    expect(removed.status).toBe(204);
    expect((await call(storage, `/events/${created.id}`)).status).toBe(404);
  });

  it('stores all-day calendar dates at UTC midnight with an exclusive end', async () => {
    const storage = memoryStorage();
    const dublin = await call(storage, '/events', 'POST', {
      calendarId: 'mock-google-primary', title: 'Dublin leave', allDay: true,
      start: '2026-07-13T00:00:00+01:00', end: '2026-07-14T00:00:00+01:00',
    });
    expect(dublin.status).toBe(201);
    expect((await dublin.json() as any).event).toMatchObject({
      start: '2026-07-13T00:00:00.000Z', end: '2026-07-14T00:00:00.000Z', allDay: true,
    });

    const listed = await call(storage, '/events?start=2026-07-13T00:00:00Z&end=2026-07-14T00:00:00Z');
    const leave = (await listed.json() as any).events.find((event: any) => event.title === 'Dublin leave');
    const renamed = await call(storage, `/events/${leave.id}`, 'PATCH', { expectedRevision: 1, title: 'Annual leave' });
    expect((await renamed.json() as any).event).toMatchObject({ title: 'Annual leave', allDay: true, revision: 2 });
    const empty = await call(storage, `/events/${leave.id}`, 'PATCH', { expectedRevision: 2 });
    expect(empty.status).toBe(400);

    const newYork = await call(storage, '/events', 'POST', {
      calendarId: 'mock-google-primary', title: 'New York leave', allDay: true,
      start: '2026-03-08T00:00:00-05:00', end: '2026-03-09T00:00:00-04:00',
    });
    expect(newYork.status).toBe(201);
    expect((await newYork.json() as any).event).toMatchObject({
      start: '2026-03-08T00:00:00.000Z', end: '2026-03-09T00:00:00.000Z', allDay: true,
    });

    const inclusiveEnd = await call(storage, '/events', 'POST', {
      calendarId: 'mock-google-primary', title: 'Old end convention', allDay: true,
      start: '2026-07-13T00:00:00Z', end: '2026-07-13T23:59:59Z',
    });
    expect(inclusiveEnd.status).toBe(400);
    expect(await inclusiveEnd.json()).toMatchObject({ error: { code: 'invalid_all_day_boundary' } });
  });

  it('does not migrate or revise legacy all-day instants when reading or changing unrelated fields', async () => {
    const storage = memoryStorage();
    await call(storage, '/sources');
    const legacyId = '123e4567-e89b-42d3-a456-426614174000';
    const state = structuredClone(storage.values.get(MOCK_CALENDAR_STORAGE_KEY)) as any;
    state.events.push({
      id: legacyId, calendarId: 'mock-google-primary', title: 'Historical leave',
      start: '2026-07-12T23:00:00.000Z', end: '2026-07-13T22:59:59.000Z', allDay: true,
      revision: 4, createdAt: '2026-06-01T10:00:00.000Z', updatedAt: '2026-06-01T10:00:00.000Z', mock: true,
    });
    storage.values.set(MOCK_CALENDAR_STORAGE_KEY, state);

    const read = await call(storage, `/events/${legacyId}`);
    expect((await read.json() as any).event).toMatchObject({
      start: '2026-07-12T23:00:00.000Z', end: '2026-07-13T22:59:59.000Z', revision: 4,
    });
    expect(storage.values.get(MOCK_CALENDAR_STORAGE_KEY)).toEqual(state);

    const changed = await call(storage, `/events/${legacyId}`, 'PATCH', {
      expectedRevision: 4, calendarId: 'mock-google-primary', title: 'Renamed leave', allDay: true,
      start: '2026-07-12T23:00:00.000Z', end: '2026-07-13T22:59:59.000Z',
    });
    expect((await changed.json() as any).event).toMatchObject({
      title: 'Renamed leave', start: '2026-07-12T23:00:00.000Z', end: '2026-07-13T22:59:59.000Z', revision: 5,
    });
  });

  it('serialises first use, isolates owners and bounds input and retained data', async () => {
    const primary = memoryStorage();
    const secondary = memoryStorage();
    const create = call(primary, '/events', 'POST', {
      calendarId: 'mock-google-primary', title: 'Concurrent creation',
      start: '2026-12-01T10:00:00Z', end: '2026-12-01T11:00:00Z',
    });
    const initialise = call(primary, '/sources');
    const [created] = await Promise.all([create, initialise]);
    expect(created.status).toBe(201);
    const primaryEvents = await call(primary, '/events?start=2026-11-01T00:00:00Z&end=2027-01-01T00:00:00Z');
    const secondaryEvents = await call(secondary, '/events?start=2026-11-01T00:00:00Z&end=2027-01-01T00:00:00Z');
    expect((await primaryEvents.json() as any).events).toHaveLength(5);
    expect((await secondaryEvents.json() as any).events).toHaveLength(4);

    expect((await call(primary, '/events?start=2026-01-01T00:00:00Z&end=2027-01-01T00:00:00Z')).status).toBe(400);
    expect((await call(primary, '/events', 'POST', {
      calendarId: 'real-google-calendar', title: 'Not owned', start: '2026-12-01T10:00:00Z', end: '2026-12-01T11:00:00Z',
    })).status).toBe(400);
    expect((await call(primary, '/events', 'POST', {
      calendarId: 'mock-google-primary', title: 'Too long', start: '2026-12-01T10:00:00Z', end: '2026-12-09T11:00:00Z',
    })).status).toBe(400);
    for (let index = 0; index < 15; index += 1) {
      expect((await call(primary, '/events', 'POST', {
        calendarId: 'mock-google-primary', title: `Bounded ${index}`,
        start: '2026-12-01T10:00:00Z', end: '2026-12-01T11:00:00Z',
      })).status).toBe(201);
    }
    const full = await call(primary, '/events', 'POST', {
      calendarId: 'mock-google-primary', title: 'One too many',
      start: '2026-12-01T10:00:00Z', end: '2026-12-01T11:00:00Z',
    });
    expect(full.status).toBe(409);
    expect(await full.json()).toMatchObject({ error: { code: 'calendar_full' } });
  });

  it('enforces server source presets for reads and every mutation, including legacy stored ACL spoofing', async () => {
    const storage = memoryStorage();
    const initial = await call(storage, '/events?start=2026-11-01T00:00:00Z&end=2027-01-01T00:00:00Z');
    const initialEvents = (await initial.json() as any).events;
    const agencyEvent = initialEvents.find((event: any) => event.calendarId === 'mock-outlook-team');
    expect(agencyEvent).toBeDefined();

    const createAgency = await call(storage, '/events', 'POST', {
      calendarId: 'mock-outlook-team', title: 'Denied creation',
      start: '2026-12-01T10:00:00Z', end: '2026-12-01T11:00:00Z',
    });
    expect(createAgency.status).toBe(403);
    expect(await createAgency.json()).toMatchObject({ error: { code: 'calendar_read_only' } });

    for (const [method, body] of [
      ['PATCH', { expectedRevision: agencyEvent.revision, title: 'Denied update' }],
      ['DELETE', { expectedRevision: agencyEvent.revision }],
    ] as const) {
      const response = await call(storage, `/events/${agencyEvent.id}`, method, body);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: 'calendar_read_only' } });
    }

    const createdResponse = await call(storage, '/events', 'POST', {
      calendarId: 'mock-google-primary', title: 'Writable event',
      start: '2026-12-02T10:00:00Z', end: '2026-12-02T11:00:00Z',
    });
    const created = (await createdResponse.json() as any).event;
    const deniedMove = await call(storage, `/events/${created.id}`, 'PATCH', {
      expectedRevision: created.revision, calendarId: 'mock-outlook-team',
    });
    expect(deniedMove.status).toBe(403);
    expect(await deniedMove.json()).toMatchObject({ error: { code: 'calendar_read_only' } });

    const stored = structuredClone(storage.values.get(MOCK_CALENDAR_STORAGE_KEY)) as any;
    stored.sources = stored.sources.map((source: any) => ({ ...source, readOnly: false }));
    stored.events = stored.events.map((event: any) => event.id === created.id ? { ...event, revision: 7 } : event);
    storage.values.set(MOCK_CALENDAR_STORAGE_KEY, stored);
    const reconciled = await call(storage, '/sources');
    expect((await reconciled.json() as any).sources).toEqual([
      expect.objectContaining({ id: 'mock-google-primary', readOnly: false }),
      expect.objectContaining({ id: 'mock-outlook-team', readOnly: true }),
    ]);
    expect((await (await call(storage, `/events/${created.id}`)).json() as any).event.revision).toBe(7);
    expect((await call(storage, '/events', 'POST', {
      calendarId: 'mock-outlook-team', title: 'Still denied',
      start: '2026-12-03T10:00:00Z', end: '2026-12-03T11:00:00Z',
    })).status).toBe(403);

    const personalOnly: MockCalendarPreset = { sources: [DEFAULT_MOCK_CALENDAR_PRESET.sources[0]!] };
    const filtered = await call(storage, '/events?start=2026-11-01T00:00:00Z&end=2027-01-01T00:00:00Z', 'GET', undefined, personalOnly);
    expect((await filtered.json() as any).events.every((event: any) => event.calendarId === 'mock-google-primary')).toBe(true);
    expect((await call(storage, `/events/${agencyEvent.id}`, 'GET', undefined, personalOnly)).status).toBe(404);
    for (const [method, body] of [
      ['PATCH', { expectedRevision: 999, title: 'Hidden overwrite' }],
      ['DELETE', { expectedRevision: 999 }],
    ] as const) {
      const hiddenMutation = await call(storage, `/events/${agencyEvent.id}`, method, body, personalOnly);
      expect(hiddenMutation.status).toBe(404);
      expect(await hiddenMutation.json()).toEqual({ error: { code: 'event_not_found', message: 'Calendar event not found.' } });
    }
    const deniedScope = await call(
      storage,
      '/events?start=2026-11-01T00:00:00Z&end=2027-01-01T00:00:00Z&calendar=mock-outlook-team',
      'GET',
      undefined,
      personalOnly,
    );
    expect(deniedScope.status).toBe(403);
    expect(await deniedScope.json()).toMatchObject({ error: { code: 'calendar_access_denied' } });
  });

  it('keeps hidden source events without using the visible event budget', async () => {
    const storage = memoryStorage();
    const personalOnly: MockCalendarPreset = { sources: [DEFAULT_MOCK_CALENDAR_PRESET.sources[0]!] };
    const body = { calendarId: 'mock-google-primary', title: 'Viewing', start: '2026-11-18T09:00:00Z', end: '2026-11-18T10:00:00Z' };
    const range = '/events?start=2026-11-01T00:00:00Z&end=2026-12-01T00:00:00Z';
    for (let index = 0; index < 16; index += 1) {
      expect((await call(storage, '/events', 'POST', body)).status).toBe(201);
    }
    expect((await call(storage, '/events', 'POST', body)).status).toBe(409);
    for (let index = 0; index < 2; index += 1) {
      expect((await call(storage, '/events', 'POST', body, personalOnly)).status).toBe(201);
    }
    expect((await call(storage, '/events', 'POST', body, personalOnly)).status).toBe(409);
    const restored = await call(storage, range);
    expect(restored.status).toBe(200);
    const { events } = await restored.json() as { events: { calendarId: string }[] };
    expect(events).toHaveLength(22);
    expect(events.filter(item => item.calendarId === 'mock-outlook-team')).toHaveLength(2);
    expect((await call(storage, '/events', 'POST', body)).status).toBe(409);

    const bothWritable = { sources: DEFAULT_MOCK_CALENDAR_PRESET.sources.map(source => ({ ...source, readOnly: false })) };
    const writable = await call(storage, range, 'GET', undefined, bothWritable);
    const { events: writableEvents } = await writable.json() as { events: { id: string; calendarId: string }[] };
    const agencyEvent = writableEvents.find(item => item.calendarId === 'mock-outlook-team')!;
    const move = await call(storage, `/events/${agencyEvent.id}`, 'PATCH', {
      expectedRevision: 1, calendarId: 'mock-google-primary',
    }, bothWritable);
    expect(move.status).toBe(409);
    expect(await move.json()).toMatchObject({ error: { code: 'calendar_full' } });
  });

  it('exposes the same owner to the authenticated account route and authorised runtime only', async () => {
    const { env, db, stub, grants } = await environment();
    const storage = memoryStorage();
    const calendarRequest = vi.fn((request: Request) => handleMockCalendarRequest(request, storage));
    Object.assign(stub, { calendarRequest });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

    const sources = await app.fetch(accountRequest('/api/calendar-mock/sources'), env);
    expect(sources.status).toBe(200);
    expect(sources.headers.get('x-office-organisation')).toBe('org-a');
    expect(calendarRequest).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(grants.access).not.toHaveBeenCalled();

    const missingContext = accountRequest('/api/calendar-mock/events', 'POST', {
      calendarId: 'mock-google-primary', title: 'Blocked', start: '2026-12-01T10:00:00Z', end: '2026-12-01T11:00:00Z',
    });
    missingContext.headers.delete('x-office-organisation');
    expect((await app.fetch(missingContext, env)).status).toBe(428);
    const foreign = accountRequest('/api/calendar-mock/sources');
    foreign.headers.set('x-office-organisation', 'org-b');
    expect((await app.fetch(foreign, env)).status).toBe(409);
    db.raw.exec("UPDATE memberships SET status='inactive' WHERE user_id='alice'");
    expect((await app.fetch(accountRequest('/api/calendar-mock/sources'), env)).status).toBe(403);

    const fixture = await createWorkspaceFixture();
    const runtime = await fixture.workspace.runtimeRequest(new Request('http://office.internal/calendar-mock/sources'), 'current');
    expect(runtime.status).toBe(200);
    expect((await runtime.json() as any).sources).toHaveLength(2);
    expect((await fixture.workspace.runtimeRequest(new Request('http://office.internal/calendar-mock/sources'), 'stale')).status).toBe(403);
  });

  it('removes mock events with their private workspace', async () => {
    const fixture = await createWorkspaceFixture();
    expect((await fixture.workspace.calendarRequest(new Request('http://office.internal/calendar-mock/sources'))).status).toBe(200);
    expect(fixture.values.has(MOCK_CALENDAR_STORAGE_KEY)).toBe(true);

    await fixture.workspace.deleteWorkspace(fixture.row.id);

    expect(fixture.values.has(MOCK_CALENDAR_STORAGE_KEY)).toBe(false);
    expect(fixture.values.get('deletionComplete')).toBe(true);
  });
});
