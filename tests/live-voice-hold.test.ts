import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveVoicePlaybackTelemetry, VOICE_QUERY_TIMEOUT_MS, VOICE_HOLD_DELAY_MS } from '../apps/gateway/src/live-voice-tool-wait.js';
import type { RuntimeReply } from '../apps/gateway/src/live-voice-workspace-updates.js';
import { activeTurn, baseConnection } from './live-voice-gateway-fixture.js';

function lookup() {
  const turn = activeTurn({ responseId: 'lookup-response' });
  const send = vi.fn();
  const { connection, provider, runtime } = baseConnection({ activeTurn: turn, send, playbackUntil: 0 });
  let resolveResult!: (value: RuntimeReply) => void;
  runtime.turn.mockReturnValue(new Promise(resolve => { resolveResult = resolve; }));
  connection.receiveProvider(JSON.stringify({
    type: 'response.done', response: { id: 'lookup-response', status: 'completed', output: [{
      id: 'lookup-tool', type: 'function_call', call_id: 'lookup-call', name: 'ask_reagent_workspace',
      arguments: JSON.stringify({ request: 'Check the workspace property records' }),
    }] },
  }));
  const events = () => provider.send.mock.calls.map(([raw]) => JSON.parse(raw));
  const hold = (playing: boolean) => ({ type: 'working', workspacePending: true, activitySound: playing });
  return { connection, send, resolveResult, events, hold, runtime };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('hold audio for live voice workspace lookups', () => {
  it('keeps a quick tool call quiet and reports the result immediately', async () => {
    const { connection, send, resolveResult, events, hold } = lookup();
    try {
      await vi.advanceTimersByTimeAsync(VOICE_HOLD_DELAY_MS - 1);
      resolveResult({ text: 'The asking price is €475,000.' });
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledWith(hold(false));
      expect(send).not.toHaveBeenCalledWith(hold(true));
      expect(events().find(event => event.type === 'conversation.item.create')?.item.output).toContain('€475,000');
      expect(events().at(-1)).toMatchObject({ type: 'response.create', response: { tool_choice: 'none' } });
    } finally { await connection.close(false); }
  });

  it('starts hold audio only after the delay and stops it before requesting the answer', async () => {
    const { connection, send, resolveResult, events, hold } = lookup();
    try {
      await vi.advanceTimersByTimeAsync(VOICE_HOLD_DELAY_MS - 1);
      expect(send).not.toHaveBeenCalledWith(hold(true));
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenLastCalledWith(hold(true));
      resolveResult({ text: 'The asking price is €475,000.' });
      await vi.advanceTimersByTimeAsync(0);
      expect(send.mock.calls.slice(-2)).toEqual([[hold(false)], [{ type: 'working', workspacePending: false, activitySound: false }]]);
      expect(events().at(-1)).toMatchObject({ type: 'response.create', response: { tool_choice: 'none' } });
    } finally { await connection.close(false); }
  });

  it('stops hold audio and cancels the lookup when the caller interrupts', async () => {
    const { connection, send, resolveResult, events, hold, runtime } = lookup();
    try {
      await vi.advanceTimersByTimeAsync(VOICE_HOLD_DELAY_MS);
      connection.interrupt(0, true);
      expect(send).toHaveBeenCalledWith(hold(false));
      expect(send).toHaveBeenLastCalledWith({ type: 'idle' });
      expect(events().at(-1)?.item.output).toBe('{"status":"interrupted"}');
      expect(runtime.turn.mock.calls[0]?.[0].signal?.aborted).toBe(true);
      expect(connection.detachedToolWork.size).toBe(0);
      const eventsAfterInterrupt = events();
      resolveResult({ text: 'Obsolete result.' });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(events()).toEqual(eventsAfterInterrupt);
    } finally { await connection.close(false); }
  });

  it('returns a timeout rather than claiming that a cold lookup was accepted', async () => {
    const { connection, send, resolveResult, events, hold, runtime } = lookup();
    try {
      await vi.advanceTimersByTimeAsync(VOICE_QUERY_TIMEOUT_MS);
      expect(send).toHaveBeenCalledWith(hold(false));
      expect(runtime.turn.mock.calls[0]?.[0].signal?.aborted).toBe(true);
      expect(events().at(-2)?.item.output).toContain('lookup timed out');
      expect(events().at(-1)?.response).toMatchObject({ tool_choice: 'none' });
      expect(connection.detachedToolWork.size).toBe(0);
      const eventsAfterTimeout = events();
      resolveResult({ text: 'Obsolete result.' });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(events()).toEqual(eventsAfterTimeout);
    } finally { await connection.close(false); }
  });
});

it('links a native render acknowledgement to its original turn only once', () => {
  const telemetry = new LiveVoicePlaybackTelemetry();
  const segment = crypto.randomUUID();
  const log = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    telemetry.record(segment, { index: 1, speechEndedAt: Date.now() - 300 });
    const report = { type: 'playback_rendered', playbackSegment: segment, route: 'speaker', renderDelayMs: 120 } as const;
    vi.advanceTimersByTime(180);
    telemetry.report('call-id', 'release-id', report);
    telemetry.report('call-id', 'release-id', report);
    expect(log).toHaveBeenCalledExactlyOnceWith('live_voice_playback_rendered', {
      callId: 'call-id', release: 'release-id', turn: 1, continuation: false,
      route: 'speaker', clientRenderDelayMs: 120, gatewayPcmToRenderAckMs: 180, speechEndToRenderAckMs: 480,
    });
  } finally { log.mockRestore(); }
});
