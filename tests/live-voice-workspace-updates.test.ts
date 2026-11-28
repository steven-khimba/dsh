import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveVoiceWorkspaceUpdates, normaliseLiveVoiceRuntimeReply, normaliseVoiceWorkspaceRequest } from '../apps/gateway/src/live-voice-workspace-updates.js';
import type { VoiceValuationJob } from '../apps/gateway/src/live-voice-valuation-job.js';

function updatesFixture(valuationStatus = vi.fn<(conversationId: string) => Promise<VoiceValuationJob>>(),
  answerValuation = vi.fn(async (_input: { conversationId: string; batchId: string }) => true)) {
  const io = {
    progress: vi.fn(async () => ({ stage: 'checking_property' as const, done: false })),
    valuationStatus, answerValuation, publishValuation: vi.fn<(job: VoiceValuationJob) => void>(),
    pending: vi.fn(), canSpeak: vi.fn(() => true), send: vi.fn(),
    cancel: vi.fn(), pcm: vi.fn(), traceStart: vi.fn(), traceEnd: vi.fn(),
  };
  return { io, updates: new LiveVoiceWorkspaceUpdates(io) };
}

afterEach(() => vi.useRealTimers());

describe('live workspace skill updates', () => {
  it('normalises a complete labelled Eircode without changing malformed candidates or nearby prose', () => {
    expect(normaliseVoiceWorkspaceRequest('Use Eircode: d02 x7 1f for a desktop review.'))
      .toBe('Use Eircode: D02X71F for a desktop review.');
    expect(normaliseVoiceWorkspaceRequest('The postcode is d6w x9vx, with the supplied address.'))
      .toBe('The postcode is D6WX9VX, with the supplied address.');
    expect(normaliseVoiceWorkspaceRequest('The Eircode D02 XO1F is unclear. Desk number d02 x7 1f.'))
      .toBe('The Eircode D02X01F is unclear. Desk number d02 x7 1f.');
    expect(normaliseVoiceWorkspaceRequest('Use Eircode W910Y04D for the valuation.'))
      .toBe('Use Eircode W910Y04D for the valuation.');
  });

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

  it('distinguishes a reviewable chat draft from a completed valuation', () => {
    const { updates } = updatesFixture();
    try {
      updates.begin('valuation', 1);
      updates.finish('valuation', { answer: 'Review the draft in Chat.', reviewOnScreen: true, chatDraftReady: true });
      expect(updates.status()).toEqual({
        status: 'ready_for_review', answer: 'Review the draft in Chat.', reviewOnScreen: true, chatDraftReady: true,
      });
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

  it('announces a backgrounded lookup once and keeps later progress silent', async () => {
    vi.useFakeTimers();
    const { io, updates } = updatesFixture();
    updates.begin('lookup', 3);
    io.canSpeak.mockReturnValueOnce(false);
    updates.announceBackground('lookup');
    await vi.advanceTimersByTimeAsync(900);
    expect(io.send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(3_000);
    const command = io.send.mock.calls[0]![0];
    expect(command.response).toMatchObject({
      conversation: 'none', tool_choice: 'none',
      instructions: 'Say exactly: “I’m still checking. You can keep talking while I finish.”',
    });
    expect(updates.receive({ type: 'responseCreated', turnKey: command.event_id, responseId: 'background-response' })).toBe(true);
    expect(updates.receive({
      type: 'done', responseId: 'background-response', status: 'completed', items: [],
    })).toBe(true);

    await vi.advanceTimersByTimeAsync(9_000);
    expect(io.progress).toHaveBeenCalled();
    expect(updates.status()).toEqual({ status: 'working', stage: 'I’m checking the property records.' });
    expect(io.send).toHaveBeenCalledOnce();
    updates.end();
  });

  it('skips a queued background notice when the result becomes available first', async () => {
    vi.useFakeTimers();
    const { io, updates } = updatesFixture();
    updates.begin('lookup', 3);
    updates.announceBackground('lookup');
    updates.finish('lookup', { answer: 'The lookup is complete.' }, true);

    await vi.advanceTimersByTimeAsync(900);
    expect(io.send).toHaveBeenCalledOnce();
    const command = io.send.mock.calls[0]![0];
    expect(command.response.instructions).toContain('Give the caller the result of their background task now.');
    expect(command.response.instructions).not.toContain('I’m still checking.');
    updates.end();
  });

  it('replaces an in-flight background notice with the completed result', async () => {
    vi.useFakeTimers();
    const { io, updates } = updatesFixture();
    updates.begin('lookup', 3);
    updates.announceBackground('lookup');
    await vi.advanceTimersByTimeAsync(900);
    const background = io.send.mock.calls[0]![0];
    expect(updates.receive({
      type: 'responseCreated', turnKey: background.event_id, responseId: 'background-response',
    })).toBe(true);

    updates.finish('lookup', { answer: 'The lookup is complete.' }, true);
    expect(io.cancel).toHaveBeenCalledExactlyOnceWith('background-response');
    await vi.advanceTimersByTimeAsync(900);
    expect(io.send).toHaveBeenCalledTimes(2);
    expect(io.send.mock.calls[1]![0].response.instructions).toContain('Give the caller the result of their background task now.');
    updates.end();
  });

  it('retries a terminal result paused by caller speech after the call becomes quiet', async () => {
    vi.useFakeTimers();
    const { io, updates } = updatesFixture();
    updates.begin('lookup', 3);
    updates.finish('lookup', { answer: 'The lookup is complete.' }, true);
    await vi.advanceTimersByTimeAsync(900);
    const first = io.send.mock.calls[0]![0];
    expect(updates.receive({ type: 'responseCreated', turnKey: first.event_id, responseId: 'first-result' })).toBe(true);

    io.canSpeak.mockReturnValueOnce(false);
    updates.pauseAnnouncement();
    expect(io.cancel).toHaveBeenCalledExactlyOnceWith('first-result');
    await vi.advanceTimersByTimeAsync(900);
    expect(io.send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(io.send).toHaveBeenCalledTimes(2);
    expect(io.send.mock.calls[1]![0].response.instructions).toContain('Give the caller the result of their background task now.');
    updates.end();
  });

  it('delivers an auto-detached result after a newer workspace task starts', async () => {
    vi.useFakeTimers();
    const { io, updates } = updatesFixture();
    io.progress.mockResolvedValue({ stage: 'checking_property', done: true });
    updates.begin('older', 3);
    updates.announceBackground('older');
    updates.begin('newer', 4);
    updates.finish('older', { answer: 'The older lookup is complete.' }, true);

    expect(updates.status()).toEqual({ status: 'working' });
    await vi.advanceTimersByTimeAsync(900);
    expect(io.send).toHaveBeenCalledOnce();
    const command = io.send.mock.calls[0]![0];
    expect(command.response.input[0].content[0].text).toContain('The older lookup is complete.');
    expect(command.response.instructions).toContain('Give the caller the result of their background task now.');
    updates.end();
  });

  it('keeps latest-only delivery for a task detached by caller interruption', async () => {
    vi.useFakeTimers();
    const { io, updates } = updatesFixture();
    io.progress.mockResolvedValue({ stage: 'checking_property', done: true });
    updates.begin('older', 3);
    updates.begin('newer', 4);
    updates.finish('older', { answer: 'This superseded lookup is complete.' }, true);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(updates.status()).toEqual({ status: 'working' });
    expect(io.send).not.toHaveBeenCalled();
    updates.end();
  });

  it('drops a queued interruption result when a newer workspace task starts', async () => {
    vi.useFakeTimers();
    const { io, updates } = updatesFixture();
    io.progress.mockResolvedValue({ stage: 'checking_property', done: true });
    updates.begin('older', 3);
    updates.finish('older', { answer: 'This interrupted lookup is complete.' }, true);
    updates.begin('newer', 4);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(updates.status()).toEqual({ status: 'working' });
    expect(io.send).not.toHaveBeenCalled();
    updates.end();
  });

  it('requeues an older terminal result once when caller speech interrupts it', async () => {
    vi.useFakeTimers();
    const { io, updates } = updatesFixture();
    io.progress.mockResolvedValue({ stage: 'checking_property', done: true });
    updates.begin('older', 3);
    updates.announceBackground('older');
    updates.begin('newer', 4);
    updates.finish('older', { answer: 'The older lookup is complete.' }, true);
    await vi.advanceTimersByTimeAsync(900);
    const first = io.send.mock.calls[0]![0];
    expect(updates.receive({ type: 'responseCreated', turnKey: first.event_id, responseId: 'older-result' })).toBe(true);

    io.canSpeak.mockReturnValueOnce(false);
    updates.pauseAnnouncement();
    updates.pauseAnnouncement();
    await vi.advanceTimersByTimeAsync(900);
    expect(io.send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(io.send).toHaveBeenCalledTimes(2);
    const second = io.send.mock.calls[1]![0];
    expect(second.response.input[0].content[0].text).toContain('The older lookup is complete.');
    expect(updates.receive({ type: 'responseCreated', turnKey: second.event_id, responseId: 'older-result-retry' })).toBe(true);
    expect(updates.receive({ type: 'done', responseId: 'older-result-retry', status: 'completed', items: [] })).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(io.send).toHaveBeenCalledTimes(2);
    updates.end();
  });

  it('does not retry a terminal result rejected by the provider', async () => {
    vi.useFakeTimers();
    const { io, updates } = updatesFixture();
    updates.begin('lookup', 3);
    updates.finish('lookup', { answer: 'The lookup is complete.' }, true);
    await vi.advanceTimersByTimeAsync(900);
    const command = io.send.mock.calls[0]![0];
    expect(updates.receive({ type: 'error', requestEventId: command.event_id, code: 'server_error' })).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(io.send).toHaveBeenCalledOnce();
    updates.end();
  });

  it('asks the saved valuation question aloud without a status request or a trip to Chat', async () => {
    vi.useFakeTimers();
    const queued = { conversationId: 'chat-1', status: 'queued' } as const;
    const questions = { batchId: 'date-batch', items: [{ id: 'date', question: 'What effective valuation date should the probate report use?' }] };
    const waiting: VoiceValuationJob = { ...queued, status: 'needs_input', questions };
    const monitor = vi.fn<(conversationId: string) => Promise<VoiceValuationJob>>()
      .mockResolvedValueOnce({ ...queued, status: 'needs_input' }).mockResolvedValue(waiting);
    const { io, updates } = updatesFixture(monitor);
    try {
      updates.trackValuation(queued, 'valuation-turn', 4);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(io.send).not.toHaveBeenCalled();
      updates.valuationActivity('chat-1');
      await vi.advanceTimersByTimeAsync(1);
      expect(io.publishValuation).toHaveBeenCalledWith(waiting);
      expect(io.send).toHaveBeenCalledOnce();
      const response = io.send.mock.calls[0]![0].response;
      expect(response).toMatchObject({ conversation: 'none', tool_choice: 'none', instructions: expect.stringContaining('Ask only the first unanswered valuation question') });
      expect(JSON.parse(response.input[0].content[0].text)).toEqual({ pendingSavedValuationQuestions: questions });
    } finally {
      updates.end();
    }
  });

  it('reports a saved CRM failure at the next quiet moment without waiting for a caller question', async () => {
    vi.useFakeTimers();
    const queued = { conversationId: 'chat-1', status: 'queued' } as const;
    const blocked = { ...queued, status: 'running', crmLookupFailed: true } as const;
    const monitor = vi.fn<(conversationId: string) => Promise<VoiceValuationJob>>().mockResolvedValue(blocked);
    const { io, updates } = updatesFixture(monitor);
    io.canSpeak.mockReturnValue(false);
    updates.trackValuation(queued, 'valuation-turn', 4);
    updates.valuationActivity('other-chat');
    await vi.advanceTimersByTimeAsync(100);
    expect(monitor).not.toHaveBeenCalled();
    updates.valuationActivity('chat-1');
    await vi.advanceTimersByTimeAsync(1);
    expect(io.publishValuation.mock.calls).toEqual([[queued], [blocked]]);
    expect(updates.status()).toMatchObject({ status: 'running', valuationJob: { crmLookupFailed: true } });
    expect(io.send).not.toHaveBeenCalled();
    io.canSpeak.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(io.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      response: expect.objectContaining({ instructions: 'Say exactly: “I couldn’t check the property in the CRM.”' }),
    }));
    expect(monitor).toHaveBeenCalledExactlyOnceWith('chat-1');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(io.send).toHaveBeenCalledOnce();
    updates.end();
  });

  it('tells the caller that a provider quota failure leaves the brief in Chat', async () => {
    vi.useFakeTimers();
    const queued = { conversationId: 'chat-1', status: 'queued' } as const;
    const failed = { ...queued, status: 'failed', failureReason: 'model_quota' } as const;
    const monitor = vi.fn<(conversationId: string) => Promise<VoiceValuationJob>>().mockResolvedValue(failed);
    const { io, updates } = updatesFixture(monitor);
    updates.trackValuation(queued, 'valuation-turn', 4);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(io.publishValuation.mock.calls).toEqual([[queued], [failed]]);
    expect(io.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      response: expect.objectContaining({
        instructions: expect.stringContaining('The model service has reached a usage limit. Your valuation brief is saved in Chat.'),
      }),
    }));
    updates.end();
  });

  it('retries a paused terminal valuation update after caller speech settles', async () => {
    vi.useFakeTimers();
    const queued = { conversationId: 'chat-1', status: 'queued' } as const;
    const completed = { ...queued, status: 'completed', filename: 'Draft valuation.docx' } as const;
    const monitor = vi.fn<(conversationId: string) => Promise<VoiceValuationJob>>().mockResolvedValue(completed);
    const { io, updates } = updatesFixture(monitor);
    updates.trackValuation(queued, 'valuation-turn', 4);
    await vi.advanceTimersByTimeAsync(2_500);
    const first = io.send.mock.calls[0]![0];
    expect(updates.receive({ type: 'responseCreated', turnKey: first.event_id, responseId: 'valuation-result' })).toBe(true);

    io.canSpeak.mockReturnValueOnce(false);
    updates.pauseAnnouncement();
    expect(io.cancel).toHaveBeenCalledExactlyOnceWith('valuation-result');
    await vi.advanceTimersByTimeAsync(900);
    expect(io.send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(io.send).toHaveBeenCalledTimes(2);
    expect(io.send.mock.calls[1]![0].response.instructions).toContain('The draft Word report is ready.');
    updates.end();
  });

  it('publishes changed valuation progress during speech and announces a ready report once the call is quiet', async () => {
    vi.useFakeTimers();
    const queued = { conversationId: 'chat-1', status: 'queued' } as const;
    const running = { ...queued, status: 'running', stage: 'checking_comparables' } as const;
    const completed = { ...queued, status: 'completed', filename: 'Draft valuation.docx' } as const;
    const monitor = vi.fn<(conversationId: string) => Promise<VoiceValuationJob>>()
      .mockResolvedValueOnce(running).mockResolvedValueOnce(running).mockResolvedValueOnce(completed);
    const { io, updates } = updatesFixture(monitor);
    io.canSpeak.mockReturnValue(false);
    updates.trackValuation(queued, 'voice-turn', 2);
    expect(updates.hasActiveValuation).toBe(true);
    expect(io.publishValuation).toHaveBeenCalledExactlyOnceWith(queued);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(updates.status()).toEqual({ status: 'running', valuationJob: running });
    expect(io.publishValuation.mock.calls).toEqual([[queued], [running]]);
    expect(io.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(io.publishValuation.mock.calls).toEqual([[queued], [running], [completed]]);
    expect(updates.hasActiveValuation).toBe(false);
    expect(io.send).not.toHaveBeenCalled();

    io.canSpeak.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(io.canSpeak).toHaveBeenCalledWith('voice-turn');
    expect(io.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      response: expect.objectContaining({
        conversation: 'none',
        tool_choice: 'none',
        instructions: expect.stringContaining('The draft Word report is ready.'),
      }),
    }));
    expect(monitor.mock.calls).toEqual([['chat-1'], ['chat-1'], ['chat-1']]);
    expect(updates.status()).toEqual({ status: 'completed', valuationJob: completed });
    updates.end();
  });

  it('picks up a valuation resumed in Chat while the call is still open', async () => {
    vi.useFakeTimers();
    const running = { conversationId: 'chat-1', status: 'running' } as const;
    const blocked = { ...running, status: 'needs_input' } as const;
    const monitor = vi.fn<(conversationId: string) => Promise<VoiceValuationJob>>()
      .mockResolvedValueOnce(blocked).mockResolvedValueOnce(running);
    const { io, updates } = updatesFixture(monitor);
    updates.trackValuation(running, 'voice-turn', 2);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(updates.hasActiveValuation).toBe(false);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(updates.hasActiveValuation).toBe(true);
    expect(io.publishValuation.mock.calls).toEqual([[running], [blocked], [running]]);
    updates.end();
  });

  it('publishes same-stage statistics and newly actionable questions without restarting the valuation', async () => {
    vi.useFakeTimers();
    const conversationId = 'chat-1';
    const running: VoiceValuationJob = { conversationId, status: 'running', stage: 'checking_comparables' };
    const progress: VoiceValuationJob = {
      ...running, progress: { stepsCompleted: 2, stepsRunning: 1, research: 'running' },
    };
    const queuedQuestion: VoiceValuationJob = { conversationId, status: 'needs_input' };
    const actionable: VoiceValuationJob = { ...queuedQuestion, questions: {
      batchId: 'question-call', items: [{ id: 'area', question: 'What is the approximate floor area?' }],
    } };
    const monitor = vi.fn<(conversationId: string) => Promise<VoiceValuationJob>>()
      .mockResolvedValueOnce(progress).mockResolvedValueOnce(queuedQuestion).mockResolvedValueOnce(actionable);
    const { io, updates } = updatesFixture(monitor);
    io.canSpeak.mockReturnValue(false);
    updates.trackValuation(running, 'voice-turn', 2);
    try {
      await vi.advanceTimersByTimeAsync(8_000);
      expect(io.publishValuation.mock.calls).toEqual([[running], [progress], [queuedQuestion], [actionable]]);
      const answer = { conversationId, batchId: 'question-call', answers: [{ id: 'area', selected: [], custom: '110 m²' }] };
      expect(await updates.submitValuationAnswers({ ...answer, batchId: 'old' })).toMatchObject({ accepted: false });
      expect(await updates.submitValuationAnswers(answer)).toEqual({ accepted: true });
      expect(await updates.submitValuationAnswers(answer)).toMatchObject({ accepted: false });
      expect(io.answerValuation).toHaveBeenCalledExactlyOnceWith(answer);
    } finally {
      updates.end();
    }
  });

  it('ignores an in-flight valuation update after End call and leaves the saved job alone', async () => {
    vi.useFakeTimers();
    const running = { conversationId: 'chat-1', status: 'running' } as const;
    let finish!: (job: VoiceValuationJob) => void;
    const monitor = vi.fn<(conversationId: string) => Promise<VoiceValuationJob>>(
      async () => new Promise(resolve => { finish = resolve; }),
    );
    const { io, updates } = updatesFixture(monitor);
    updates.trackValuation(running, 'voice-turn', 2);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(monitor).toHaveBeenCalledExactlyOnceWith('chat-1');
    updates.end();
    finish({ ...running, status: 'completed', filename: 'Draft valuation.docx' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(io.publishValuation).toHaveBeenCalledExactlyOnceWith(running);
    expect(monitor).toHaveBeenCalledOnce();
    expect(updates.hasActiveValuation).toBe(false);
    expect(updates.status()).toEqual({ status: 'none' });
    expect(io.send).not.toHaveBeenCalled();
  });

  it('validates spoken questions without sending workspace tool internals to the caller', () => {
    const question = { id: 'purpose', question: 'What is the valuation for?', options: [{ label: 'Probate' }] };
    expect(normaliseLiveVoiceRuntimeReply({ text: '', questions: [question] })).toEqual({ text: '', questions: [question] });
    expect(() => normaliseLiveVoiceRuntimeReply({ text: '', questions: [{ ...question, private: 'notes' }] })).toThrow();
  });
});
