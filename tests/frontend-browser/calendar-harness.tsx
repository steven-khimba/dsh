import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { CalendarEvent, CalendarEventFields, CalendarSource } from '../../apps/frontend/src/adapters/calendar-client.js';
import { OfficeRequestError, type OfficeClient } from '../../apps/frontend/src/adapters/office-client.js';
import type { AuthenticatedOfficeProfile } from '../../apps/frontend/src/contracts/account.js';
import { CalendarPage } from '../../apps/frontend/src/features/calendar/CalendarPage.js';
import '../../apps/frontend/public/paper-tokens.css';
import '../../apps/frontend/src/styles.css';

const now = new Date();
const dayAt = (dayOffset: number, hour: number, minute = 0) =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, hour, minute).toISOString();
const timestamp = dayAt(-2, 12);
const extremeBoundaryProof = new URLSearchParams(location.search).has('extreme-boundary');
const sources: readonly CalendarSource[] = [
  { id: 'google-work', name: 'Work', provider: 'google', account: 'agent@example.test', color: '#247a52', readOnly: false, mock: true },
  { id: 'outlook-viewings', name: 'Viewings', provider: 'outlook', account: 'office@example.test', color: '#b45a26', readOnly: false, mock: true },
  { id: 'outlook-team', name: 'Team', provider: 'outlook', account: 'team@example.test', color: '#4263a8', readOnly: true, mock: true },
];
let events: CalendarEvent[] = [
  { id: 'event-briefing', calendarId: 'google-work', title: 'Morning briefing', start: dayAt(0, 9), end: dayAt(0, 9, 30), allDay: false, location: 'Office', revision: 1, createdAt: timestamp, updatedAt: timestamp, mock: true },
  { id: 'event-viewing', calendarId: 'outlook-viewings', title: 'Property viewing', start: dayAt(0, 9, 15), end: dayAt(0, 10, 15), allDay: false, location: 'Willow Park', revision: 1, createdAt: timestamp, updatedAt: timestamp, mock: true },
  { id: 'event-team-leave', calendarId: 'outlook-team', title: 'Team leave', start: dayAt(0, 0), end: dayAt(1, 0), allDay: true, location: '', revision: 1, createdAt: timestamp, updatedAt: timestamp, mock: true },
  { id: 'event-personal-leave', calendarId: 'google-work', title: 'Personal leave', start: dayAt(2, 0), end: dayAt(2, 23, 59), allDay: true, location: '', revision: 1, createdAt: timestamp, updatedAt: timestamp, mock: true },
  { id: 'event-summer-leave', calendarId: 'google-work', title: 'Summer leave', start: '2026-07-13T00:00:00.000Z', end: '2026-07-14T00:00:00.000Z', allDay: true, location: '', revision: 1, createdAt: timestamp, updatedAt: timestamp, mock: true },
  { id: 'event-handover', calendarId: 'google-work', title: 'Overnight handover', start: dayAt(0, 23), end: dayAt(1, 1), allDay: false, location: 'Online', revision: 1, createdAt: timestamp, updatedAt: timestamp, mock: true },
  ...(extremeBoundaryProof ? [
    { id: 'event-legacy-plus-12', calendarId: 'google-work', title: 'UTC+12 legacy leave', start: '2026-07-12T12:00:00.000Z', end: '2026-07-13T12:00:00.000Z', allDay: true, location: '', revision: 1, createdAt: timestamp, updatedAt: timestamp, mock: true } satisfies CalendarEvent,
    { id: 'event-padding-only', calendarId: 'google-work', title: 'Padding-only call', start: '2026-07-12T13:00:00.000Z', end: '2026-07-12T14:00:00.000Z', allDay: false, location: '', revision: 1, createdAt: timestamp, updatedAt: timestamp, mock: true } satisfies CalendarEvent,
  ] : []),
];
let eventSequence = events.length;
const nextEvent = (id: string, fields: CalendarEventFields, revision: number): CalendarEvent => ({
  id, ...fields, allDay: fields.allDay ?? false, revision, createdAt: timestamp, updatedAt: new Date().toISOString(), mock: true,
});
const root = document.querySelector('#root');
if (!(root instanceof HTMLElement)) throw new Error('Calendar proof root is missing.');
const search = new URLSearchParams(location.search);
const revokeMutation = (operation: 'create' | 'update' | 'delete') => {
  if (search.get('revoke-mutation') !== operation || document.documentElement.dataset.calendarMutationRevoked === '1') return;
  document.documentElement.dataset.calendarMutationRevoked = '1';
  throw new OfficeRequestError('Calendar access was revoked.', 403);
};
const readSources = () => {
  document.documentElement.dataset.calendarSourceReads = String(Number(document.documentElement.dataset.calendarSourceReads ?? '0') + 1);
  if (search.has('source-bootstrap-fails-once') && document.documentElement.dataset.calendarSourceReads === '1') {
    throw new OfficeRequestError('Calendar sources are temporarily unavailable.', 503);
  }
  return sources;
};
const readEvents = async (url: URL) => {
  document.documentElement.dataset.calendarReads = String(Number(document.documentElement.dataset.calendarReads ?? '0') + 1);
  if (search.has('revoke-access') && Number(document.documentElement.dataset.calendarReads) > 1) {
    throw new OfficeRequestError('Calendar access was revoked.', 403);
  }
  if (search.has('event-refresh-fails-once') && Number(document.documentElement.dataset.calendarReads) > 1
    && document.documentElement.dataset.calendarEventRefreshFailed !== '1') {
    document.documentElement.dataset.calendarEventRefreshFailed = '1';
    throw new OfficeRequestError('Calendar events are temporarily unavailable.', 500);
  }
  if (search.has('slow-stale-read') && Number(document.documentElement.dataset.calendarReads) > 1) {
    await new Promise(resolve => { window.setTimeout(resolve, 250); });
  }
  const selected = new Set(url.searchParams.getAll('calendar'));
  const start = url.searchParams.get('start') ?? '';
  const end = url.searchParams.get('end') ?? '';
  document.documentElement.dataset.calendarLastQuery = JSON.stringify({ start, end });
  return events.filter(event => (selected.size === 0 || selected.has(event.calendarId)) && event.start < end && event.end > start);
};
const officeClient: OfficeClient = {
  async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    init.signal?.throwIfAborted();
    const url = new URL(path, location.origin);
    const method = init.method ?? 'GET';
    if (url.pathname === '/api/calendar-mock/initial' && method === 'GET') {
      return { sources: readSources(), events: await readEvents(url) } as T;
    }
    if (url.pathname === '/api/calendar-mock/sources' && method === 'GET') {
      return { sources: readSources() } as T;
    }
    if (url.pathname === '/api/calendar-mock/events' && method === 'GET') {
      return { events: await readEvents(url) } as T;
    }
    if (url.pathname === '/api/calendar-mock/events' && method === 'POST') {
      revokeMutation('create');
      const fields = JSON.parse(String(init.body)) as CalendarEventFields;
      if (sources.find(source => source.id === fields.calendarId)?.readOnly !== false) throw new Error('This calendar is read-only.');
      const event = nextEvent(`event-${String(++eventSequence)}`, fields, 1);
      events = [...events, event];
      document.documentElement.dataset.calendarLastMutation = JSON.stringify(event);
      document.documentElement.dataset.calendarMutations = String(Number(document.documentElement.dataset.calendarMutations ?? '0') + 1);
      return { event } as T;
    }
    const match = /^\/api\/calendar-mock\/events\/([^/]+)$/u.exec(url.pathname);
    if (!match) throw new Error(`Unexpected calendar request: ${method} ${url.pathname}`);
    const id = decodeURIComponent(match[1] ?? '');
    const current = events.find(event => event.id === id);
    if (!current) throw new Error('Event not found.');
    if (method === 'GET') return { event: current } as T;
    if (sources.find(source => source.id === current.calendarId)?.readOnly !== false) throw new Error('This calendar is read-only.');
    const body = JSON.parse(String(init.body)) as CalendarEventFields & { readonly expectedRevision: number };
    if (search.has('conflict') || current.revision !== body.expectedRevision) throw new Error('This event changed elsewhere. Refresh and try again.');
    if (method === 'PATCH') {
      revokeMutation('update');
      const { expectedRevision: _expectedRevision, ...fields } = body;
      if (sources.find(source => source.id === fields.calendarId)?.readOnly !== false) throw new Error('This calendar is read-only.');
      const event = { ...nextEvent(id, fields, current.revision + 1), createdAt: current.createdAt };
      events = events.map(item => item.id === id ? event : item);
      document.documentElement.dataset.calendarLastMutation = JSON.stringify(event);
      return { event } as T;
    }
    if (method === 'DELETE') {
      revokeMutation('delete');
      events = events.filter(event => event.id !== id);
      return {} as T;
    }
    throw new Error(`Unexpected calendar request method: ${method}`);
  },
  cancelPending() {},
  dispose() {},
};
const profile: AuthenticatedOfficeProfile = {
  authenticated: true,
  user: { id: 'proof-user', email: 'agent@example.test', name: 'Proof agent' },
  organisationId: 'proof-org',
  organisations: [{ id: 'proof-org', name: 'Proof agency', role: 'owner' }],
};
function CalendarProof() {
  const [hash, setHash] = useState(() => location.hash || '#calendar');
  useEffect(() => {
    const syncHash = () => { setHash(location.hash || '#calendar'); };
    window.addEventListener('hashchange', syncHash);
    window.addEventListener('popstate', syncHash);
    return () => { window.removeEventListener('hashchange', syncHash); window.removeEventListener('popstate', syncHash); };
  }, []);
  const navigate = useCallback((nextHash: string) => {
    if (nextHash === hash) return;
    history.pushState(null, '', `${location.pathname}${location.search}${nextHash}`);
    setHash(nextHash);
  }, [hash]);
  return <div className="embedded-account"><main id="main" className="calendar-main"><CalendarPage
      client={officeClient}
      profile={profile}
      hash={hash}
      onNavigate={navigate}
      onLaunch={async () => undefined}
      onProfileChange={async () => undefined}
      onLinkChat={async () => undefined}
    /></main></div>;
}

createRoot(root).render(<StrictMode><CalendarProof /></StrictMode>);
