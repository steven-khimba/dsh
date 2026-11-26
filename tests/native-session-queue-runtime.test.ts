import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { SessionUpdateQueueRequest } from '@deepseek-ai/dsh-api-session-controller/types';
import { afterEach, expect, it, vi } from 'vitest';
import { installNativeSessionQueue } from '../packages/hosted-office/src/native-session-queue.js';

const admissionId = 'f4c7b00d-8975-4f43-af0f-229f5ff93d22';
const conversationId = 'session-1';
const message = (id: string, text: string, kind = 'user') => ({
  role: 'user', id, source: { kind }, content: [{ type: 'text', text }],
});
afterEach(() => vi.unstubAllGlobals());

function fixture(nextTurn = [message('a', 'Pending prompt')], nextStep: ReturnType<typeof message>[] = []) {
  type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  let handler: Handler | undefined;
  let quiescing = false;
  const session = { seq: 12, header: { origin: 'user' } };
  const agent = { status: 'running', session, inbox: { nextTurn, nextStep } };
  const getAgent = vi.fn((): typeof agent | undefined => agent);
  const getSession = vi.fn(() => session);
  const boundary: { openTurnStartSeq: number | null; lastTurn: number } = { openTurnStartSeq: 7, lastTurn: 3 };
  const updateQueue = vi.fn(async ({ action, itemId }: SessionUpdateQueueRequest) => {
    const list = nextTurn.some(item => item.id === itemId) ? nextTurn : nextStep;
    const index = list.findIndex(item => item.id === itemId);
    const item = list[index]!;
    switch (action.kind) {
      case 'edit': list.splice(index, 1, { ...item, content: [...action.content] }); break;
      case 'remove': list.splice(index, 1); break;
      case 'steer': list.splice(index, 1); nextStep.push(item); break;
    }
    session.seq += action.kind === 'steer' ? 2 : 1;
    return { accepted: true };
  });
  const canFlushSession = vi.fn(() => true);
  const groupNativeSteer = vi.fn(() => true);
  const prepareNativeSteer = vi.fn(() => groupNativeSteer);
  const flushSession = vi.fn(async () => session.seq);
  const authority = vi.fn(async (_url: URL, _init: RequestInit) => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', authority);
  const ctx = {
    webServer: { register: (route: { path: string; handler: Handler }) => {
      expect(route.path).toBe('/__office/native-session-queue');
      handler = route.handler;
      return () => {};
    } },
    agents: { get: getAgent, turnBoundaryOf: () => boundary }, sessions: { get: getSession }, sessionController: { updateQueue },
  } as unknown as Parameters<typeof installNativeSessionQueue>[0];
  const persistence = { canFlushSession, prepareNativeSteer, flushSession } as unknown as Parameters<typeof installNativeSessionQueue>[1];
  installNativeSessionQueue(ctx, persistence, () => quiescing);
  async function request(payload: object, admission: string | null = admissionId) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ conversationId, ...payload }))]), {
      method: 'POST', headers: admission === null ? {} : { 'x-office-conversation-admission': admission },
    }) as unknown as IncomingMessage;
    let status = 0;
    let body: unknown;
    const res = { destroyed: false, writeHead: (code: number) => { status = code; },
      end: (value: string) => { body = JSON.parse(value) as unknown; } } as unknown as ServerResponse;
    if (!handler) throw new Error('Queue route was not registered');
    await handler(req, res);
    return { status, body };
  }
  async function list(cursor?: string) {
    const result = await request({ kind: 'list', ...(cursor === undefined ? {} : { cursor }) });
    expect(result.status).toBe(200);
    return result.body as { items: { id: string; revision: string; text: string }[]; available: boolean; nextCursor: string | null };
  }
  const mutate = (kind: 'edit' | 'remove' | 'steer', item: { id: string; revision: string }, text?: string) =>
    request({ kind, itemId: item.id, expectedRevision: item.revision, ...(text === undefined ? {} : { text }) });
  return { request, list, mutate, authority, getAgent, getSession, agent, session, boundary, nextTurn, nextStep,
    updateQueue, canFlushSession, prepareNativeSteer, groupNativeSteer, flushSession, quiesce: () => { quiescing = true; } };
}

