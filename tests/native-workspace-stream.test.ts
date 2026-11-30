import { describe, expect, it, vi } from 'vitest';
import { handleNativeSessionFollowUpgrade } from '../runtime/native-session-follow-bridge.mjs';
import { nativeConversationSse } from '../apps/gateway/src/native-workspace-stream.js';
import { issueNativeSession, readNativePrincipal } from '../apps/gateway/src/native-sessions.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

type SocketEvent = 'message' | 'close' | 'error';

class FakeWebSocket {
  readyState = WebSocket.OPEN;
  accepted = false;
  sent: string[] = [];
  closeCode?: number;
  private readonly listeners = new Map<SocketEvent, Array<(event: any) => void>>();

  accept() { this.accepted = true; }
  send(value: string) { this.sent.push(value); }
  close(code?: number) { this.closeCode = code; this.readyState = WebSocket.CLOSED; }
  addEventListener(type: SocketEvent, listener: (event: any) => void) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }
  emit(type: SocketEvent, event: any = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function mux(socket: FakeWebSocket, value: unknown) {
  const open = JSON.parse(socket.sent[0]!) as { streamId: string };
  socket.emit('message', { data: JSON.stringify({ type: 'item', streamId: open.streamId, value }) });
}

function parseSse(bytes: Uint8Array) {
  const text = new TextDecoder().decode(bytes);
  const data = text.split('\n').find(line => line.startsWith('data: '));
  if (!data) throw new Error('Missing SSE data');
  return JSON.parse(data.slice('data: '.length)) as Record<string, any>;
}

async function nextFrame(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const next = await reader.read();
  if (next.done) throw new Error('SSE stream ended early');
  return parseSse(next.value);
}

async function openOwnedStreamFixture() {
  const fixture = await createWorkspaceFixture();
  fixture.env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  const credentials = await issueNativeSession(fixture.env, 'alice');
  const principal = (await readNativePrincipal(fixture.env, credentials.accessToken))!;
  await fixture.workspace.runtimeRequest(new Request('http://office.internal/sessions', {
    method: 'POST', body: JSON.stringify({ header: { id: 'live-chat', createdAt: 1 } }),
  }), 'current');
  const socket = new FakeWebSocket();
  vi.spyOn(fixture.workspace, 'launch').mockResolvedValue();
  (fixture.workspace as any).containerFetch = vi.fn(async () => ({ status: 101, webSocket: socket }));
  const read = fixture.db.d1.prepare;
  const prepare = vi.spyOn(fixture.db.d1, 'prepare');
  const response = await fixture.workspace.nativeConversationStream(
    'live-chat', principal.sessionHash, principal.accessHash, principal.accessExpiresAt,
  );
  expect(response.status).toBe(200);
  expect(prepare).toHaveBeenCalledTimes(2);
  prepare.mockClear();
  return { fixture, principal, socket, prepare, read, reader: response.body!.getReader() };
}

const ownedStreamSnapshot = {
  type: 'snapshot', header: { id: 'live-chat', version: 4, createdAt: 1 },
  cursor: -1, records: [], hasMore: false, projections: { asOfSeq: -1, values: {} },
};

describe('native conversation stream', () => {
  it('streams opt-in thinking and tool activity while preserving stable opaque activity ids', async () => {
    const socket = new FakeWebSocket();
    const response = nativeConversationSse(socket as unknown as WebSocket, {
      conversationId: 'work', authorised: async () => true, resultReferences: () => [], activities: true,
      accessExpiresAt: Math.floor(Date.now() / 1_000) + 60,
    });
    const reader = response.body!.getReader();
    mux(socket, { type: 'snapshot', header: { id: 'work' }, cursor: -1, records: [], hasMore: false });
    expect(await nextFrame(reader)).toMatchObject({ type: 'snapshot', items: [] });

    mux(socket, { type: 'assistant-stream', frame: {
      type: 'start', attemptId: 'attempt-1', revision: 1, startedAfterSeq: -1,
    } });
    expect(await nextFrame(reader)).toMatchObject({ type: 'assistant', phase: 'start' });
    mux(socket, { type: 'assistant-stream', frame: {
      type: 'chunk', attemptId: 'attempt-1', revision: 2, index: 0, time: 1_000,
      chunk: { type: 'reasoning-delta', index: 0, text: 'private reasoning' },
    } });
    const thinking = await nextFrame(reader);
    expect(thinking).toMatchObject({
      type: 'assistant', phase: 'delta', text: '', truncated: false,
      activity: { id: 'activity:thinking:attempt-1', kind: 'thinking', state: 'running', title: 'Thinking' },
    });
    expect(JSON.stringify(thinking)).not.toContain('private reasoning');
    mux(socket, { type: 'assistant-stream', frame: {
      type: 'chunk', attemptId: 'attempt-1', revision: 3, index: 1, time: 5_000,
      chunk: { type: 'tool-call-delta', index: 1, arguments: 'private arguments' },
    } });
    const thought = await nextFrame(reader);
    expect(thought).toMatchObject({
      type: 'assistant', phase: 'delta', text: '', truncated: false,
      activity: { id: 'activity:thinking:attempt-1', state: 'completed', title: 'Thought', durationMs: 4_000 },
    });
    expect(JSON.stringify(thought)).not.toContain('private arguments');
    mux(socket, { type: 'assistant-stream', frame: {
      type: 'chunk', attemptId: 'attempt-1', revision: 4, index: 2, time: 5_500,
      chunk: { type: 'text-delta', index: 2, text: 'Answer' },
    } });
    expect(await nextFrame(reader)).toMatchObject({ type: 'assistant', phase: 'delta', text: 'Answer' });


    mux(socket, { type: 'event', event: {
      seq: 0, time: 6_000, type: 'tool/call',
      data: { callId: 'private-call', name: 'web_search', arguments: '{"secret":"query"}' },
    } });
    const started = await nextFrame(reader);
    expect(started).toMatchObject({
      type: 'durable', cursor: 0, items: [{
        kind: 'activity', sequence: 0,
        activity: { id: 'activity:tool:0', kind: 'webSearch', state: 'running', title: 'Web search' },
      }],
    });
    mux(socket, { type: 'event', event: {
      seq: 1, time: 7_000, type: 'tool/result',
      data: { message: { source: { callId: 'private-call' }, content: [{ type: 'text', text: 'private result' }] } },
    } });
    const completed = await nextFrame(reader);
    expect(completed).toMatchObject({
      type: 'durable', cursor: 1, items: [{
        kind: 'activity', sequence: 1,
        activity: { id: 'activity:tool:0', kind: 'webSearch', state: 'completed', title: 'Web search' },
      }],
    });
    expect(JSON.stringify([started, completed])).not.toMatch(/private-call|secret|query|private result/u);

    mux(socket, { type: 'event', event: {
      seq: 2, time: 8_000, type: 'subagent/catalog',
      data: {
        childId: 'session-valuation-comparables-11111111-1111-4111-8111-111111111111',
        label: 'Research comparable sales',
      },
    } });
    expect(await nextFrame(reader)).toMatchObject({
      type: 'durable', cursor: 2, items: [{
        activity: { kind: 'subagent', state: 'running', detail: 'Research comparable sales' },
      }],
    });
    mux(socket, { type: 'event', event: {
      seq: 3, time: 9_000, type: 'tool/call', surfaceOp: 'append',
      data: { callId: 'collect', name: 'estate_valuation_comparables_collect', arguments: '{}' },
    } });
    mux(socket, { type: 'event', event: {
      seq: 4, time: 10_000, type: 'tool/result', surfaceOp: 'append',
      data: { message: {
        toolCallId: 'collect', content: [{ type: 'text', text: '{"outcome":"completed","evidence":"private"}' }],
      } },
    } });
    expect(await nextFrame(reader)).toMatchObject({
      type: 'durable', cursor: 4, items: [{
        activity: { kind: 'subagent', state: 'completed', detail: 'Research comparable sales' },
      }],
    });
    mux(socket, { type: 'event', event: { seq: 5, time: 11_000, type: 'turn/end' } });
    mux(socket, { type: 'event', event: {
      seq: 6, time: 12_000, type: 'assistant/message', surfaceOp: 'append',
      data: { message: { content: [{ type: 'text', text: 'Finished' }] } },
    } });
    const afterTurn = await nextFrame(reader);
    expect(afterTurn).toMatchObject({ type: 'durable', cursor: 6, items: [{ kind: 'message', text: 'Finished' }] });
    expect(JSON.stringify(afterTurn)).not.toMatch(/subagent|interrupted/u);
    await reader.cancel();
  });

  it('opt-in controls expose the open turn beyond the history window and clear it before the next turn', async () => {
    const socket = new FakeWebSocket();
    const readEvent = vi.fn(() => ({ type: 'turn/start', seq: 1, time: 101, data: { private: 'not public' } }));
    const response = nativeConversationSse(socket as unknown as WebSocket, {
      conversationId: 'work', authorised: async () => true, resultReferences: () => [],
      accessExpiresAt: Math.floor(Date.now() / 1_000) + 60, controls: true, readEvent,
    });
    const reader = response.body!.getReader();
    mux(socket, {
      type: 'snapshot', header: { id: 'work' }, cursor: 8, hasMore: true,
      records: [{ type: 'event', event: { seq: 8, time: 109, type: 'tool/result' } }],
      projections: { asOfSeq: 8, values: { turnBoundary: { openTurnStartSeq: 1 } } },
    });
    const snapshot = await nextFrame(reader);
    expect(snapshot).toMatchObject({ revision: 1, activeTurn: { sequence: 1, startedAt: 101 } });
    expect(JSON.stringify(snapshot)).not.toContain('not public');
    expect(readEvent).toHaveBeenCalledExactlyOnceWith(1);

    mux(socket, { type: 'event', event: { seq: 9, type: 'turn/end', time: 110 } });
    expect(await nextFrame(reader)).toMatchObject({
      type: 'durable', revision: 2, cursor: 9, operation: 'append', items: [], activeTurn: null,
    });
    mux(socket, { type: 'event', event: { seq: 10, type: 'turn/start', time: 111 } });
    expect(await nextFrame(reader)).toMatchObject({
      type: 'durable', revision: 3, cursor: 10, operation: 'append', items: [],
      activeTurn: { sequence: 10, startedAt: 111 },
    });
    await reader.cancel();
  });

  it('preserves existing follower frames for clients without controls', async () => {
    const socket = new FakeWebSocket();
    const response = nativeConversationSse(socket as unknown as WebSocket, {
      conversationId: 'work', authorised: async () => true, resultReferences: () => [],
      accessExpiresAt: Math.floor(Date.now() / 1_000) + 60,
    });
    const reader = response.body!.getReader();
    mux(socket, { type: 'snapshot', header: { id: 'work' }, cursor: -1, records: [], hasMore: false });
    expect(await nextFrame(reader)).not.toHaveProperty('activeTurn');
    mux(socket, { type: 'event', event: { seq: 0, type: 'turn/start', time: 111 } });
    mux(socket, {
      type: 'event', event: { seq: 1, type: 'assistant/message', time: 112, surfaceOp: 'append',
        data: { message: { content: [{ type: 'text', text: 'Hello' }] } } },
    });
    const message = await nextFrame(reader);
    expect(message).toMatchObject({ type: 'durable', revision: 2, cursor: 1 });
    expect(message).not.toHaveProperty('activeTurn');
    await reader.cancel();
  });

  it('projects the subscribed opening snapshot and only safe live assistant and durable frames', async () => {
    const socket = new FakeWebSocket();
    const authorised = vi.fn(async () => true);
    const response = nativeConversationSse(socket as unknown as WebSocket, {
      conversationId: 'root-chat', authorised, resultReferences: () => [],
      accessExpiresAt: Math.floor(Date.now() / 1_000) + 60,
      reauthoriseEveryMs: 60_000,
    });
    const reader = response.body!.getReader();
    const opening = JSON.parse(socket.sent[0]!) as any;
    expect(opening).toEqual({
      type: 'open', streamId: expect.any(String), endpoint: 'session/follow',
      payload: { args: { request: {
        address: { kind: 'session', sessionId: 'root-chat' }, activate: false,
        assistantStream: true, maxMessages: 50,
        turnWindow: { minMessages: 20, minTurns: 3 },
      } } },
    });

    mux(socket, {
      type: 'snapshot', header: { id: 'root-chat', version: 4, createdAt: 1 }, cursor: 1,
      records: [
        { type: 'event', event: {
          seq: 0, time: 100, type: 'user/message', surfaceOp: 'append',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello' }] },
        } },
        { type: 'event', event: {
          seq: 1, time: 101, type: 'assistant/message', surfaceOp: 'append',
          data: { model: 'private-model', message: { content: [
            { type: 'reasoning', text: 'private reasoning' },
            { type: 'text', text: 'Hi there' },
          ] } },
        } },
      ],
      hasMore: false,
      projections: { asOfSeq: 1, values: { privateProjection: 'must not leak' } },
      assistantStream: { revision: 4, activeAttempt: {
        attemptId: 'attempt-1', startedAfterSeq: 1, turn: 2, step: 1, nextIndex: 3,
        stream: [
          { type: 'reasoning-chunks', time0: 1, index: 0, dt: [], texts: ['hidden thought'] },
          { type: 'text-chunks', time0: 2, index: 1, dt: [], texts: ['Draft ', 'answer'] },
        ],
      } },
    });
    const snapshot = await nextFrame(reader);
    expect(snapshot).toMatchObject({
      type: 'snapshot', revision: 1, conversationId: 'root-chat', cursor: 1, hasMore: false, nextBefore: null,
      items: [
        { kind: 'message', sequence: 0, role: 'user', text: 'Hello' },
        { kind: 'message', sequence: 1, role: 'assistant', text: 'Hi there' },
      ],
      assistant: { attemptId: 'attempt-1', startedAfterSequence: 1, text: 'Draft answer', textTruncated: false },
    });
    const serialisedSnapshot = JSON.stringify(snapshot);
    for (const secret of ['private-model', 'private reasoning', 'hidden thought', 'privateProjection']) {
      expect(serialisedSnapshot).not.toContain(secret);
    }

    mux(socket, { type: 'assistant-stream', frame: {
      type: 'chunk', attemptId: 'attempt-1', revision: 5, index: 3, time: 102,
      chunk: { type: 'reasoning-delta', index: 0, text: 'new hidden reasoning' },
    } });
    mux(socket, { type: 'assistant-stream', frame: {
      type: 'chunk', attemptId: 'attempt-1', revision: 6, index: 4, time: 103,
      chunk: { type: 'text-delta', index: 1, text: ' now' },
    } });
    const delta = await nextFrame(reader);
    expect(delta).toMatchObject({
      type: 'assistant', revision: 2, phase: 'delta', attemptId: 'attempt-1', text: ' now', truncated: false,
    });
    expect(delta.epoch).toBe(snapshot.epoch);

    mux(socket, { type: 'event', event: {
      seq: 2, time: 104, type: 'assistant/message',
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
      data: { diagnostic: 'hidden diagnostic', message: { content: [{ type: 'text', text: 'Updated answer' }] } },
    } });
    const durable = await nextFrame(reader);
    expect(durable).toMatchObject({
      type: 'durable', revision: 3, cursor: 2, operation: 'replace',
      replace: { startSequence: 1, endSequence: 1 },
      items: [{ kind: 'message', sequence: 2, role: 'assistant', text: 'Updated answer', captureUnavailable: true }],
    });
    expect(JSON.stringify(durable)).not.toContain('hidden diagnostic');
    mux(socket, { type: 'assistant-stream', frame: {
      type: 'end', attemptId: 'attempt-1', revision: 7, index: 5,
      outcome: { kind: 'committed', eventType: 'assistant/message', seq: 2 },
    } });
    expect(await nextFrame(reader)).toMatchObject({
      type: 'assistant', revision: 4, phase: 'end', attemptId: 'attempt-1',
      outcome: 'committed', sequence: 2,
    });

    mux(socket, { type: 'event', event: {
      seq: 3, time: 105, type: 'system/message',
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
      data: { content: [{ type: 'text', text: 'Hidden replacement' }] },
    } });
    expect(await nextFrame(reader)).toMatchObject({
      type: 'durable', revision: 5, cursor: 3, operation: 'replace',
      replace: { startSequence: 2, endSequence: 2 },
      items: [{ kind: 'unsupported', sequence: 3, reason: 'rich-content' }],
    });
    expect(authorised).toHaveBeenCalledOnce();
    await reader.cancel();
    expect(socket.sent.map(value => JSON.parse(value)).at(-1)).toMatchObject({ type: 'cancel', streamId: opening.streamId });
  });

  it.each([
    { defect: 'repeated revision', revision: 1, index: 0 },
    { defect: 'skipped revision', revision: 3, index: 0 },
    { defect: 'skipped chunk index', revision: 2, index: 1 },
  ])('closes on a $defect instead of reordering the assistant stream', async ({ revision, index }) => {
    const socket = new FakeWebSocket();
    const response = nativeConversationSse(socket as unknown as WebSocket, {
      conversationId: 'work', authorised: async () => true, resultReferences: () => [],
      accessExpiresAt: Math.floor(Date.now() / 1_000) + 60,
    });
    const reader = response.body!.getReader();
    mux(socket, { type: 'snapshot', header: { id: 'work' }, cursor: -1, records: [], hasMore: false });
    expect(await nextFrame(reader)).toMatchObject({ type: 'snapshot' });
    mux(socket, { type: 'assistant-stream', frame: {
      type: 'start', attemptId: 'attempt-1', revision: 1, startedAfterSeq: -1,
    } });
    expect(await nextFrame(reader)).toMatchObject({ phase: 'start' });
    mux(socket, { type: 'assistant-stream', frame: {
      type: 'chunk', attemptId: 'attempt-1', revision, index, time: 1_000,
      chunk: { type: 'text-delta', index: 0, text: 'Unexpected chunk' },
    } });
    expect(await reader.read()).toEqual({ done: true, value: undefined });
  });

  it.each(['device', 'workspace', 'membership'] as const)('uses one D1 read and closes after %s revocation', async (revoked) => {
    const { fixture, principal, socket, prepare, reader } = await openOwnedStreamFixture();
    mux(socket, ownedStreamSnapshot);
    expect(await nextFrame(reader)).toMatchObject({ type: 'snapshot', cursor: -1 });
    expect(prepare).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('JOIN workspaces'));

    if (revoked === 'device') fixture.db.raw.prepare('DELETE FROM sessions WHERE token_hash=?').run(principal.sessionHash);
    if (revoked === 'workspace') fixture.db.raw.prepare('UPDATE workspaces SET deleted_at=1 WHERE id=?').run(fixture.row.id);
    if (revoked === 'membership') {
      fixture.db.raw.prepare("UPDATE memberships SET status='revoked' WHERE organisation_id='org-a' AND user_id='alice'").run();
    }
    await vi.waitFor(() => expect(socket.closeCode).toBe(1000), { timeout: 3_000 });
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    expect(socket.sent.map(value => JSON.parse(value))).toContainEqual(expect.objectContaining({ type: 'cancel' }));
  });

  it('does not publish a snapshot if local workspace deletion starts during the joined D1 read', async () => {
    const { fixture, socket, prepare, read, reader } = await openOwnedStreamFixture();
    prepare.mockImplementationOnce((query, bindings) => {
      fixture.values.set('deletionPending', { workspaceId: fixture.row.id });
      return read(query, bindings);
    });
    mux(socket, ownedStreamSnapshot);
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(socket.closeCode).toBe(1000);
  });

  it('pages before the oldest raw snapshot event even when projection hides it', async () => {
    const socket = new FakeWebSocket();
    const response = nativeConversationSse(socket as unknown as WebSocket, {
      conversationId: 'work', authorised: async () => true, resultReferences: () => [],
      accessExpiresAt: Math.floor(Date.now() / 1_000) + 60,
    });
    const reader = response.body!.getReader();
    mux(socket, {
      type: 'snapshot', header: { id: 'work' }, cursor: 9, hasMore: true,
      records: [
        { type: 'event', event: { seq: 8, type: 'runtime/internal' } },
        { type: 'event', event: {
          seq: 9, type: 'user/message', surfaceOp: 'append',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Visible' }] },
        } },
      ],
    });
    try {
      expect(await nextFrame(reader)).toMatchObject({
        type: 'snapshot', nextBefore: 8, items: [{ sequence: 9, text: 'Visible' }],
      });
    } finally {
      await reader.cancel();
    }
  });

  it('sends SSE keepalive comments after the authoritative snapshot', async () => {
    const socket = new FakeWebSocket();
    const response = nativeConversationSse(socket as unknown as WebSocket, {
      conversationId: 'root-chat', authorised: async () => true, resultReferences: () => [],
      accessExpiresAt: Math.floor(Date.now() / 1_000) + 60,
      reauthoriseEveryMs: 60_000, heartbeatEveryMs: 250,
    });
    const reader = response.body!.getReader();
    mux(socket, {
      type: 'snapshot', header: { id: 'root-chat', version: 4, createdAt: 1 },
      cursor: -1, records: [], hasMore: false,
    });
    expect(await nextFrame(reader)).toMatchObject({ type: 'snapshot', cursor: -1 });
    const keepalive = await reader.read();
    expect(keepalive.done).toBe(false);
    expect(new TextDecoder().decode(keepalive.value)).toBe(': keepalive\n\n');
    await reader.cancel();
  });

  it('hard-closes the upstream at the signed native access expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const socket = new FakeWebSocket();
    try {
      const response = nativeConversationSse(socket as unknown as WebSocket, {
        conversationId: 'root-chat', authorised: async () => true, resultReferences: () => [],
        accessExpiresAt: 1_001,
      });
      const reader = response.body!.getReader();
      mux(socket, {
        type: 'snapshot', header: { id: 'root-chat', version: 4, createdAt: 1 },
        cursor: -1, records: [], hasMore: false,
      });
      vi.runAllTicks();
      expect(await nextFrame(reader)).toMatchObject({ type: 'snapshot' });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(socket.closeCode).toBe(1000);
      await reader.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rewrites only the fixed trusted bridge upgrade to the Harness mux', () => {
    const prepare = vi.fn((request: any) => { delete request.headers.authorization; request.headers.cookie = 'host-cookie'; });
    const ws = vi.fn();
    const socket = { destroy: vi.fn() } as any;
    const request = { method: 'GET', url: '/__office/native-session-follow', headers: { authorization: 'caller-secret' } } as any;
    expect(handleNativeSessionFollowUpgrade(request, socket, Buffer.alloc(0), {
      cookie: 'host-cookie', quiescing: false, prepare, proxy: { ws },
    })).toBe(true);
    expect(request.url).toBe('/api/remote.mux');
    expect(request.headers.authorization).toBeUndefined();
    expect(prepare).toHaveBeenCalledOnce();
    expect(ws).toHaveBeenCalledOnce();
    expect(socket.destroy).not.toHaveBeenCalled();

    const forbidden = { method: 'GET', url: '/__office/native-session-follow?endpoint=other', headers: {} } as any;
    expect(handleNativeSessionFollowUpgrade(forbidden, socket, Buffer.alloc(0), {
      cookie: 'host-cookie', quiescing: false, prepare, proxy: { ws },
    })).toBe(true);
    expect(socket.destroy).toHaveBeenCalledOnce();
    expect(handleNativeSessionFollowUpgrade(
      { method: 'GET', url: '/api/remote.mux', headers: {} } as any,
      socket, Buffer.alloc(0), { cookie: 'host-cookie', quiescing: false, prepare, proxy: { ws } },
    )).toBe(false);
  });
});
