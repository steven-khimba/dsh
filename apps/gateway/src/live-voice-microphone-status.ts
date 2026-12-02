import { microphoneStatusUpdate, type RealtimeVoiceEvent } from './live-voice-realtime.js';

type StatusUpdate = ReturnType<typeof microphoneStatusUpdate>;
const ACK_LIMIT_MS = 3_000;
const MAX_ISSUED_EVENT_IDS = 16;

/** Keep one provider status update in flight and collapse commands to the newest transition. */
export class LiveVoiceMicrophoneStatus {
  private acknowledged: boolean | undefined = false;
  private desired = false;
  private pending?: { muted: boolean; eventId: string };
  private issuedEventIds: string[] = [];
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly hooks: {
    send: (event: StatusUpdate) => void;
    failed: (code: string | undefined) => void;
    valuationJobs: boolean;
    chatHistory: boolean;
    workspaceJobs?: boolean;
  }) {}

  request(muted: boolean): void {
    if (muted === this.desired) return;
    this.desired = muted;
    this.dispatch();
  }

  updated(reported: boolean | undefined): boolean {
    const pending = this.pending;
    if (!pending || reported !== pending.muted) return false;
    clearTimeout(this.timer);
    this.acknowledged = pending.muted;
    this.pending = undefined;
    this.dispatch();
    return true;
  }

  rejected(event: Extract<RealtimeVoiceEvent, { type: 'error' }>): boolean {
    const pending = this.pending;
    if (!pending || event.requestEventId !== pending.eventId) {
      return event.requestEventId !== undefined && this.issuedEventIds.includes(event.requestEventId);
    }
    clearTimeout(this.timer);
    this.pending = undefined;
    this.hooks.failed(event.code);
    // Do not retry the rejected state automatically. If the caller changed it
    // while this update was in flight, dispatch only that newer transition.
    if (this.desired !== pending.muted) this.dispatch();
    return true;
  }

  close(): void { clearTimeout(this.timer); }

  private dispatch(): void {
    if (this.pending || this.desired === this.acknowledged) return;
    const update = microphoneStatusUpdate(this.desired, this.hooks.valuationJobs, this.hooks.chatHistory, this.hooks.workspaceJobs);
    this.pending = { muted: this.desired, eventId: update.event_id };
    this.issuedEventIds.push(update.event_id);
    if (this.issuedEventIds.length > MAX_ISSUED_EVENT_IDS) this.issuedEventIds.shift();
    this.timer = setTimeout(() => this.expired(update.event_id), ACK_LIMIT_MS);
    this.hooks.send(update);
  }

  private expired(eventId: string): void {
    const pending = this.pending;
    if (!pending || pending.eventId !== eventId) return;
    this.pending = undefined;
    // A timeout does not prove whether the provider applied the update. Force
    // one update for a newer desired state, but never retry the timed-out state.
    this.acknowledged = undefined;
    this.hooks.failed('timeout');
    if (this.desired !== pending.muted) this.dispatch();
  }
}
