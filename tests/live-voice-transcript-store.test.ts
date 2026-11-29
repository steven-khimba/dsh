import { expect, it, vi } from 'vitest';
import { assertVersion, validateStoredEvents } from '@deepseek-ai/dsh-session-persistence';
import type { LiveVoiceTranscriptSink } from '../apps/gateway/src/live-voice-transcript-capture.js';
import { DurableLiveVoiceTranscript } from '../apps/gateway/src/live-voice-transcript-store.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

it('stores an opted-in call as one readable and deletable private conversation', async () => {
  const { workspace } = await createWorkspaceFixture();
  const owner = workspace as unknown as {
    createLiveVoiceTranscript(voiceId: string): LiveVoiceTranscriptSink;
    store: {
      listSessions(): Array<{ header: { id: string; voiceTranscript?: boolean }; eventCount: number }>;
      readEvents(id: string, offset?: number, limit?: number): unknown[];
      session(id: string): unknown;
    };
  };
  const transcript = owner.createLiveVoiceTranscript('voice-test');
  const user = { speaker: 'user' as const, itemId: 'input-1', part: 0, turn: 0, order: 0, text: 'What is this property worth?' };

  await transcript.write({
    speaker: 'assistant', itemId: 'output-1', part: 0, turn: 0, order: 1,
    text: 'I will check the valuation.', incomplete: true,
  });
  await transcript.write(user);
  await transcript.write(user);
  await transcript.finish({ status: 'incomplete', reason: 'connection_closed' });

  const session = owner.store.listSessions().find(candidate => candidate.header.voiceTranscript === true);
  expect(session).toBeDefined();
  expect(session?.header.id).toMatch(/^voice-transcript-/u);
  const storedEvents = owner.store.readEvents(session!.header.id);
  expect(storedEvents).toMatchObject([
    { seq: 0, type: 'session/title', data: { title: 'Live voice call (transcription in progress)' } },
    { seq: 1, type: 'plugin:reagent.voice/transcript-status', data: { status: 'capturing' } },
    { seq: 2, type: 'plugin:reagent.voice/transcript-segment', data: { speaker: 'assistant', order: 1 } },
    { seq: 3, type: 'plugin:reagent.voice/transcript-segment', data: { speaker: 'user', order: 0 } },
    { seq: 4, type: 'user/message', data: { voiceTranscript: { itemId: 'input-1' } } },
    { seq: 5, type: 'assistant/message', data: { interrupted: true, voiceTranscript: { incomplete: true } } },
    { seq: 6, type: 'session/title', data: { title: 'Live voice call (incomplete transcript)' } },
    { seq: 7, type: 'plugin:reagent.voice/transcript-status', data: { status: 'incomplete', reason: 'connection_closed' } },
  ]);
  expect(() => assertVersion(session!.header as Parameters<typeof assertVersion>[0])).not.toThrow();
  expect(() => validateStoredEvents(
    session!.header as Parameters<typeof validateStoredEvents>[0],
    structuredClone(storedEvents) as Parameters<typeof validateStoredEvents>[1],
  )).not.toThrow();

  const history = await workspace.nativeConversationHistory(session!.header.id);
  expect(history?.items).toMatchObject([
    { kind: 'message', role: 'user', text: 'What is this property worth?' },
    { kind: 'message', role: 'assistant', text: 'I will check the valuation.' },
  ]);

  expect(await workspace.deleteHistory(session!.header.id)).toBe('deleted');
  expect(owner.store.session(session!.header.id)).toBeNull();
});

it('retains an explicitly completed empty call with an unambiguous status', async () => {
  const { workspace } = await createWorkspaceFixture();
  const owner = workspace as unknown as {
    createLiveVoiceTranscript(voiceId: string): LiveVoiceTranscriptSink;
    store: { listSessions(): Array<{ header: { id: string; voiceTranscript?: boolean } }>; readEvents(id: string): unknown[] };
  };
  await owner.createLiveVoiceTranscript('voice-empty').finish({ status: 'complete' });
  const session = owner.store.listSessions().find(candidate => candidate.header.voiceTranscript === true)!;
  expect(owner.store.readEvents(session.header.id)).toMatchObject([
    { type: 'session/title', data: { title: 'Live voice call (transcription in progress)' } },
    { type: 'plugin:reagent.voice/transcript-status', data: { status: 'capturing' } },
    { type: 'session/title', data: { title: 'Live voice call' } },
    { type: 'plugin:reagent.voice/transcript-status', data: { status: 'complete' } },
  ]);
});

