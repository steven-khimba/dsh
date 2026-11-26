import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { normalizeSessionTitle } from '@deepseek-ai/dsh-session-title';
import { afterEach, expect, it, vi } from 'vitest';
import { installNativeSessionRename } from '../packages/hosted-office/src/native-session-rename.js';

const admissionId = 'f4c7b00d-8975-4f43-af0f-229f5ff93d22';
afterEach(() => vi.unstubAllGlobals());

function fixture(initialSequence = 7) {
  type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  type Event = { type: string; seq: number; data: { source: { kind: string }; messageSeqs: number[]; title: string } };
  let handler: Handler | undefined;
  let stopping = false;
  let title = 'Initial title';
  const session = { seq: initialSequence };
  const liveEvents = new Map<number, Event>();
  const savedEvents = new Map<number, Event>();
  const rename = vi.fn((_session: typeof session, next: string) => {
    title = normalizeSessionTitle(next, 80);
    liveEvents.set(session.seq, { type: 'session/title', seq: session.seq,
      data: { source: { kind: 'user' }, messageSeqs: [], title } });
    session.seq += 1;
  });
  const resolveAgent = vi.fn(async (): Promise<{ agent: { session: typeof session } } | { error: { code: string } }> => ({ agent: { session } }));
  const flushSession = vi.fn(async () => {
    for (const [seq, event] of liveEvents) savedEvents.set(seq, event);
    return session.seq;
  });
  const readDurableEvent = vi.fn(async (_id: string, seq: number) => savedEvents.get(seq));
  const authority = vi.fn(async (_url: URL, _init: RequestInit) => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', authority);
  const context = {
    webServer: { register: (route: { path: string; handler: Handler }) => {
      expect(route.path).toBe('/__office/native-session-rename');
      handler = route.handler;
      return () => {};
    } },
    sessionController: { resolveAgent },
    sessions: { get: () => session },
    sessionTitle: { rename, get: () => ({ title }) },
  } as unknown as Parameters<typeof installNativeSessionRename>[0];
  const persistence = {
    canFlushSession: () => true, flushSession, readDurableEvent,
  } as unknown as Parameters<typeof installNativeSessionRename>[1];
  installNativeSessionRename(context, persistence, () => stopping);
  async function request(expectedRevision: string, proposed: string, admission: string | null = admissionId) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({
      conversationId: 'session-1', expectedRevision, title: proposed,
    }))]), { method: 'POST', headers: admission === null ? {} : { 'x-office-rename-admission': admission } }) as unknown as IncomingMessage;
    let status = 0;
    let body: unknown;
    const res = { destroyed: false, writeHead: (value: number) => { status = value; },
      end: (value: string) => { body = JSON.parse(value) as unknown; } } as unknown as ServerResponse;
    if (!handler) throw new Error('Rename route was not registered');
    await handler(req, res);
    return { status, body };
  }
  return { request, rename, flushSession, resolveAgent, readDurableEvent, authority,
    currentAgent: { session }, stop: () => { stopping = true; } };
}

it('flushes a manual rename before acknowledging it and replays only its exact durable slot', async () => {
  const runtime = fixture();
  runtime.flushSession.mockRejectedValueOnce(new Error('Lost checkpoint'));
  expect(await runtime.request('7', '  A   new title ')).toMatchObject({ status: 503 });
  expect(runtime.rename).toHaveBeenCalledOnce();
  expect(await runtime.request('7', 'A new title')).toEqual({ status: 200, body: { title: 'A new title', revision: '8' } });
  expect(runtime.readDurableEvent).toHaveBeenCalledWith('session-1', 7, expect.any(AbortSignal));
  expect(await runtime.request('7', 'Other title')).toMatchObject({ status: 409, body: { code: 'revision_conflict' } });
  expect(runtime.rename).toHaveBeenCalledOnce();
});

it('preserves retries at capacity and rejects new events, unusable titles, and non-canonical revisions', async () => {
  const runtime = fixture(49_999);
  expect(await runtime.request('49999', 'Last title')).toMatchObject({ status: 200, body: { revision: '50000' } });
  expect(await runtime.request('50000', 'Extra title')).toMatchObject({ status: 409, body: { code: 'conversation_history_limit' } });
  expect(await runtime.request('49999', 'Last title')).toMatchObject({ status: 200, body: { revision: '50000' } });
  expect(await runtime.request('49999', '\u200b')).toMatchObject({ status: 400, body: { code: 'invalid_title' } });
  expect(await runtime.request('49999\n', 'Title')).toMatchObject({ status: 400 });
  expect(runtime.rename).toHaveBeenCalledOnce();
});

it('keeps transient activation failures distinct from an owner-confirmed missing conversation', async () => {
  const runtime = fixture();
  runtime.resolveAgent.mockResolvedValueOnce({ error: { code: 'session/agent-busy' } });
  expect(await runtime.request('7', 'New title')).toMatchObject({ status: 503 });
  runtime.resolveAgent.mockResolvedValueOnce({ error: { code: 'session/not-found' } });
  expect(await runtime.request('7', 'New title')).toMatchObject({ status: 404, body: { code: 'conversation_unavailable' } });
  runtime.stop();
  expect(await runtime.request('7', 'New title')).toMatchObject({ status: 503 });
  expect(runtime.rename).not.toHaveBeenCalled();
  expect(runtime.resolveAgent).toHaveBeenCalledTimes(2);
});

it('rechecks the native admission after asynchronous agent resolution and rejects a revoked device', async () => {
  const runtime = fixture();
  let completeResolution!: () => void;
  runtime.resolveAgent.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { completeResolution = resolve; });
    return { agent: runtime.currentAgent };
  });
  const awaitingResolution = runtime.request('7', 'New title');
  await vi.waitFor(() => expect(runtime.resolveAgent).toHaveBeenCalledOnce());
  expect(runtime.authority).not.toHaveBeenCalled();
  runtime.authority.mockResolvedValueOnce(new Response(null, { status: 401 }));
  completeResolution();
  expect(await awaitingResolution).toMatchObject({ status: 401, body: { code: 'authentication_required' } });
  const [url, request] = runtime.authority.mock.calls[0]!;
  expect(url.pathname).toBe('/native-rename/authority');
  expect(request).toMatchObject({ method: 'POST', body: JSON.stringify({ admissionId, conversationId: 'session-1' }) });
  expect(runtime.rename).not.toHaveBeenCalled();
  expect(runtime.flushSession).not.toHaveBeenCalled();
  expect(await runtime.request('7', 'New title', null)).toMatchObject({ status: 401 });
  expect(runtime.resolveAgent).toHaveBeenCalledOnce();
});
