import { updateTurnDetection } from './live-voice-realtime.js';
import type { LiveVoiceEvent } from './live-voice-protocol.js';

const CAPTURE_LIMIT_MS = 12_000;
const ACK_LIMIT_MS = 1_500;
const MIN_CAPTURE_BYTES = 24_000 * 2 / 10;
const MAX_CAPTURE_BYTES = 24_000 * 2 * CAPTURE_LIMIT_MS / 1_000;

type State = 'idle' | 'clearing_to_capture' | 'disabling_vad' | 'capturing' | 'committing'
  | 'clearing_to_restore' | 'restoring_vad' | 'unavailable';
type CaptureEvent = Extract<LiveVoiceEvent, { type: 'focus_capture' }>;

/** Serialize changes to the shared provider input buffer and confirm the effective turn mode. */
export class LiveVoiceFocusedCapture {
  private state: State = 'idle';
  private intakeId?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private bytes = 0;
  private updateId?: string;
  private cancelled = false;

  constructor(private readonly hooks: {
    send: (event: object) => void;
    publish: (event: CaptureEvent) => void;
    commit: () => boolean;
  }) {}

  get blocksAutomaticInput(): boolean { return this.state !== 'idle'; }
  get awaitsCommit(): boolean { return this.state === 'committing'; }

  begin(intakeId: string, idle: boolean): void {
    if (this.state !== 'idle') return;
    if (!idle) {
      this.hooks.publish({ type: 'focus_capture', intakeId, state: 'idle' });
      return;
    }
    this.intakeId = intakeId;
    this.cancelled = false;
    this.clear('clearing_to_capture');
  }

  audio(bytes: number): boolean {
    if (this.state === 'idle') return true;
    if (this.state !== 'capturing') return false;
    if (this.bytes + bytes > MAX_CAPTURE_BYTES) {
      this.end();
      return false;
    }
    this.bytes += bytes;
    return true;
  }

  end(): void {
    if (this.state === 'clearing_to_capture' || this.state === 'disabling_vad') {
      this.cancelled = true;
      return;
    }
    if (this.state !== 'capturing') return;
    if (this.bytes < MIN_CAPTURE_BYTES) return this.clear('clearing_to_restore');
    this.state = 'committing';
    this.arm(ACK_LIMIT_MS, () => this.unavailable());
    if (!this.hooks.commit()) this.clear('clearing_to_restore');
  }

  cancel(): void {
    if (this.state === 'capturing') this.clear('clearing_to_restore');
    else if (this.state === 'clearing_to_capture' || this.state === 'disabling_vad') this.cancelled = true;
    else if (this.state === 'committing') this.cancelled = true;
  }

  resumeHandsFree(): void {
    if (this.state === 'unavailable') this.clear('clearing_to_restore');
  }

  cleared(): void {
    if (this.state === 'clearing_to_capture') {
      if (this.cancelled) return this.idle();
      this.update(false);
    } else if (this.state === 'clearing_to_restore') this.update(true);
  }

  updated(handsFree: boolean | undefined): void {
    if (this.state === 'disabling_vad' && handsFree === false) {
      if (this.cancelled) return this.clear('clearing_to_restore');
      this.state = 'capturing';
      this.bytes = 0;
      this.arm(CAPTURE_LIMIT_MS, () => this.end());
      this.publish('capturing');
    } else if (this.state === 'restoring_vad' && handsFree === true) this.idle();
  }

  committed(): boolean | undefined {
    if (this.state !== 'committing') return;
    const accepted = !this.cancelled;
    this.update(true);
    return accepted;
  }

  rejected(eventId: string | undefined): boolean {
    if (!eventId || this.updateId !== eventId) return false;
    this.unavailable();
    return true;
  }

  close(): void { clearTimeout(this.timer); }

  private idle(): void {
    clearTimeout(this.timer);
    this.state = 'idle';
    this.updateId = undefined;
    this.publish('idle');
    this.intakeId = undefined;
  }

  private publish(state: CaptureEvent['state']): void {
    if (this.intakeId) this.hooks.publish({ type: 'focus_capture', intakeId: this.intakeId, state });
  }

  private unavailable(): void {
    clearTimeout(this.timer);
    // The provider mode is uncertain. Keep the microphone gated and allow typed recovery.
    this.state = 'unavailable';
    this.publish('unavailable');
  }

  private clear(state: 'clearing_to_capture' | 'clearing_to_restore'): void {
    this.state = state;
    this.updateId = crypto.randomUUID();
    this.arm(ACK_LIMIT_MS, () => this.unavailable());
    this.hooks.send({ type: 'input_audio_buffer.clear', event_id: this.updateId });
  }

  private update(handsFree: boolean): void {
    this.state = handsFree ? 'restoring_vad' : 'disabling_vad';
    this.updateId = crypto.randomUUID();
    this.arm(ACK_LIMIT_MS, () => this.unavailable());
    this.hooks.send(updateTurnDetection(this.updateId, handsFree));
  }

  private arm(delay: number, expired: () => void): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(expired, delay);
  }
}
