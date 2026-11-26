import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveVoiceWorkspaceUpdates, normaliseLiveVoiceRuntimeReply } from '../apps/gateway/src/live-voice-workspace-updates.js';

function updatesFixture() {
  const io = {
    progress: vi.fn(async () => ({ stage: 'checking_property' as const, done: false })),
    pending: vi.fn(), canSpeak: vi.fn(() => true), send: vi.fn(),
    cancel: vi.fn(), pcm: vi.fn(), traceStart: vi.fn(), traceEnd: vi.fn(),
  };
  return { io, updates: new LiveVoiceWorkspaceUpdates(io) };
}

afterEach(() => vi.useRealTimers());

describe('live workspace skill updates', () => {
  it('plays each verified stage once and cancels outstanding audio before delivering intake', async () => {
    vi.useFakeTimers();
    const { io, updates } = updatesFixture();
    const questions = [{ id: 'purpose', question: 'What is the valuation for?' }];
    expect(updates.status()).toEqual({ status: 'none' });
    updates.begin('valuation', 2);
    expect(io.pending.mock.calls).toEqual([[true]]);
    expect(updates.status()).toEqual({ status: 'working' });
    io.canSpeak.mockReturnValueOnce(false);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(io.send).not.toHaveBeenCalled();
    expect(updates.status()).toEqual({ status: 'working', stage: 'I’m checking the property records.' });
    await vi.advanceTimersByTimeAsync(3_000);
    const command = io.send.mock.calls[0]![0];
    expect(command.response).toMatchObject({
      conversation: 'none', tool_choice: 'none', instructions: 'Say exactly: “I’m checking the property records.”',
    });
    expect(updates.receive({ type: 'responseCreated', turnKey: command.event_id, responseId: 'stage-response' })).toBe(true);
    expect(io.traceStart).toHaveBeenCalledExactlyOnceWith('stage-response', 2);
    updates.finish('valuation', { questions });
    expect(io.cancel).toHaveBeenCalledExactlyOnceWith('stage-response');
    expect(io.traceEnd).toHaveBeenCalledExactlyOnceWith('stage-response', false);
    expect(updates.status()).toEqual({ status: 'needs_answers', questions });
    expect(io.pending.mock.calls).toEqual([[true], [false]]);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(io.send).toHaveBeenCalledOnce();
  });

  it('keeps wait audio enabled until the last admitted job settles', () => {
    const { io, updates } = updatesFixture();
    try {
      updates.begin('first', 1);
      updates.begin('second', 2);
      updates.finish('second', { answer: 'The result is ready.' });
      expect(updates.status()).toEqual({ status: 'completed', answer: 'The result is ready.' });
      expect(io.pending.mock.calls).toEqual([[true]]);
      updates.finish('first', { error: 'Lookup failed.' });
      expect(io.pending.mock.calls).toEqual([[true], [false]]);
    } finally { updates.end(); }
  });

  it('delivers a detached result after the current conversation becomes quiet', async () => {
    vi.useFakeTimers();
    const { io, updates } = updatesFixture();
    updates.begin('valuation', 2);
    updates.finish('valuation', { answer: 'A review draft is ready.', reviewOnScreen: true }, true);
    io.canSpeak.mockReturnValueOnce(false);
    await vi.advanceTimersByTimeAsync(900);
    expect(io.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_000);
    const command = io.send.mock.calls[0]![0];
    expect(command.response.input[0].content[0].text).toContain('A review draft is ready.');
    expect(io.canSpeak).toHaveBeenCalledWith('valuation');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(io.send).toHaveBeenCalledOnce();
    updates.end();
  });

  it('validates spoken questions without sending workspace tool internals to the caller', () => {
    const question = { id: 'purpose', question: 'What is the valuation for?', options: [{ label: 'Probate' }] };
    expect(normaliseLiveVoiceRuntimeReply({ text: '', questions: [question] })).toEqual({ text: '', questions: [question] });
    expect(() => normaliseLiveVoiceRuntimeReply({ text: '', questions: [{ ...question, private: 'notes' }] })).toThrow();
  });
});