it('returns only bounded human queue rows and no raw attachments or internal content', async () => {
  const file = message('file', 'Owner message');
  file.content.push({ type: 'file', text: 'private object path' });
  file.content.push({ type: 'reasoning', text: 'internal thought' });
  const retries = Array.from({ length: 11 }, (_, index) => message(`retry-${index}`, 'Retry', 'retry'));
  const runtime = fixture([message('scheduled', 'Private scheduled instructions', 'schedule'), file, ...retries], [message('s', 'Steering')]);
  const first = await runtime.list();
  expect(first).toMatchObject({ available: true, nextCursor: expect.stringMatching(/^10\.[a-f0-9]{64}$/u) });
  expect(first.items).toHaveLength(10);
  expect(first.items[0]).toEqual({ id: 'file', revision: expect.stringMatching(/^[a-f0-9]{64}$/u),
    text: 'Owner message', placement: 'queued', canEdit: false, canSteer: true, hasAttachments: true });
  expect(JSON.stringify(first)).not.toMatch(/private object path|internal thought|scheduled/u);
  const rest = await runtime.list(first.nextCursor!);
  expect(rest).toMatchObject({ available: true, nextCursor: null,
    items: [{ id: 'retry-9' }, { id: 'retry-10' }, { id: 's', placement: 'steering', canSteer: false }] });
  expect(await runtime.list()).toEqual(first);
  expect(runtime.authority.mock.calls[0]?.[0].pathname).toBe('/native-rename/authority');
  expect(runtime.authority.mock.calls[0]?.[1].body).toBe(JSON.stringify({ admissionId, conversationId }));
  expect(runtime.flushSession).not.toHaveBeenCalled();
});

it('caps encoded pages and prevents editing a truncated row', async () => {
  const runtime = fixture(Array.from({ length: 10 }, (_, index) => message(`long-${index}`, '\u0000'.repeat(32_000) + 'tail')));
  const first = await runtime.list();
  expect(first.nextCursor).toMatch(/^4\.[a-f0-9]{64}$/u);
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(769 * 1024);
  expect(first.items[0]).toMatchObject({ canEdit: false });
  expect(first.items[0]?.text).toHaveLength(32_000);
  expect(first.items[0]?.text.endsWith('…')).toBe(true);
  expect(await runtime.mutate('edit', first.items[0]!, 'Replacement')).toMatchObject({ status: 409, body: { code: 'queue_changed' } });
  expect(runtime.updateQueue).not.toHaveBeenCalled();
});

it('keeps historical lone surrogates out of the native JSON page without offering a lossy edit', async () => {
  const runtime = fixture([message('legacy', 'High\uD800, low\uDC00, pair 😀'), message('current', 'Pair 😀')]);
  const page = await runtime.list();
  expect(page.items).toMatchObject([
    { id: 'legacy', text: 'High\uFFFD, low\uFFFD, pair 😀', canEdit: false },
    { id: 'current', text: 'Pair 😀', canEdit: true },
  ]);
  expect(await runtime.mutate('edit', page.items[0]!, 'Replacement')).toMatchObject({ status: 409, body: { code: 'queue_changed' } });
  expect(runtime.updateQueue).not.toHaveBeenCalled();
});

it('uses the pinned edit, steer and remove actions and checkpoints their queue writes', async () => {
  const runtime = fixture();
  const [item] = (await runtime.list()).items;
  expect(await runtime.mutate('edit', item!, ' Revised ')).toEqual({ status: 200, body: { accepted: true } });
  expect(runtime.updateQueue).toHaveBeenLastCalledWith({ sessionId: conversationId, itemId: 'a',
    action: { kind: 'edit', content: [{ type: 'text', text: ' Revised ' }] } });
  expect(runtime.flushSession).toHaveBeenCalledWith(conversationId, expect.any(AbortSignal));
  expect(await runtime.mutate('remove', item!)).toMatchObject({ status: 409, body: { code: 'queue_changed' } });
  const [edited] = (await runtime.list()).items;
  expect(await runtime.mutate('steer', edited!)).toMatchObject({ status: 200 });
  expect(runtime.updateQueue).toHaveBeenLastCalledWith({ sessionId: conversationId, itemId: 'a', action: { kind: 'steer' } });
  expect(runtime.prepareNativeSteer).toHaveBeenCalledExactlyOnceWith(conversationId, 13, 'a');
  expect(runtime.groupNativeSteer).toHaveBeenCalledExactlyOnceWith(15);
  const [steering] = (await runtime.list()).items;
  expect(await runtime.mutate('remove', steering!)).toMatchObject({ status: 200 });
  expect(runtime.updateQueue).toHaveBeenLastCalledWith({ sessionId: conversationId, itemId: 'a', action: { kind: 'remove' } });
  expect(runtime.flushSession).toHaveBeenCalledTimes(3);
  expect((await runtime.list()).items).toEqual([]);
});

