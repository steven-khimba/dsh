import { describe, expect, it } from 'vitest';
import {
  HANG_UP_VOICE_TOOL,
  parseRealtimeVoiceEvent,
  sessionUpdate,
} from '../apps/gateway/src/live-voice-realtime.js';

describe('live voice Realtime protocol', () => {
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

  it('limits spoken answers and tool use to estate agency work', () => {
    expect(sessionUpdate()).toMatchObject({
      session: {
        instructions: expect.stringMatching(/estate agency work[\s\S]*unrelated request[\s\S]*do not answer it or call tools for it/u),
        tools: expect.arrayContaining([expect.objectContaining({
          name: 'ask_reagent_workspace',
          description: expect.stringContaining('for estate agency work'),
        })]),
      },
    });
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