it('durably arms recovery before exposing the transcript session', async () => {
  let armed = false;
  const start = vi.fn(async () => { expect(armed).toBe(true); });
  const transcript = new DurableLiveVoiceTranscript({
    start,
    append: async () => undefined,
    armRecovery: async (_sessionId, urgency) => { if (urgency === 'abandoned') armed = true; },
  });

  await transcript.write({ speaker: 'user', itemId: 'prearmed', part: 0, turn: 0, order: 0, text: 'Keep this call.' });

  expect(start).toHaveBeenCalledOnce();
  expect(armed).toBe(true);
});

it('recovers a partial session whose trace preparation failed after creation', async () => {
  const { workspace, values } = await createWorkspaceFixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(500_000);
  const prepare = vi.spyOn(workspace as any, 'prepareTrace').mockRejectedValueOnce(new Error('archive unavailable'));
  const owner = workspace as unknown as {
    createLiveVoiceTranscript(voiceId: string): LiveVoiceTranscriptSink;
    recoverLiveVoiceTranscripts(): Promise<void>;
    store: {
      session(id: string): { eventCount: number } | null;
      readEvents(id: string): unknown[];
    };
  };
  const transcript = owner.createLiveVoiceTranscript('voice-partial');

  await expect(transcript.write({
    speaker: 'user', itemId: 'partial', part: 0, turn: 0, order: 0, text: 'Please retain this attempt.',
  })).rejects.toThrow('archive unavailable');
  expect(owner.store.session(transcript.sessionId!)?.eventCount).toBe(0);
  expect(values.get('liveVoiceTranscriptRecovery')).toMatchObject([{
    sessionId: transcript.sessionId, urgency: 'failed', notBefore: 560_000,
  }]);

  prepare.mockRestore();
  now.mockReturnValue(560_000);
  await owner.recoverLiveVoiceTranscripts();
  now.mockRestore();

  expect(owner.store.readEvents(transcript.sessionId!)).toMatchObject([
    { seq: 0, type: 'session/title', data: { title: 'Live voice call (transcription in progress)' } },
    { seq: 1, type: 'plugin:reagent.voice/transcript-status', data: { status: 'capturing' } },
    { seq: 2, type: 'session/title', data: { title: 'Live voice call (incomplete transcript)' } },
    { seq: 3, type: 'plugin:reagent.voice/transcript-status', data: {
      status: 'incomplete', reason: 'recovered_after_interruption',
    } },
  ]);
  expect(values.has('liveVoiceTranscriptRecovery')).toBe(false);
});

it('re-arms trace export after an earlier mid-call drain consumed its schedule', async () => {
  const { workspace, env } = await createWorkspaceFixture();
  env.TRACE_ARCHIVE = {} as R2Bucket;
  vi.spyOn(workspace as any, 'prepareTrace').mockResolvedValue(undefined);
  const owner = workspace as unknown as { createLiveVoiceTranscript(voiceId: string): LiveVoiceTranscriptSink };
  const transcript = owner.createLiveVoiceTranscript('voice-archive-rearm');

  await transcript.write({ speaker: 'assistant', itemId: 'greeting', part: 0, turn: 0, order: 0, text: 'Hello.' });
  expect(await workspace.listSchedules('drainTraceArchive')).toHaveLength(1);

  // The first callback drained the greeting while the call remained active.
  workspace.deleteSchedules('drainTraceArchive');
  await transcript.write({ speaker: 'user', itemId: 'later', part: 0, turn: 1, order: 1, text: 'The later detail.' });
  expect(await workspace.listSchedules('drainTraceArchive')).toHaveLength(1);

  // A terminal append must independently re-arm even if the later segment's
  // callback also completed before the call ended.
  workspace.deleteSchedules('drainTraceArchive');
  await transcript.finish({ status: 'complete', reason: 'client_end' });
  expect(await workspace.listSchedules('drainTraceArchive')).toHaveLength(1);
});

