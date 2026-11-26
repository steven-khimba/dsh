import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session';
import { afterEach, expect, it, vi } from 'vitest';
import { installNativeSessionFork } from '../packages/hosted-office/src/native-session-fork.js';

const childId = `ios-${'A'.repeat(43)}`;
const sourceId = 'source-conversation';
const admissionId = 'f4c7b00d-8975-4f43-af0f-229f5ff93d22';
const workspacePath = '/workspace';

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  type ForkCommand = { conversationId: string; sourceId: string; expectedRevision: string; admissionId: string;
    inheritedEventCount: number; suffix: SessionEvent[]; agentPreset?: string };
  type Summary = { header: { id: string; cwd: string; createdAt: number; isSeeded: boolean };
    title: string; inheritedEventCount: number; eventCount: number; revision: string };
  let handler: Handler | undefined;
  let marker: SessionEvent | undefined;
  let summary: Summary | null = null;
  let commitStatus = 200;
  const events: SessionEvent[] = [
    { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
    { type: 'turn/end', seq: SessionSeq(1), time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/title', seq: SessionSeq(2), time: 3, data: { title: 'Source title', source: { kind: 'user' }, messageSeqs: [] } },
    { type: 'turn/start', seq: SessionSeq(3), time: 4, data: { turn: 2 } },
  ];
  const observeSession = vi.fn(async () => ({
    header: { id: sourceId, cwd: workspacePath, agentPreset: 'old-preset' }, cursor: events.length - 1, events,
    projections: { values: { agentPreset: 'current-preset' } }, [Symbol.dispose]() {},
  }));
  const workspace = { path: workspacePath, sessionIds: [sourceId], attachSession: vi.fn(async (id: string) => {
    workspace.sessionIds.push(id);
  }) };
  const requests: Array<{ path: string; body: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: URL, request: RequestInit) => {
    const body = JSON.parse(String(request.body)) as ForkCommand;
    const path = url.pathname;
    requests.push({ path, body });
    if (path === '/native-rename/authority') return new Response(null, { status: 204 });
    expect(path).toBe('/native-forks/commit');
    if (commitStatus !== 200) return Response.json({ code: 'revision_conflict', message: 'The source changed.' }, { status: commitStatus });
    const eventCount = body.inheritedEventCount + body.suffix.length;
    marker = body.suffix[0];
    summary = { header: { id: childId, cwd: workspacePath, createdAt: 123, isSeeded: true },
      title: 'Source title', inheritedEventCount: body.inheritedEventCount, eventCount, revision: String(eventCount) };
    return Response.json(summary);
  }));
  const context = {
    webServer: { register: (route: { path: string; handler: Handler }) => {
      expect(route.path).toBe('/__office/native-session-fork');
      handler = route.handler;
      return () => {};
    } },
    workspaceRegistry: { list: () => [workspace], archivedSessionIds: [] }, sessionQuery: { observeSession },
  } as unknown as Parameters<typeof installNativeSessionFork>[0];
  const persistence = {
    durableSummary: vi.fn(async () => summary), readDurableEvent: vi.fn(async () => marker),
  } as unknown as Parameters<typeof installNativeSessionFork>[1];
  installNativeSessionFork(context, persistence, () => false);
  async function request(expectedRevision = '4') {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({
      conversationId: childId, sourceId, expectedRevision,
    }))]), { method: 'POST', headers: { 'x-office-conversation-admission': admissionId } }) as unknown as IncomingMessage;
    let status = 0;
    let body: unknown;
    const res = { destroyed: false, writeHead: (value: number) => { status = value; },
      end: (value: string) => { body = JSON.parse(value) as unknown; } } as unknown as ServerResponse;
    if (!handler) throw new Error('Fork route was not registered');
    await handler(req, res);
    return { status, body };
  }
  return { request, events, requests, observeSession, attach: workspace.attachSession,
    changeBeforeCommit: () => { commitStatus = 409; }, dropMarker: () => { marker = undefined; } };
}

it('forks the pinned completed prefix and preserves the actual source preset', async () => {
  const runtime = fixture();
  expect(await runtime.request()).toEqual({ status: 200, body: {
    id: childId, title: 'Source title', createdAt: 123, eventCount: 4, revision: '4',
  } });
  expect(runtime.requests).toEqual([
    { path: '/native-rename/authority', body: { admissionId, conversationId: childId } },
    { path: '/native-forks/commit', body: {
      admissionId, conversationId: childId, sourceId, expectedRevision: '4',
      agentPreset: 'current-preset', inheritedEventCount: 3,
      suffix: [{ type: 'session/end-seed', seq: 3, time: 3, data: { inherited: true } }],
    } },
  ]);
  expect(runtime.attach).toHaveBeenCalledExactlyOnceWith(childId);
  runtime.observeSession.mockRejectedValueOnce(new Error('The original was deleted'));
  expect(await runtime.request()).toMatchObject({ status: 200, body: { id: childId } });
  expect(runtime.observeSession).toHaveBeenCalledOnce();
  expect(runtime.requests.filter(request => request.path === '/native-forks/commit')).toHaveLength(1);
});

it('rejects a changed snapshot or a source without a completed turn before committing', async () => {
  const runtime = fixture();
  expect(await runtime.request('2')).toMatchObject({ status: 409, body: { code: 'revision_conflict' } });
  runtime.events.splice(1);
  expect(await runtime.request('1')).toMatchObject({ status: 409, body: { code: 'fork_unavailable' } });
  expect(runtime.requests.every(request => request.path === '/native-rename/authority')).toBe(true);
});

it('preserves an owner revision conflict and refuses to acknowledge an incomplete durable seed', async () => {
  const racing = fixture();
  racing.changeBeforeCommit();
  expect(await racing.request()).toMatchObject({ status: 409, body: { code: 'revision_conflict' } });
  expect(racing.attach).not.toHaveBeenCalled();

  const incomplete = fixture();
  expect(await incomplete.request()).toMatchObject({ status: 200 });
  incomplete.dropMarker();
  expect(await incomplete.request()).toMatchObject({ status: 503 });
  expect(incomplete.requests.filter(request => request.path === '/native-forks/commit')).toHaveLength(1);
});
