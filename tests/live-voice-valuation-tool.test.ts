import { describe, expect, it, vi } from 'vitest';
import { ANSWER_VALUATION_VOICE_TOOL, sessionUpdate, START_VALUATION_VOICE_TOOL } from '../apps/gateway/src/live-voice-realtime.js';
import type { VoiceValuationJob } from '../apps/gateway/src/live-voice-valuation-job.js';
import { activeTurn, baseConnection } from './live-voice-gateway-fixture.js';

const intake = { subject: 'Oakfield House, Naas', purpose: 'Probate', inspectionScope: 'Desktop' };
const startTool = JSON.stringify({
  type: 'response.done', response: { id: 'response-one', status: 'completed', output: [{
    id: 'tool-item', type: 'function_call', call_id: 'call-valuation', name: START_VALUATION_VOICE_TOOL.name,
    arguments: JSON.stringify(intake),
  }] },
});
const queued: VoiceValuationJob = { conversationId: 'chat-valuation', status: 'queued' };

describe('starting a saved valuation from live voice', () => {
  it('advertises the valuation launcher only when the client supports saved job updates', () => {
    expect(sessionUpdate().session).toMatchObject({ tools: expect.not.arrayContaining([START_VALUATION_VOICE_TOOL, ANSWER_VALUATION_VOICE_TOOL]) });
    expect(sessionUpdate({ valuationJobs: true }).session).toMatchObject({
      tools: expect.arrayContaining([START_VALUATION_VOICE_TOOL, ANSWER_VALUATION_VOICE_TOOL]),
      instructions: expect.stringContaining('call start_reagent_valuation immediately'),
    });
  });

  it('starts the authorised workspace job and returns its identity before it completes', async () => {
    const { connection, browser, runtime } = baseConnection({
      activeTurn: activeTurn({ responseId: 'response-one' }), supportsValuationJobs: true,
    });
    const startValuation = vi.fn(async () => queued);
    Object.assign(runtime, { startValuation, valuationStatus: vi.fn(async () => queued) });
    try {
      connection.receiveProvider(startTool);
      await vi.waitFor(() => expect(browser.send).toHaveBeenCalledWith(JSON.stringify({ type: 'valuation_job', valuationJob: queued })));
      expect(startValuation).toHaveBeenCalledExactlyOnceWith({ voiceId: 'voice-test', turnId: 'commit-one', intake });
      expect(runtime.turn).not.toHaveBeenCalled();
      expect(connection.updates.status()).toMatchObject({ valuationJob: queued });
    } finally {
      await connection.close(false);
    }
  });

  it('carries the exact Eircode for the read-back address into the saved valuation', async () => {
    const { connection, runtime } = baseConnection({
      activeTurn: activeTurn({ responseId: 'response-one' }), supportsValuationJobs: true,
      lastCheckedProperty: { eircode: 'W91 Y04D', address: 'OAKFIELD HOUSE, NAAS' },
    });
    const startValuation = vi.fn(async () => queued);
    Object.assign(runtime, { startValuation });
    try {
      connection.receiveProvider(startTool);
      await connection.activeTurn.toolWork;
      expect(startValuation).toHaveBeenCalledExactlyOnceWith({
        voiceId: 'voice-test', turnId: 'commit-one',
        intake: { ...intake, subject: 'W91 Y04D', verifiedAddress: 'OAKFIELD HOUSE, NAAS' },
      });
    } finally {
      await connection.close(false);
    }
  });

  it('keeps pending questions in context and submits spoken answers once to that saved job', async () => {
    const { connection, provider, runtime } = baseConnection({ supportsValuationJobs: true });
    const answerValuation = vi.fn(async () => true);
    Object.assign(runtime, { answerValuation });
    const waiting: VoiceValuationJob = { ...queued, status: 'needs_input', questions: {
      batchId: 'question-call', items: [
        { id: 'scope', question: 'Which inspection scope?', options: [{ label: 'Desktop' }] },
        { id: 'date', question: 'What effective date should I use?' },
      ],
    } };
    connection.updates.trackValuation(waiting, 'origin', 1);
    const context = () => JSON.parse(provider.send.mock.calls.at(-1)![0]).response.input.at(-1).content[0].text;
    const say = async (batchId: string, answers: Array<{ id: string; selected: string[]; custom?: string }>) => {
      clearTimeout(connection.activeTurn?.responseTimer);
      const turn = activeTurn({ responseId: 'response-one' });
      connection.activeTurn = turn;
      connection.receiveProvider(JSON.stringify({
        type: 'response.done', response: { id: 'response-one', status: 'completed', output: [{
          id: 'tool-item', type: 'function_call', call_id: 'call-answer', name: ANSWER_VALUATION_VOICE_TOOL.name,
          arguments: JSON.stringify({ batchId, answers }),
        }] },
      }));
      await connection.activeTurn.toolWork;
      return JSON.parse(JSON.parse(provider.send.mock.calls.at(-2)![0]).item.output);
    };
    try {
      connection.activeTurn = activeTurn();
      connection.createResponse(connection.activeTurn);
      expect(JSON.parse(context())).toEqual({ pendingSavedValuationQuestions: waiting.questions });
      const scope = { id: 'scope', selected: ['Desktop'] };
      const date = { id: 'date', selected: [], custom: '12 November 2026' };
      expect(await say('stale-batch', [scope])).toHaveProperty('error');
      expect(await say('question-call', [{ id: 'wrong', selected: [], custom: 'Incorrect field' }])).toHaveProperty('error');
      expect(await say('question-call', [scope])).toMatchObject({ valuationFollowUp: {
        batchId: 'question-call', items: [{ id: 'date', question: 'What effective date should I use?' }],
      } });
      expect(answerValuation).not.toHaveBeenCalled();
      expect(await say('question-call', [date])).toHaveProperty('answer', 'I’ve sent those answers to the valuation in Chat.');
      expect(answerValuation).toHaveBeenCalledExactlyOnceWith({
        voiceId: 'voice-test', conversationId: queued.conversationId, batchId: 'question-call', answers: [scope, date],
      });
      expect(await say('question-call', [date])).toHaveProperty('error');
      expect(answerValuation).toHaveBeenCalledOnce();
      expect(runtime.turn).not.toHaveBeenCalled();
    } finally {
      await connection.close(false);
    }
  });

  it('routes a card answer to the original saved conversation and acknowledges the exact batch', async () => {
    const { connection, browser, runtime } = baseConnection({ supportsValuationJobs: true });
    const answerValuation = vi.fn(async () => true);
    Object.assign(runtime, { answerValuation });
    const waiting: VoiceValuationJob = { ...queued, status: 'needs_input', questions: {
      batchId: 'question-call', items: [{ id: 'inspection', question: 'Which inspection scope?', options: [{ label: 'Desktop' }] }],
    } };
    connection.updates.trackValuation(waiting, 'origin', 1);
    const answer = {
      conversationId: queued.conversationId, batchId: 'question-call', answers: [{ id: 'inspection', selected: ['Desktop'] }],
    };
    try {
      await connection.receive({ data: JSON.stringify({ type: 'valuation_answer', ...answer }) });
      expect(answerValuation).toHaveBeenCalledExactlyOnceWith({ voiceId: 'voice-test', ...answer });
      expect(browser.send).toHaveBeenCalledWith(JSON.stringify({
        type: 'valuation_answer_result', conversationId: answer.conversationId, batchId: answer.batchId, accepted: true,
      }));
    } finally {
      await connection.close(false);
    }
  });

  it('lets an already admitted launch settle when the call ends', async () => {
    const { connection, runtime } = baseConnection({
      activeTurn: activeTurn({ responseId: 'response-one' }), supportsValuationJobs: true,
    });
    let accept!: (job: VoiceValuationJob) => void;
    const startValuation = vi.fn(() => new Promise<VoiceValuationJob>(resolve => { accept = resolve; }));
    Object.assign(runtime, { startValuation });
    connection.receiveProvider(startTool);
    expect(startValuation).toHaveBeenCalledOnce();
    connection.finish('client_end');
    expect(runtime.end).not.toHaveBeenCalled();
    accept(queued);
    await connection.finalising;
    expect(runtime.end).toHaveBeenCalledOnce();
    expect(runtime.stop).not.toHaveBeenCalled();
  });
});