it('queues a successor when transcript events arrive while the scheduled drain is in progress', async () => {
  const { workspace, env } = await createWorkspaceFixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(10_000_000);
  env.TRACE_ARCHIVE = {} as R2Bucket;
  let enterDrain!: () => void;
  let releaseDrain!: () => void;
  const entered = new Promise<void>(resolve => { enterDrain = resolve; });
  const blocked = new Promise<void>(resolve => { releaseDrain = resolve; });
  let drainedThrough = 0;
  const archive = {
    prepare: vi.fn(async () => undefined),
    retryDeletions: vi.fn(async () => undefined),
    status: vi.fn(async () => ({ captureStart: 0, deleted: false })),
    drain: vi.fn(async (_id: string, eventCount: number) => {
      drainedThrough = eventCount;
      enterDrain();
      await blocked;
    }),
    attachmentScanStart: vi.fn(async () => drainedThrough),
  };
  vi.spyOn(workspace as any, 'traces').mockResolvedValue(archive);
  const owner = workspace as unknown as { createLiveVoiceTranscript(voiceId: string): LiveVoiceTranscriptSink };
  const transcript = owner.createLiveVoiceTranscript('voice-concurrent-archive');
  await transcript.write({ speaker: 'assistant', itemId: 'first', part: 0, turn: 0, order: 0, text: 'First.' });
  const [initial] = await workspace.listSchedules('drainTraceArchive');
  const rawList = workspace.listSchedules.bind(workspace);
  vi.spyOn(workspace, 'listSchedules').mockImplementation(async callback => (await rawList(callback)).slice(0, 1));
  const rawSchedule = workspace.schedule.bind(workspace);
  let durableSuccessor: Awaited<ReturnType<typeof workspace.schedule>> | undefined;
  vi.spyOn(workspace, 'schedule').mockImplementation(async (delay, callback, payload) => {
    const row = await rawSchedule(delay, callback, payload);
    if (callback === 'drainTraceArchive' && delay === 1) durableSuccessor = row;
    return row;
  });

  now.mockReturnValue(10_030_000);
  const draining = workspace.drainTraceArchive();
  await entered;
  await transcript.write({ speaker: 'user', itemId: 'during-drain', part: 0, turn: 1, order: 1, text: 'Arrived later.' });
  expect(durableSuccessor).toBeDefined();
  expect(await workspace.listSchedules('drainTraceArchive')).toEqual([initial]);
  releaseDrain();
  await draining;
  now.mockRestore();

  expect(await workspace.getSchedule(durableSuccessor!.taskId)).toEqual(durableSuccessor);
  expect(archive.drain).toHaveBeenCalledOnce();
});

it('retains terminal recovery when a mid-drain successor cannot be persisted', async () => {
  const { workspace, env, values } = await createWorkspaceFixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(10_500_000);
  env.TRACE_ARCHIVE = {} as R2Bucket;
  let enterDrain!: () => void;
  let releaseDrain!: () => void;
  const entered = new Promise<void>(resolve => { enterDrain = resolve; });
  const blocked = new Promise<void>(resolve => { releaseDrain = resolve; });
  let drainedThrough = 0;
  vi.spyOn(workspace as any, 'traces').mockResolvedValue({
    prepare: vi.fn(async () => undefined), retryDeletions: vi.fn(async () => undefined),
    status: vi.fn(async () => ({ captureStart: 0, deleted: false })),
    drain: vi.fn(async (_id: string, eventCount: number) => {
      drainedThrough = eventCount; enterDrain(); await blocked;
    }),
    attachmentScanStart: vi.fn(async () => drainedThrough),
  });
  const schedule = workspace.schedule.bind(workspace);
  let failSuccessor = true;
  vi.spyOn(workspace, 'schedule').mockImplementation(async (delay, callback, payload) => {
    if (callback === 'drainTraceArchive' && delay === 1 && failSuccessor) {
      failSuccessor = false;
      throw new Error('successor unavailable');
    }
    return schedule(delay, callback, payload);
  });
  const owner = workspace as unknown as { createLiveVoiceTranscript(voiceId: string): LiveVoiceTranscriptSink };
  const transcript = owner.createLiveVoiceTranscript('voice-successor-failure');
  await transcript.write({ speaker: 'user', itemId: 'before-failure', part: 0, turn: 0, order: 0, text: 'Persist me.' });

  now.mockReturnValue(10_530_000);
  const draining = workspace.drainTraceArchive();
  await entered;
  await transcript.finish({ status: 'complete', reason: 'client_end' });
  expect(values.get('liveVoiceTranscriptRecovery')).toMatchObject([{
    sessionId: transcript.sessionId, urgency: 'failed', notBefore: 10_590_000,
  }]);
  expect(await workspace.listSchedules('drainTraceArchive')).toHaveLength(1);
  releaseDrain();
  await draining;
  now.mockRestore();
});