it('rejects stale turn, ABA item versions and revoked authority before updating', async () => {
  const runtime = fixture();
  const [first] = (await runtime.list()).items;
  runtime.authority.mockImplementationOnce(async () => {
    runtime.boundary.openTurnStartSeq = 13;
    runtime.boundary.lastTurn += 1;
    return new Response(null, { status: 204 });
  });
  expect(await runtime.mutate('steer', first!)).toMatchObject({ status: 409 });
  const [nextTurn] = (await runtime.list()).items;
  runtime.nextTurn[0] = { ...runtime.nextTurn[0]! };
  expect(await runtime.mutate('remove', nextTurn!)).toMatchObject({ status: 409 });
  const [current] = (await runtime.list()).items;
  runtime.authority.mockResolvedValueOnce(new Response(null, { status: 401 }));
  expect(await runtime.mutate('remove', current!)).toMatchObject({ status: 401 });
  expect(runtime.updateQueue).not.toHaveBeenCalled();
});

it('never attaches a cold Agent and fails closed when persistence cannot confirm a mutation', async () => {
  const runtime = fixture();
  const [item] = (await runtime.list()).items;
  runtime.getAgent.mockReturnValueOnce(undefined);
  expect(await runtime.list()).toEqual({ items: [], nextCursor: null, available: false });
  runtime.getAgent.mockReturnValueOnce(undefined);
  expect(await runtime.mutate('remove', item!)).toMatchObject({ status: 409 });
  expect(await runtime.request({ kind: 'list', offset: 0 })).toMatchObject({ status: 400 });
  expect(await runtime.request({ kind: 'remove', itemId: 'a', expectedRevision: item!.revision, text: '' })).toMatchObject({ status: 400 });
  expect(await runtime.request({ kind: 'list' }, null)).toMatchObject({ status: 401 });
  runtime.session.seq = 49_999;
  expect(await runtime.mutate('steer', item!)).toMatchObject({ status: 409, body: { code: 'conversation_history_limit' } });
  runtime.canFlushSession.mockReturnValueOnce(false);
  expect(await runtime.mutate('remove', item!)).toMatchObject({ status: 503, body: { code: 'service_unavailable' } });
  expect(runtime.updateQueue).not.toHaveBeenCalled();
  runtime.flushSession.mockResolvedValueOnce(49_999);
  expect(await runtime.mutate('remove', item!)).toMatchObject({ status: 503, body: { code: 'queue_unconfirmed' } });
  expect(runtime.updateQueue).toHaveBeenCalledOnce();
  expect((await runtime.list()).items).toHaveLength(0);
});

it('cannot acknowledge an old queue mutation from a replacement Agent or Session checkpoint', async () => {
  const before = fixture();
  const [beforeItem] = (await before.list()).items;
  const updateQueue = before.updateQueue.getMockImplementation()!;
  before.updateQueue.mockImplementationOnce(async request => {
    const receipt = await updateQueue(request);
    before.getAgent.mockReturnValueOnce({ ...before.agent });
    return receipt;
  });
  expect(await before.mutate('remove', beforeItem!)).toMatchObject({ status: 503, body: { code: 'queue_unconfirmed' } });
  expect(before.flushSession).not.toHaveBeenCalled();

  const during = fixture();
  const [duringItem] = (await during.list()).items;
  during.flushSession.mockImplementationOnce(async () => {
    during.getSession.mockReturnValueOnce({ ...during.session });
    return during.session.seq + 10;
  });
  expect(await during.mutate('remove', duringItem!)).toMatchObject({ status: 503, body: { code: 'queue_unconfirmed' } });
  expect(during.flushSession).toHaveBeenCalledOnce();
});

it('rejects continuations after queue membership drift without depending on unrelated turn activity', async () => {
  const runtime = fixture(Array.from({ length: 12 }, (_, index) => message(`item-${index}`, 'Pending')));
  const first = await runtime.list();
  const cursor = first.nextCursor!;
  expect(await runtime.request({ kind: 'list', cursor: cursor.replace(/^10/u, '11') })).toMatchObject({ status: 409 });
  expect(await runtime.request({ kind: 'list', cursor: `${cursor}\n` })).toMatchObject({ status: 400 });
  runtime.session.seq += 5;
  runtime.boundary.lastTurn += 1;
  expect((await runtime.list(cursor)).items.map(item => item.id)).toEqual(['item-10', 'item-11']);
  runtime.getAgent.mockReturnValueOnce(undefined);
  expect(await runtime.request({ kind: 'list', cursor })).toMatchObject({ status: 409 });
  runtime.nextTurn.shift();
  expect(await runtime.request({ kind: 'list', cursor })).toMatchObject({ status: 409, body: { code: 'queue_changed' } });
  const refreshed = await runtime.list();
  expect((await runtime.list(refreshed.nextCursor!)).items.map(item => item.id)).toEqual(['item-11']);
});
