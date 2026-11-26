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

it('recovers an abandoned bounded capture when the next opted-in call starts', async () => {
  const { workspace } = await createWorkspaceFixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
  const owner = workspace as unknown as {
    createLiveVoiceTranscript(voiceId: string): LiveVoiceTranscriptSink;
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

  now.mockReturnValue(1_000_000 + 12 * 60 * 1_000);
  await owner.createLiveVoiceTranscript('voice-too-soon').finish({ status: 'complete', reason: 'client_end' });
  expect(owner.store.readEvents(abandonedId).at(-1)).toMatchObject({
    type: 'plugin:reagent.voice/transcript-segment', data: { itemId: 'input-abandoned' },
  });

  now.mockReturnValue(1_000_000 + 13 * 60 * 1_000);
  await owner.createLiveVoiceTranscript('voice-next').finish({ status: 'complete', reason: 'client_end' });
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
});

it('allows a failed terminal append to be retried idempotently', async () => {
  const append = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('temporary')).mockResolvedValue(undefined);
  const owner = {
    start: async () => undefined,
    append,
  };
  const transcript = new DurableLiveVoiceTranscript(owner);
  await expect(transcript.finish({ status: 'complete', reason: 'client_end' })).rejects.toThrow('temporary');
  await expect(transcript.finish({ status: 'complete', reason: 'client_end' })).resolves.toBeUndefined();
  expect(append).toHaveBeenCalledTimes(2);
});