it('preserves the exact successor when R2 and backoff replacement both fail', async () => {
  const { workspace, env } = await createWorkspaceFixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(10_700_000);
  env.TRACE_ARCHIVE = {} as R2Bucket;
  let enterDrain!: () => void;
  let releaseDrain!: () => void;
  const entered = new Promise<void>(resolve => { enterDrain = resolve; });
  const blocked = new Promise<void>(resolve => { releaseDrain = resolve; });
  vi.spyOn(workspace as any, 'traces').mockResolvedValue({
    prepare: vi.fn(async () => undefined), retryDeletions: vi.fn(async () => undefined),
    status: vi.fn(async () => ({ captureStart: 0, deleted: false })),
    drain: vi.fn(async () => { enterDrain(); await blocked; throw new Error('R2 unavailable'); }),
  });
  const rawList = workspace.listSchedules.bind(workspace);
  vi.spyOn(workspace, 'listSchedules').mockImplementation(async callback => (await rawList(callback)).slice(0, 1));
  const rawSchedule = workspace.schedule.bind(workspace);
  let successor: Awaited<ReturnType<typeof workspace.schedule>> | undefined;
  vi.spyOn(workspace, 'schedule').mockImplementation(async (delay, callback, payload) => {
    if (callback === 'drainTraceArchive' && delay === 30 && successor) throw new Error('backoff unavailable');
    const row = await rawSchedule(delay, callback, payload);
    if (callback === 'drainTraceArchive' && delay === 1) successor = row;
    return row;
  });
  const owner = workspace as unknown as { createLiveVoiceTranscript(voiceId: string): LiveVoiceTranscriptSink };
  const transcript = owner.createLiveVoiceTranscript('voice-r2-retry-failure');
  await transcript.write({ speaker: 'assistant', itemId: 'r2-first', part: 0, turn: 0, order: 0, text: 'First.' });
  const [running] = await workspace.listSchedules('drainTraceArchive');

  now.mockReturnValue(10_730_000);
  const draining = workspace.drainTraceArchive();
  await entered;
  await transcript.write({ speaker: 'user', itemId: 'r2-later', part: 0, turn: 1, order: 1, text: 'Later.' });
  expect(successor).toBeDefined();
  expect(await workspace.listSchedules('drainTraceArchive')).toEqual([running]);
  now.mockReturnValue(10_732_000); // The successor is now due but remains durable until SDK consumption.
  releaseDrain();
  await expect(draining).rejects.toThrow('backoff unavailable');
  now.mockRestore();

  expect(await workspace.getSchedule(successor!.taskId)).toEqual(successor);
  expect(await workspace.listSchedules('drainTraceArchive')).toEqual([running]);
});

it('coalesces successive failed drains into one recurring backoff row', async () => {
  const { workspace, env, values } = await createWorkspaceFixture();
  env.TRACE_ARCHIVE = {} as R2Bucket;
  vi.spyOn(workspace as any, 'traces').mockResolvedValue({
    retryDeletions: vi.fn(async () => { throw new Error('R2 unavailable'); }),
  });

  await workspace.drainTraceArchive();
  const [first] = await workspace.listSchedules('drainTraceArchive');
  expect(first).toBeDefined();
  await workspace.drainTraceArchive();
  await workspace.drainTraceArchive();
  expect(await workspace.listSchedules('drainTraceArchive')).toEqual([first]);
  expect(values.get('trace:v1:retry-delay')).toBe(30);

  workspace.deleteSchedules('drainTraceArchive'); // Model SDK consumption before callback entry.
  await workspace.drainTraceArchive();
  const [replacement] = await workspace.listSchedules('drainTraceArchive');
  expect(replacement).toBeDefined();
  expect(replacement?.taskId).not.toBe(first?.taskId);
  expect(replacement).toMatchObject({ delayInSeconds: 60 });
  expect(values.get('trace:v1:retry-delay')).toBe(60);
  expect(await workspace.listSchedules('drainTraceArchive')).toHaveLength(1);
});

