import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { installNativeSessionCancel } from '../packages/hosted-office/src/native-session-cancel.js';

const admissionId = 'f4c7b00d-8975-4f43-af0f-229f5ff93d22';
const input = { conversationId: 'session-1', turnSequence: 7, turnStartedAt: 1000 };
afterEach(() => vi.unstubAllGlobals());

function fixture() {
  type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  let handler: Handler | undefined;
  let quiescing = false;
  const agent = { status: 'running', session: { isOwnSeq: vi.fn(() => true) } };
  const get = vi.fn((): typeof agent | undefined => agent);
  const getSession = vi.fn((): typeof agent.session | undefined => agent.session);
  const boundary: { openTurnStartSeq: number | null } = { openTurnStartSeq: input.turnSequence };
  const turnBoundaryOf = vi.fn(() => boundary);
  const cancel = vi.fn(() => ({ accepted: true }));
  const events: { type: string; seq: number; time: number }[] = [];
  events[input.turnSequence] = { type: 'turn/start', seq: input.turnSequence, time: input.turnStartedAt };
  const dispose = vi.fn();
  const observeSession = vi.fn(async () => ({ source: 'live', events: events.slice(), [Symbol.dispose]: dispose }));
  const authority = vi.fn(async (_url: URL, _init: RequestInit) => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', authority);
  const context = {
    webServer: { register: (route: { path: string; handler: Handler }) => {
      expect(route.path).toBe('/__office/native-session-cancel');
      handler = route.handler;
      return () => {};
    } },
    agents: { get, turnBoundaryOf },
    sessions: { get: getSession },
    sessionQuery: { observeSession },
    sessionController: { cancel },
  } as unknown as Parameters<typeof installNativeSessionCancel>[0];
  installNativeSessionCancel(context, () => quiescing);
  async function request(payload: unknown = input, admission: string | null = admissionId) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), {
      method: 'POST', headers: admission === null ? {} : { 'x-office-conversation-admission': admission },
    }) as unknown as IncomingMessage;
    let status = 0;
    let body: unknown;
    const res = { destroyed: false, writeHead: (value: number) => { status = value; },
      end: (value: string) => { body = JSON.parse(value) as unknown; } } as unknown as ServerResponse;
    if (!handler) throw new Error('Stop route was not registered');
    await handler(req, res);
    return { status, body };
  }
  return { request, get, getSession, agent, boundary, cancel, events, observeSession, dispose, authority, quiesce: () => { quiescing = true; } };
}

it('invokes the normal Web Stop command as soon as the exact turn is visible in the live log', async () => {
  const runtime = fixture();
  // The newly appended event is available on the attached Session without a remote write or flush.
  expect(await runtime.request()).toEqual({ status: 200, body: { accepted: true } });
  expect(runtime.observeSession).toHaveBeenCalledExactlyOnceWith(input.conversationId,
    { projectionMode: 'none', signal: expect.any(AbortSignal) });
  expect(runtime.dispose).toHaveBeenCalledOnce();
  expect(runtime.authority.mock.calls[0]?.[0].pathname).toBe('/native-rename/authority');
  expect(runtime.authority.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', body: JSON.stringify({ admissionId, conversationId: input.conversationId }) });
  expect(runtime.cancel).toHaveBeenCalledExactlyOnceWith({ sessionId: input.conversationId });
});

it('requires an attached running Agent and a live turn start matching both coordinates', async () => {
  const runtime = fixture();
  expect(await runtime.request({ ...input, turnSequence: '7' })).toMatchObject({ status: 400 });
  expect(await runtime.request({ ...input, turnSequence: 50_000 })).toMatchObject({ status: 400 });
  expect(await runtime.request(input, null)).toMatchObject({ status: 401 });
  runtime.get.mockReturnValueOnce(undefined);
  expect(await runtime.request()).toMatchObject({ status: 409, body: { code: 'turn_changed' } });
  expect(runtime.observeSession).not.toHaveBeenCalled();
  runtime.observeSession.mockResolvedValueOnce({ source: 'prepared', events: runtime.events, [Symbol.dispose]: runtime.dispose });
  expect(await runtime.request()).toMatchObject({ status: 409 });
  runtime.events[input.turnSequence] = { type: 'turn/end', seq: input.turnSequence, time: input.turnStartedAt };
  expect(await runtime.request()).toMatchObject({ status: 409 });
  runtime.events[input.turnSequence] = { type: 'turn/start', seq: input.turnSequence, time: input.turnStartedAt };
  expect(await runtime.request({ ...input, turnStartedAt: 999 })).toMatchObject({ status: 409 });
  expect(runtime.authority).not.toHaveBeenCalled();
  expect(runtime.cancel).not.toHaveBeenCalled();
});

it('rechecks attachment, running status and turn after the one-use authority call', async () => {
  const runtime = fixture();
  runtime.authority.mockImplementationOnce(async () => {
    runtime.boundary.openTurnStartSeq = input.turnSequence + 10;
    return new Response(null, { status: 204 });
  });
  expect(await runtime.request()).toMatchObject({ status: 409, body: { code: 'turn_changed' } });
  runtime.boundary.openTurnStartSeq = input.turnSequence;
  runtime.authority.mockImplementationOnce(async () => {
    runtime.get.mockReturnValueOnce({ ...runtime.agent });
    return new Response(null, { status: 204 });
  });
  expect(await runtime.request()).toMatchObject({ status: 409 });
  runtime.authority.mockImplementationOnce(async () => {
    runtime.getSession.mockReturnValueOnce({ ...runtime.agent.session });
    return new Response(null, { status: 204 });
  });
  expect(await runtime.request()).toMatchObject({ status: 409 });
  runtime.authority.mockImplementationOnce(async () => {
    runtime.agent.status = 'idle';
    return new Response(null, { status: 204 });
  });
  expect(await runtime.request()).toMatchObject({ status: 409 });
  expect(runtime.cancel).not.toHaveBeenCalled();
});

it('skips admission if the open turn changes while taking the live log observation', async () => {
  const runtime = fixture();
  runtime.observeSession.mockImplementationOnce(async () => {
    runtime.boundary.openTurnStartSeq = null;
    return { source: 'live', events: runtime.events, [Symbol.dispose]: runtime.dispose };
  });
  expect(await runtime.request()).toMatchObject({ status: 409, body: { code: 'turn_changed' } });
  expect(runtime.authority).not.toHaveBeenCalled();
  expect(runtime.cancel).not.toHaveBeenCalled();
});

it('skips inherited turns and fences revocation or workspace stop during authority', async () => {
  const runtime = fixture();
  runtime.agent.session.isOwnSeq.mockReturnValueOnce(false);
  expect(await runtime.request()).toMatchObject({ status: 409 });
  runtime.authority.mockResolvedValueOnce(new Response(null, { status: 401 }));
  expect(await runtime.request()).toMatchObject({ status: 401 });
  runtime.authority.mockImplementationOnce(async () => {
    runtime.quiesce();
    return new Response(null, { status: 204 });
  });
  expect(await runtime.request()).toMatchObject({ status: 503 });
  expect(runtime.cancel).not.toHaveBeenCalled();
});
