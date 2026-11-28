import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VOICE_BACKGROUND_DELAY_MS, VOICE_HOLD_DELAY_MS } from '../apps/gateway/src/live-voice-tool-wait.js';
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
  return { connection, send, resolveResult, events, hold };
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

  it('stops hold audio when the caller speaks and continues the accepted work', async () => {
    const { connection, send, resolveResult, events, hold } = lookup();
    try {
      await vi.advanceTimersByTimeAsync(VOICE_HOLD_DELAY_MS);
      connection.interrupt(0, true);
      expect(send.mock.calls.slice(-2)).toEqual([[hold(false)], [{ type: 'idle' }]]);
      expect(events().at(-1)?.item.output).toContain('accepted_in_background');
      expect(connection.detachedToolWork.size).toBe(1);
      resolveResult({ text: 'The lookup is complete.' });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(events().at(-1)?.response.input[0].content[0].text).toContain('The lookup is complete.');
      expect(connection.detachedToolWork.size).toBe(0);
    } finally { await connection.close(false); }
  });

  it('releases the foreground after 20 seconds and speaks the result after a newer turn', async () => {
    const { connection, send, resolveResult, events, hold } = lookup();
    try {
      await vi.advanceTimersByTimeAsync(VOICE_BACKGROUND_DELAY_MS);
      expect(send.mock.calls.slice(-2)).toEqual([[hold(false)], [{ type: 'idle' }]]);
      expect(connection.activeTurn).toBeUndefined();
      expect(events().at(-1)?.item.output).toBe('{"status":"accepted_in_background"}');
      expect(connection.detachedToolWork.size).toBe(1);
      connection.queuedTurns.push({ ...activeTurn({ id: 'new-turn', itemId: 'new-user', index: 2 }) });
      connection.startNextTurn();
      expect(connection.activeTurn?.id).toBe('new-turn');
      const newResponse = events().at(-1);
      resolveResult({ text: 'The valuation file is ready to review.' });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(events().at(-1)).toEqual(newResponse);
      connection.settleTurn(connection.activeTurn, 'completed');
      await vi.advanceTimersByTimeAsync(4_000);
      expect(events().at(-1)?.response).toMatchObject({ conversation: 'none', tool_choice: 'none' });
      expect(events().at(-1)?.response.input[0].content[0].text).toContain('The valuation file is ready to review.');
    } finally { await connection.close(false); }
  });

  it('keeps the call open for a background result arriving after the idle limit', async () => {
    const { connection, resolveResult, events } = lookup();
    try {
      await vi.advanceTimersByTimeAsync(VOICE_BACKGROUND_DELAY_MS + 900);
      const acknowledgement = events().find(event => event.type === 'response.create');
      expect(acknowledgement?.response.instructions).toContain('You can keep talking');
      await vi.advanceTimersByTimeAsync(100_000);
      connection.checkIdle();
      expect(connection.state).toBe('active');
      resolveResult({ text: 'The property records are ready.' });
      await vi.advanceTimersByTimeAsync(1);
      expect(connection.detachedToolWork.size).toBe(0);
      connection.checkIdle();
      expect(connection.state).toBe('active');
      await vi.advanceTimersByTimeAsync(4_000);
      expect(events().at(-1)?.response.input[0].content[0].text).toContain('The property records are ready.');
    } finally { await connection.close(false); }
  });
});