it('terminates a trace wake durably fenced by workspace deletion', async () => {
  const { workspace, env, values } = await createWorkspaceFixture();
  env.TRACE_ARCHIVE = {} as R2Bucket;
  await workspace.schedule(1, 'drainTraceArchive');
  values.set('trace:v1:retry-delay', 60);
  values.set('deletionPending', { workspaceId: 'fenced', requestedAt: Date.now() });
  const traces = vi.spyOn(workspace as any, 'traces');

  await expect(workspace.drainTraceArchive()).resolves.toEqual(new Set());
  await (workspace as any).scheduleTraceDrain();

  expect(traces).not.toHaveBeenCalled();
  expect(await workspace.listSchedules('drainTraceArchive')).toEqual([]);
  expect(values.has('trace:v1:retry-delay')).toBe(false);
});

it('repairs a pending trace callback whose Durable Object alarm was lost', async () => {
  const { workspace, env } = await createWorkspaceFixture();
  env.TRACE_ARCHIVE = {} as R2Bucket;
  await workspace.schedule(30, 'drainTraceArchive');
  const storage = (workspace as any).ctx.storage;
  await storage.deleteAlarm();
  expect(await storage.getAlarm()).toBeNull();

  await (workspace as any).scheduleTraceDrain();

  expect(await workspace.listSchedules('drainTraceArchive')).toHaveLength(1);
  expect(await storage.getAlarm()).not.toBeNull();
});

it('keeps terminal recovery armed when trace scheduling fails after the append commits', async () => {
  const { workspace, values } = await createWorkspaceFixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(700_000);
  const schedule = vi.spyOn(workspace as any, 'scheduleTraceDrain')
    .mockResolvedValueOnce(undefined) // initial trace preparation
    .mockResolvedValueOnce(undefined) // first segment
    .mockRejectedValueOnce(new Error('scheduler unavailable')); // terminal rows
  const owner = workspace as unknown as {
    createLiveVoiceTranscript(voiceId: string): LiveVoiceTranscriptSink;
    recoverLiveVoiceTranscripts(): Promise<void>;
  };
  const transcript = owner.createLiveVoiceTranscript('voice-archive-retry');
  await transcript.write({ speaker: 'user', itemId: 'archive-retry', part: 0, turn: 0, order: 0, text: 'Archive this.' });
  await transcript.finish({ status: 'complete', reason: 'client_end' });
  expect(values.get('liveVoiceTranscriptRecovery')).toMatchObject([{
    sessionId: transcript.sessionId, urgency: 'failed', notBefore: 760_000,
  }]);

  schedule.mockResolvedValue(undefined);
  now.mockReturnValue(760_000);
  await owner.recoverLiveVoiceTranscripts();
  now.mockRestore();
  expect(values.has('liveVoiceTranscriptRecovery')).toBe(false);
  expect(schedule).toHaveBeenCalledTimes(4);
});

it('recovers an abandoned bounded capture from its durable callback without another call', async () => {
  const { workspace, values } = await createWorkspaceFixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
  const owner = workspace as unknown as {
    createLiveVoiceTranscript(voiceId: string): LiveVoiceTranscriptSink;
    recoverLiveVoiceTranscripts(): Promise<void>;
    store: {
      listSessions(): Array<{ header: { id: string; voiceTranscript?: boolean } }>;
      readEvents(id: string): unknown[];
    };
  };
  const abandoned = owner.createLiveVoiceTranscript('voice-abandoned');
  await abandoned.write({
    speaker: 'user', itemId: 'input-abandoned', part: 0, turn: 0, order: 0, text: 'Value this property.',
  });
  const abandonedId = owner.store.listSessions().find(candidate => candidate.header.voiceTranscript === true)!.header.id;
  expect(await workspace.listSchedules('recoverLiveVoiceTranscripts')).toHaveLength(1);
  expect(values.get('liveVoiceTranscriptRecovery')).toMatchObject([{ sessionId: abandonedId, urgency: 'abandoned' }]);

  now.mockReturnValue(1_000_000 + 12 * 60 * 1_000);
  await owner.recoverLiveVoiceTranscripts();
  expect(owner.store.readEvents(abandonedId).at(-1)).toMatchObject({
    type: 'plugin:reagent.voice/transcript-segment', data: { itemId: 'input-abandoned' },
  });

  now.mockReturnValue(1_000_000 + 13 * 60 * 1_000);
  await owner.recoverLiveVoiceTranscripts();
  now.mockRestore();

  expect(owner.store.readEvents(abandonedId)).toMatchObject([
    { seq: 0, type: 'session/title', data: { title: 'Live voice call (transcription in progress)' } },
    { seq: 1, type: 'plugin:reagent.voice/transcript-status', data: { status: 'capturing' } },
    { seq: 2, type: 'plugin:reagent.voice/transcript-segment', data: { itemId: 'input-abandoned' } },
    { seq: 3, type: 'user/message', data: { voiceTranscript: { itemId: 'input-abandoned' } } },
    { seq: 4, type: 'session/title', data: { title: 'Live voice call (incomplete transcript)' } },
    { seq: 5, type: 'plugin:reagent.voice/transcript-status', data: {
      status: 'incomplete', reason: 'recovered_after_interruption',
    } },
  ]);
  expect(await workspace.listSchedules('recoverLiveVoiceTranscripts')).toEqual([]);
  expect(values.has('liveVoiceTranscriptRecovery')).toBe(false);
});

