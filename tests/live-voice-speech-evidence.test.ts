import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveVoiceSpeechEvidence } from '../apps/gateway/src/live-voice-speech-evidence.js';

afterEach(() => vi.useRealTimers());

describe('live voice speech evidence deadlines', () => {
  it('retains a completed transcript that arrives after an earlier wait timed out', async () => {
    vi.useFakeTimers();
    const evidence = new LiveVoiceSpeechEvidence();
    const first = evidence.wait('item-one', 900);
    await vi.advanceTimersByTimeAsync(900);
    await expect(first).resolves.toBeUndefined();

    evidence.record('item-one', 'Yes, that is it.');
    await expect(evidence.wait('item-one')).resolves.toBe('Yes, that is it.');
  });

  it('keeps an explicit failed transcript terminal across later waits', async () => {
    vi.useFakeTimers();
    const evidence = new LiveVoiceSpeechEvidence();
    evidence.record('item-one', undefined);
    await expect(evidence.wait('item-one')).resolves.toBeUndefined();
    evidence.record('item-one', 'late text after failure');
    await expect(evidence.wait('item-one')).resolves.toBeUndefined();
  });
});
