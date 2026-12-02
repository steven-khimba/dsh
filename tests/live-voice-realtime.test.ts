import { describe, expect, it } from 'vitest';
import {
  CHAT_HISTORY_VOICE_TOOL,
  HANG_UP_VOICE_TOOL,
  START_WORK_VOICE_TOOL,
  parseRealtimeVoiceEvent,
  REALTIME_VOICE_URL,
  sessionUpdate,
} from '../apps/gateway/src/live-voice-realtime.js';

describe('live voice Realtime protocol', () => {
  it('starts the full Realtime model with high reasoning and gateway-controlled replies', () => {
    expect(new URL(REALTIME_VOICE_URL).searchParams.get('model')).toBe('gpt-realtime-2.1');
    expect(sessionUpdate({ serverTurns: true, transcription: true })).toMatchObject({
      session: {
        model: 'gpt-realtime-2.1',
        reasoning: { effort: 'high' },
        audio: { input: { noise_reduction: { type: 'near_field' }, turn_detection: { type: 'semantic_vad', eagerness: 'medium',
          create_response: false, interrupt_response: false } } },
      },
    });
  });

  it('offers a tightly-scoped hang-up tool without enabling input transcription by default', () => {
    const update = sessionUpdate();
    expect(update).toMatchObject({
      type: 'session.update',
      session: {
        tools: expect.arrayContaining([HANG_UP_VOICE_TOOL]),
        audio: { input: { format: { type: 'audio/pcm', rate: 24_000 }, turn_detection: null } },
      },
    });
    expect((update.session as { audio: { input: Record<string, unknown> } }).audio.input).not.toHaveProperty('transcription');
    expect(HANG_UP_VOICE_TOOL).toEqual({
      type: 'function',
      name: 'hang_up',
      description: expect.stringContaining('clear standalone goodbye'),
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    });
  });

  it('opts disclosed callers into asynchronous committed-turn transcription', () => {
    expect(sessionUpdate({ transcription: true })).toMatchObject({
      session: { audio: { input: { transcription: { model: 'gpt-transcribe' } } } },
    });
  });

  it('offers a saved history lookup only when the gateway can read the caller’s workspace', () => {
    expect(sessionUpdate().session).toMatchObject({ tools: expect.not.arrayContaining([CHAT_HISTORY_VOICE_TOOL]) });
    expect(sessionUpdate({ chatHistory: true }).session).toMatchObject({
      tools: expect.arrayContaining([CHAT_HISTORY_VOICE_TOOL]),
      instructions: expect.stringMatching(/the most recent property valuation[\s\S]+latest set to true[\s\S]+is a history lookup/u),
    });
  });

  it('limits spoken answers and tool use to estate agency work', () => {
    expect(sessionUpdate()).toMatchObject({
      session: {
        instructions: expect.stringMatching(/estate agency work[\s\S]*unrelated request[\s\S]*do not answer it or call tools for it/u),
        tools: expect.arrayContaining([expect.objectContaining({
          name: 'ask_reagent_workspace',
          description: expect.stringContaining('foreground lookup'),
        })]),
      },
    });
  });

  it('only offers a durable workspace task when an admission and status route are available', () => {
    expect(sessionUpdate().session).toMatchObject({ tools: expect.not.arrayContaining([START_WORK_VOICE_TOOL]) });
    expect(sessionUpdate({ workspaceJobs: true }).session).toMatchObject({
      tools: expect.arrayContaining([START_WORK_VOICE_TOOL]),
      instructions: expect.stringContaining('only when the caller clearly asks'),
    });
  });

  it('continues valuation intake without repeating answered fields or adding a preamble', () => {
    const update = sessionUpdate();
    const instructions = (update.session as { instructions: string }).instructions;
    expect(instructions).toContain('Maintain the subject, purpose, inspection scope and every volunteered property fact as one working intake across later turns');
    expect(instructions).toContain('including after the caller interrupts or an assistant reply is cancelled');
    expect(instructions).toContain('Never ask again for a field the caller has answered');
    expect(instructions).toContain('If only one is missing, ask one direct question for that field only');
    expect(instructions).toContain('immediately send the subject and all supplied details to ask_reagent_workspace');
    expect(instructions).toContain('immediately ask exactly “What’s the valuation for, and is it a desktop review or has the property been inspected?” with no preamble');
    expect(instructions).toContain('Never replace that question with a generic placeholder such as “Let me clarify one thing with you first.”');
  });

  it('normalises split Eircodes without guessing and recovers a missed greeting directly', () => {
    const update = sessionUpdate();
    const instructions = (update.session as { instructions: string }).instructions;
    expect(instructions).toContain('put the complete candidate in eircode, even if it sounds malformed');
    expect(instructions).toContain('Preserve every character heard, including extra characters');
    expect(instructions).toContain('send eircode alone to get the address before asking intake questions');
    expect(instructions).toContain('It may need the caller to confirm a spelling before it looks up the address.');
    expect(instructions).toContain('Read the returned address immediately.');
    expect(instructions).toContain('wait for the caller to confirm it before continuing');
    expect(instructions).toContain('use ask_reagent_workspace to check authorised saved chat context');
    expect(instructions).toContain('saying exactly “I’m here now.”');
    expect(instructions).toContain('Do not invent an explanation about playback, volume, interruption or the connection');
  });

  it('checks status for notification requests without promising a later push', () => {
    const update = sessionUpdate();
    const instructions = (update.session as { instructions: string }).instructions;
    expect(instructions).toMatch(/asks to be pinged or notified later, call reagent_workspace_status immediately without a preamble/u);
    expect(instructions).toContain('this call cannot send a later push notification');
    expect(instructions).toContain('Mention a review handoff only when the status result says one is actually available');
    expect(instructions).toContain('Do not promise a notification');
  });

  it('parses item-keyed input transcript deltas, completions and failures', () => {
    expect(parseRealtimeVoiceEvent(JSON.stringify({
      type: 'conversation.item.input_audio_transcription.delta', item_id: 'user-1', content_index: 0, delta: 'W91 ',
    }))).toEqual({ type: 'inputTranscript', itemId: 'user-1', contentIndex: 0, status: 'delta', text: 'W91 ' });
    expect(parseRealtimeVoiceEvent(JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed', item_id: 'user-1', content_index: 0,
      transcript: 'Value the property at W91 Y04D.',
    }))).toEqual({
      type: 'inputTranscript', itemId: 'user-1', contentIndex: 0, status: 'completed',
      text: 'Value the property at W91 Y04D.',
    });
    expect(parseRealtimeVoiceEvent(JSON.stringify({
      type: 'conversation.item.input_audio_transcription.failed', item_id: 'user-2', content_index: 0,
      error: { code: 'audio_unintelligible', message: 'private provider detail' },
    }))).toEqual({ type: 'inputTranscript', itemId: 'user-2', contentIndex: 0, status: 'failed' });
  });

  it('parses response-keyed assistant transcript deltas and final text', () => {
    expect(parseRealtimeVoiceEvent(JSON.stringify({
      type: 'response.output_audio_transcript.delta', response_id: 'response-1', item_id: 'assistant-1',
      content_index: 0, output_index: 0, delta: 'Goodbye',
    }))).toEqual({
      type: 'outputTranscript', responseId: 'response-1', itemId: 'assistant-1', contentIndex: 0,
      status: 'delta', text: 'Goodbye',
    });
    expect(parseRealtimeVoiceEvent(JSON.stringify({
      type: 'response.output_audio_transcript.done', response_id: 'response-1', item_id: 'assistant-1',
      content_index: 0, output_index: 0, transcript: 'Goodbye.',
    }))).toEqual({
      type: 'outputTranscript', responseId: 'response-1', itemId: 'assistant-1', contentIndex: 0,
      status: 'completed', text: 'Goodbye.',
    });
  });

  it('rejects malformed transcript identities, empty deltas and oversized text', () => {
    const oversized = 'x'.repeat(128 * 1024 + 1);
    const malformed = [
      { type: 'conversation.item.input_audio_transcription.delta', item_id: '', content_index: 0, delta: 'text' },
      { type: 'conversation.item.input_audio_transcription.delta', item_id: 'user-1', content_index: -1, delta: 'text' },
      { type: 'conversation.item.input_audio_transcription.delta', item_id: 'user-1', content_index: 0, delta: '' },
      { type: 'conversation.item.input_audio_transcription.completed', item_id: 'user-1', content_index: 0, transcript: oversized },
      { type: 'response.output_audio_transcript.done', response_id: '', item_id: 'assistant-1', content_index: 0, transcript: 'text' },
      { type: 'response.output_audio_transcript.done', response_id: 'response-1', item_id: 'assistant-1', transcript: 'text' },
    ];
    for (const event of malformed) expect(parseRealtimeVoiceEvent(JSON.stringify(event))).toBeUndefined();
  });
});