it('allows a failed terminal append to be retried idempotently', async () => {
  const append = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('temporary')).mockResolvedValue(undefined);
  const armRecovery = vi.fn(async () => undefined);
  const owner = {
    start: async () => undefined,
    append,
    armRecovery,
  };
  const transcript = new DurableLiveVoiceTranscript(owner);
  await expect(transcript.finish({ status: 'complete', reason: 'client_end' })).rejects.toThrow('temporary');
  await vi.waitFor(() => expect(armRecovery).toHaveBeenLastCalledWith(transcript.sessionId, 'failed'));
  await expect(transcript.finish({ status: 'complete', reason: 'client_end' })).resolves.toBeUndefined();
  expect(append).toHaveBeenCalledTimes(2);
});

it('does not recreate a deleted transcript when its durable recovery fires', async () => {
  const { workspace } = await createWorkspaceFixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(2_000_000);
  const owner = workspace as unknown as {
    createLiveVoiceTranscript(voiceId: string): LiveVoiceTranscriptSink;
    recoverLiveVoiceTranscripts(): Promise<void>;
    store: {
      listSessions(): Array<{ header: { id: string; voiceTranscript?: boolean } }>;
      session(id: string): unknown;
      sessionWasDeleted(id: string): boolean;
      deleteSession(id: string): void;
    };
  };
  const transcript = owner.createLiveVoiceTranscript('voice-deleted');
  await transcript.write({ speaker: 'user', itemId: 'deleted', part: 0, turn: 0, order: 0, text: 'Do not restore me.' });
  const sessionId = transcript.sessionId!;
  owner.store.deleteSession(sessionId);

  now.mockReturnValue(2_000_000 + 13 * 60 * 1_000);
  await owner.recoverLiveVoiceTranscripts();
  now.mockRestore();

  expect(owner.store.session(sessionId)).toBeNull();
  expect(owner.store.sessionWasDeleted(sessionId)).toBe(true);
  expect(await workspace.listSchedules('recoverLiveVoiceTranscripts')).toEqual([]);
});

it('re-arms a persisted transcript recovery intent when its callback row is lost', async () => {
  const { workspace, row } = await createWorkspaceFixture();
  const owner = workspace as unknown as { createLiveVoiceTranscript(voiceId: string): LiveVoiceTranscriptSink };
  const transcript = owner.createLiveVoiceTranscript('voice-rearm');
  await transcript.write({ speaker: 'user', itemId: 'rearm', part: 0, turn: 0, order: 0, text: 'Keep this safe.' });
  expect(await workspace.listSchedules('recoverLiveVoiceTranscripts')).toHaveLength(1);

  workspace.deleteSchedules('recoverLiveVoiceTranscripts');
  expect(await workspace.listSchedules('recoverLiveVoiceTranscripts')).toEqual([]);
  await workspace.initialise(row.id);

  expect(await workspace.listSchedules('recoverLiveVoiceTranscripts')).toHaveLength(1);
});

