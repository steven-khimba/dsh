import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveVoiceFocusedCapture } from '../apps/gateway/src/live-voice-focused-capture.js';

function captureFixture() {
  vi.useFakeTimers();
  const send = vi.fn<(event: { type?: string }) => void>();
  const publish = vi.fn();
  const commit = vi.fn(() => true);
  const intakeId = crypto.randomUUID();
  return { send, publish, commit, intakeId, capture: new LiveVoiceFocusedCapture({ send, publish, commit }) };
}

afterEach(() => vi.useRealTimers());

describe('focused Eircode capture', () => {
  it('holds PCM until manual mode is acknowledged, commits once and waits for restored VAD', () => {
    const { capture, send, publish, commit, intakeId } = captureFixture();
    capture.begin(intakeId, true);
    capture.begin(intakeId, true);
    expect(capture.audio(4_800)).toBe(false);
    expect(send.mock.calls).toEqual([[expect.objectContaining({ type: 'input_audio_buffer.clear' })]]);
    capture.cleared();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ session: { type: 'realtime', audio: { input: { turn_detection: null } } } }));
    capture.updated(true);
    expect(capture.audio(4_800)).toBe(false);
    capture.updated(false);
    expect(publish).toHaveBeenLastCalledWith({ type: 'focus_capture', intakeId, state: 'capturing' });
    expect(capture.audio(4_800)).toBe(true);
    capture.end();
    capture.end();
    expect(commit).toHaveBeenCalledOnce();
    expect(capture.audio(4_800)).toBe(false);
    capture.committed();
    capture.updated(false);
    expect(capture.audio(4_800)).toBe(false);
    capture.updated(true);
    expect(capture.audio(4_800)).toBe(true);
    expect(publish).toHaveBeenLastCalledWith({ type: 'focus_capture', intakeId, state: 'idle' });
  });

  it('clears a short capture and a release-before-ack without committing either', () => {
    const { capture, commit, intakeId } = captureFixture();
    capture.begin(intakeId, true);
    capture.cleared();
    capture.end();
    capture.updated(false);
    capture.cleared();
    capture.updated(true);
    capture.begin(intakeId, true);
    capture.cleared();
    capture.updated(false);
    expect(capture.audio(2_000)).toBe(true);
    capture.end();
    capture.cleared();
    capture.updated(true);
    expect(commit).not.toHaveBeenCalled();
    expect(capture.blocksAutomaticInput).toBe(false);
  });

  it('blocks audio on lost acknowledgement and restores it only on verified recovery', () => {
    const { capture, publish, commit, intakeId } = captureFixture();
    capture.begin(intakeId, true);
    capture.cleared();
    vi.advanceTimersByTime(1_500);
    capture.updated(false);
    expect(capture.audio(4_800)).toBe(false);
    expect(publish).toHaveBeenLastCalledWith({ type: 'focus_capture', intakeId, state: 'unavailable' });
    capture.resumeHandsFree();
    capture.cleared();
    capture.updated(false);
    expect(capture.audio(4_800)).toBe(false);
    capture.updated(true);
    expect(capture.audio(4_800)).toBe(true);
    expect(commit).not.toHaveBeenCalled();
  });

  it('marks a committed capture discarded when an explicit fallback wins before its acknowledgement', () => {
    const { capture, intakeId } = captureFixture();
    capture.begin(intakeId, true);
    capture.cleared();
    capture.updated(false);
    expect(capture.audio(4_800)).toBe(true);
    capture.end();

    capture.cancel();

    expect(capture.committed()).toBe(false);
    capture.updated(true);
    expect(capture.blocksAutomaticInput).toBe(false);
  });
});
