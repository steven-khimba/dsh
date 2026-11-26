import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { nativeMockCalendar } from '../apps/gateway/src/calendar-mock.js';
import { issueNativeSession, readNativePrincipal } from '../apps/gateway/src/native-sessions.js';
import type { AppBindings, NativePrincipal } from '../apps/gateway/src/types.js';
import { environment } from './helpers.js';

async function fixture() {
  const f = await environment();
  f.env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  const credentials = await issueNativeSession(f.env, 'alice');
  const principal = await readNativePrincipal(f.env, credentials.accessToken) as NativePrincipal;
  const calendarRequest = vi.fn(async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/sources')) return Response.json({ sources: [{ id: 'mock-google-primary', mock: true }] });
    if (request.method === 'PATCH') return Response.json({ error: { code: 'revision_conflict', message: 'Changed' } }, { status: 409 });
    return Response.json({ event: { id: url.pathname.split('/').at(-1) } });
  });
  Object.assign(f.stub, { calendarRequest });
  const app = new Hono<AppBindings>();
  app.use('*', async (c, next) => { c.set('principal', principal); await next(); });
  app.route('/api/mobile/v1/calendar-mock', nativeMockCalendar);
  const request = (path: string, method = 'GET', body?: unknown) => app.fetch(new Request(
    `${f.env.APP_ORIGIN}/api/mobile/v1/calendar-mock${path}`,
    { method, body: body === undefined ? undefined : JSON.stringify(body), headers: body === undefined ? {} : { 'content-type': 'application/json' } },
  ), f.env);
  return { ...f, calendarRequest, request };
}

describe('native mock-calendar adapter', () => {
  it('forwards only the exposed synthetic calendar contract to the private workspace owner', async () => {
    const f = await fixture();
    const sources = await f.request('/sources');
    expect(sources.status).toBe(200);
    expect(await sources.json()).toEqual({ sources: [{ id: 'mock-google-primary', mock: true }] });
    expect(f.calendarRequest).toHaveBeenCalledOnce();
    expect(new URL(f.calendarRequest.mock.calls[0]![0].url).pathname).toBe('/calendar-mock/sources');

    const eventId = crypto.randomUUID();
    const event = await f.request(`/events/${eventId}`);
    expect(event.status).toBe(200);
    expect(new URL(f.calendarRequest.mock.calls[1]![0].url).pathname).toBe(`/calendar-mock/events/${eventId}`);

    for (const path of ['/', '/settings', '/events/not-an-id', `/events/${eventId}/history`]) {
      expect((await f.request(path)).status, path).toBe(404);
    }
    expect(f.calendarRequest).toHaveBeenCalledTimes(2);
  });

  it('preserves owner mutation method and body while normalising its conflict envelope', async () => {
    const f = await fixture();
    const id = crypto.randomUUID();
    const response = await f.request(`/events/${id}`, 'PATCH', { expectedRevision: 2, title: 'Changed' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'revision_conflict', message: 'Changed', retryable: false,
      requestId: expect.any(String) });
    const forwarded = f.calendarRequest.mock.calls[0]![0];
    expect(forwarded.method).toBe('PATCH');
    expect(await forwarded.json()).toEqual({ expectedRevision: 2, title: 'Changed' });
  });
});