it('discovers legacy captures once and does not scan every workspace initialisation', async () => {
  const { workspace, row, values } = await createWorkspaceFixture({ initialise: false });
  const now = vi.spyOn(Date, 'now').mockReturnValue(3_000_000);
  const owner = workspace as unknown as {
    store: {
      createSession(input: unknown): unknown;
      append(id: string, events: unknown[]): unknown;
      listSessions(): unknown[];
    };
  };
  const sessionId = `voice-transcript-${crypto.randomUUID()}`;
  owner.store.createSession({
    header: { id: sessionId, version: 4, createdAt: 3_000_000, isSeeded: false, voiceTranscript: true },
    inheritedEventCount: 0,
  });
  owner.store.append(sessionId, [
    { seq: 0, time: 3_000_000, type: 'session/title', data: { title: 'Live voice call (transcription in progress)' } },
    { seq: 1, time: 3_000_000, type: 'plugin:reagent.voice/transcript-status', ignorable: true, data: { status: 'capturing' } },
  ]);
  const scan = vi.spyOn(owner.store, 'listSessions');

  await workspace.initialise(row.id);
  await workspace.initialise(row.id);
  now.mockRestore();

  expect(scan).toHaveBeenCalledOnce();
  expect(values.get('liveVoiceTranscriptRecovery')).toMatchObject([{
    sessionId, urgency: 'abandoned', notBefore: 3_000_000 + 13 * 60 * 1_000,
  }]);
});

it('preserves every recovery intent while processing due captures in bounded batches', async () => {
  const { workspace, values } = await createWorkspaceFixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(4_000_000);
  const owner = workspace as unknown as {
    createLiveVoiceTranscript(voiceId: string): LiveVoiceTranscriptSink;
    recoverLiveVoiceTranscripts(): Promise<void>;
    store: { readEvents(id: string): unknown[] };
  };
  const transcripts: LiveVoiceTranscriptSink[] = [];
  for (let index = 0; index < 9; index += 1) {
    const transcript = owner.createLiveVoiceTranscript(`voice-batch-${index}`);
    transcripts.push(transcript);
    await transcript.write({
      speaker: 'user', itemId: `batch-${index}`, part: 0, turn: index, order: 0, text: `Capture ${index}`,
    });
  }
  expect(values.get('liveVoiceTranscriptRecovery')).toHaveLength(8);
  expect(values.get('liveVoiceTranscriptRecoveryOverflowV1')).toHaveLength(9);

  now.mockReturnValue(4_000_000 + 13 * 60 * 1_000);
  await owner.recoverLiveVoiceTranscripts();
  expect(values.get('liveVoiceTranscriptRecovery')).toHaveLength(1);
  expect(values.get('liveVoiceTranscriptRecoveryOverflowV1')).toHaveLength(1);
  expect(transcripts.filter(transcript => (owner.store.readEvents(transcript.sessionId!).at(-1) as any)?.data?.status === 'incomplete'))
    .toHaveLength(8);

  await owner.recoverLiveVoiceTranscripts();
  now.mockRestore();
  expect(values.has('liveVoiceTranscriptRecovery')).toBe(false);
  expect(transcripts.filter(transcript => (owner.store.readEvents(transcript.sessionId!).at(-1) as any)?.data?.status === 'incomplete'))
    .toHaveLength(9);
});

it('keeps an old-readable primary journal and restores captures begun during rollback', async () => {
  const { workspace, row, values } = await createWorkspaceFixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(8_000_000);
  const owner = workspace as unknown as {
    createLiveVoiceTranscript(voiceId: string): LiveVoiceTranscriptSink;
    store: { createSession(input: unknown): unknown; append(id: string, events: unknown[]): unknown };
  };
  for (let index = 0; index < 9; index += 1) {
    await owner.createLiveVoiceTranscript(`voice-before-rollback-${index}`).write({
      speaker: 'user', itemId: `before-rollback-${index}`, part: 0, turn: index, order: 0, text: `Before ${index}`,
    });
  }
  const primary = values.get('liveVoiceTranscriptRecovery') as unknown[];
  expect(primary).toHaveLength(8); // accepted by the previous release's max-eight parser
  expect(values.get('liveVoiceTranscriptRecoveryOverflowV1')).toHaveLength(9);

  const rollbackId = `voice-transcript-${crypto.randomUUID()}`;
  owner.store.createSession({
    header: { id: rollbackId, version: 4, createdAt: 8_000_000, isSeeded: false, voiceTranscript: true },
    inheritedEventCount: 0,
  });
  owner.store.append(rollbackId, [
    { seq: 0, time: 8_000_000, type: 'session/title', data: { title: 'Live voice call (transcription in progress)' } },
    { seq: 1, time: 8_000_000, type: 'plugin:reagent.voice/transcript-status', ignorable: true, data: { status: 'capturing' } },
  ]);
  // Model an old owner overwriting the primary page after parsing it. The new
  // overflow page is unknown to that owner and therefore remains intact.
  values.set('liveVoiceTranscriptRecovery', [{ sessionId: rollbackId, urgency: 'abandoned', notBefore: 8_780_000 }]);

  // Code replacement constructs a fresh Durable Object instance; reset this
  // fixture's instance flag to exercise that roll-forward bootstrap.
  (workspace as any).liveVoiceTranscriptCompatibilityBootstrapped = false;
  await workspace.initialise(row.id);
  now.mockRestore();

  expect(values.get('liveVoiceTranscriptRecovery')).toHaveLength(8);
  expect(values.get('liveVoiceTranscriptRecoveryOverflowV1')).toHaveLength(10);
  const restored = [
    ...(values.get('liveVoiceTranscriptRecovery') as Array<{ sessionId: string }>),
    ...(values.get('liveVoiceTranscriptRecoveryOverflowV1') as Array<{ sessionId: string }>),
  ];
  expect(new Set(restored.map(intent => intent.sessionId))).toHaveLength(10);
  expect(restored).toContainEqual(expect.objectContaining({ sessionId: rollbackId }));
});

it('atomically preserves both journal views when an overflow promotion write fails', async () => {
  const { workspace, values } = await createWorkspaceFixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(9_000_000);
  const owner = workspace as unknown as {
    createLiveVoiceTranscript(voiceId: string): LiveVoiceTranscriptSink;
    disarmLiveVoiceTranscriptRecovery(sessionId: string): Promise<void>;
  };
  const transcripts: LiveVoiceTranscriptSink[] = [];
  for (let index = 0; index < 10; index += 1) {
    const transcript = owner.createLiveVoiceTranscript(`voice-atomic-${index}`);
    transcripts.push(transcript);
    await transcript.write({
      speaker: 'user', itemId: `atomic-${index}`, part: 0, turn: index, order: 0, text: `Atomic ${index}`,
    });
  }
  const primaryBefore = structuredClone(values.get('liveVoiceTranscriptRecovery')) as Array<{ sessionId: string }>;
  const journalBefore = structuredClone(values.get('liveVoiceTranscriptRecoveryOverflowV1')) as Array<{ sessionId: string }>;
  const promoted = journalBefore.find(intent => !primaryBefore.some(primary => primary.sessionId === intent.sessionId))!;
  const removed = primaryBefore[0]!;
  const transcript = transcripts.find(candidate => candidate.sessionId === removed.sessionId)!;
  const storage = (workspace as any).ctx.storage;
  const transaction = storage.transaction;
  storage.transaction = async (operation: (tx: any) => Promise<unknown>) => {
    const snapshot = new Map(values);
    const tx = Object.create(storage);
    tx.put = async (key: string, value: unknown) => {
      if (key === 'liveVoiceTranscriptRecovery') throw new Error('primary page unavailable');
      await storage.put(key, value);
    };
    try { return await operation(tx); }
    catch (error) {
      values.clear();
      for (const [key, value] of snapshot) values.set(key, value);
      throw error;
    }
  };

  await transcript.finish({ status: 'complete', reason: 'client_end' });
  expect(values.get('liveVoiceTranscriptRecovery')).toEqual(primaryBefore);
  expect(values.get('liveVoiceTranscriptRecoveryOverflowV1')).toEqual(journalBefore);

  storage.transaction = transaction;
  await owner.disarmLiveVoiceTranscriptRecovery(removed.sessionId);
  now.mockRestore();
  const primaryAfter = values.get('liveVoiceTranscriptRecovery') as Array<{ sessionId: string }>;
  expect(primaryAfter.some(intent => intent.sessionId === removed.sessionId)).toBe(false);
  expect(primaryAfter).toContainEqual(expect.objectContaining({ sessionId: promoted.sessionId }));
  expect(values.get('liveVoiceTranscriptRecoveryOverflowV1')).toHaveLength(9);
});
