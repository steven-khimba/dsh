import { LiveVoiceConnectionLifecycle } from './live-voice-lifecycle.js';
import {
  MAX_COMMIT_ATTEMPTS, MAX_PENDING_COMMITS, MAX_TURNS, PROVIDER_COMMIT_MS,
  type PendingCommit, type Playback,
} from './live-voice-protocol.js';
import type { RealtimeVoiceEvent } from './live-voice-realtime.js';

const MIN_PROVIDER_SPEECH_MS = 160;
const MAX_SPEECH_CANDIDATE_MS = 45_000;

type ProviderSpeech = {
  itemId: string;
  startedAt: number;
  endedAt?: number;
  audioStartMs?: number;
  audioEndMs?: number;
  overlapsReply: boolean;
};

/** Provider VAD admission, reversible interruption and capture-gap fencing. */
export abstract class LiveVoiceProviderSpeech extends LiveVoiceConnectionLifecycle {
  protected committedAudioBytes = 0;
  protected committedTurns = 0;
  protected commitAttempts = 0;
  private providerSpeech?: ProviderSpeech;
  private providerCommitTimer?: ReturnType<typeof setTimeout>;
  private playbackReportTimer?: ReturnType<typeof setTimeout>;
  private captureGapPending = false;
  private captureGapTimer?: ReturnType<typeof setTimeout>;
  private captureGapCandidateFenceUntil = 0;
  private rejectedInputItems?: Set<string>;

  protected abstract speechPropertyIntakeActive(): boolean;
  protected abstract speechFocusedCaptureBlocked(): boolean;
  protected abstract speechDropEvidence(itemId: string): void;
  protected abstract speechClearAddressReview(): void;
  protected abstract speechInterrupt(): void;

  protected get providerSpeechActive(): boolean { return this.providerSpeech !== undefined; }
  protected get providerSpeechItemId(): string | undefined { return this.providerSpeech?.itemId; }
  protected get providerSpeechOverlapsReply(): boolean | undefined { return this.providerSpeech?.overlapsReply; }
  protected get playbackReportPending(): boolean { return this.playbackReportTimer !== undefined; }

  protected rejectedProviderInput(itemId: string): boolean { return this.rejectedItems.has(itemId); }

  protected providerInputCleared(): void {
    if (!this.captureGapPending) return;
    this.captureGapPending = false;
    clearTimeout(this.captureGapTimer);
    this.captureGapTimer = undefined;
    this.bufferedAudio = false;
  }

  protected receiveProviderSpeech(event: Extract<RealtimeVoiceEvent, { type: 'speechStarted' | 'speechStopped' }>): void {
    if (!this.serverTurns || this.state !== 'active' || this.speechFocusedCaptureBlocked()) return;
    if (this.captureGapPending || Date.now() < this.captureGapCandidateFenceUntil) {
      this.ignoreProviderInput(event.itemId);
      return;
    }
    if (event.type === 'speechStopped') {
      if (this.providerSpeech?.itemId !== event.itemId || this.providerSpeech.endedAt !== undefined) return;
      this.providerSpeech.endedAt = Date.now();
      this.providerSpeech.audioEndMs = event.audioEndMs;
      clearTimeout(this.providerCommitTimer);
      this.providerCommitTimer = setTimeout(() => {
        this.rejectProviderSpeech('commit_timeout');
        this.deleteProviderInput(event.itemId);
        this.startNextTurn();
      }, PROVIDER_COMMIT_MS);
      return;
    }
    if (this.providerSpeech || this.commitItems.has(event.itemId)) return;
    this.activityAt = Date.now();
    this.bufferedAudio = true;
    this.providerSpeech = {
      itemId: event.itemId, startedAt: this.activityAt, audioStartMs: event.audioStartMs,
      overlapsReply: !!this.activeTurn || Date.now() < this.playbackUntil,
    };
    this.providerCommitTimer = setTimeout(() => {
      this.rejectProviderSpeech('speech_timeout');
      this.clearProviderInputForRecovery();
      this.startNextTurn();
    }, MAX_SPEECH_CANDIDATE_MS);
    if (!this.speechPropertyIntakeActive()) this.send({ type: 'speech_candidate' });
  }

  protected acceptProviderCommit(itemId: string): PendingCommit | undefined {
    const speech = this.providerSpeech;
    if (speech?.itemId !== itemId) return;
    if (speech.endedAt === undefined) {
      this.rejectProviderSpeech('speech_end_missing');
      this.deleteProviderInput(itemId);
      return;
    }
    const providerSpeechMs = speech.audioStartMs === undefined || speech.audioEndMs === undefined
      ? undefined : Math.max(0, speech.audioEndMs - speech.audioStartMs);
    if (providerSpeechMs !== undefined && providerSpeechMs < MIN_PROVIDER_SPEECH_MS) {
      this.rejectProviderSpeech('too_short', providerSpeechMs);
      this.deleteProviderInput(itemId);
      return;
    }
    this.providerSpeech = undefined;
    clearTimeout(this.providerCommitTimer);
    this.providerCommitTimer = undefined;
    this.bufferedAudio = false;
    if (this.committedTurns >= MAX_TURNS || this.commitAttempts >= MAX_COMMIT_ATTEMPTS) {
      this.fail('This voice session has reached its turn limit. End it to start a new one.');
      return;
    }
    const outstanding = this.queuedTurns.length + this.detachedToolWork.size + (this.activeTurn ? 1 : 0);
    if (outstanding >= MAX_PENDING_COMMITS) {
      this.fail('Please wait for the current voice tasks to finish.');
      return;
    }
    this.committedTurns += 1;
    return {
      id: itemId, startedAt: speech.startedAt, speechEndedAt: speech.endedAt, providerSpeechMs,
      index: ++this.commitAttempts, acknowledged: Promise.resolve(), acknowledge() {},
    };
  }

  protected confirmProviderSpeech(): void {
    if (this.speechPropertyIntakeActive() || this.state !== 'active') return;
    this.confirmProviderInterruption();
  }

  protected confirmScopedProviderSpeech(): void {
    if (this.state === 'active') this.confirmProviderInterruption();
  }

  private confirmProviderInterruption(): void {
    this.speechClearAddressReview();
    clearTimeout(this.playbackReportTimer);
    this.playbackReportTimer = setTimeout(() => this.receivePlaybackReport(), 1_500);
    this.send({ type: 'speech_started' });
    this.send({ type: 'speech_stopped' });
    this.speechInterrupt();
  }

  protected ignoreProviderInput(itemId: string): void {
    this.commitItems.add(itemId);
    this.rejectedItems.add(itemId);
  }

  protected deleteRejectedProviderInput(itemId: string): void {
    if (this.rejectedItems.has(itemId)) this.deleteProviderInput(itemId);
  }

  protected captureGap(): void {
    if (!this.serverTurns || this.state !== 'active' || !this.provider || this.speechFocusedCaptureBlocked()) return;
    this.rejectProviderSpeech('capture_gap');
    this.clearProviderInputForRecovery();
  }

  private clearProviderInputForRecovery(): void {
    if (!this.provider) return;
    this.captureGapPending = true;
    this.captureGapCandidateFenceUntil = Date.now() + 500;
    const eventId = crypto.randomUUID();
    this.ignoredProviderErrors.add(eventId);
    this.provider.send(JSON.stringify({ type: 'input_audio_buffer.clear', event_id: eventId }));
    clearTimeout(this.captureGapTimer);
    this.captureGapTimer = setTimeout(() => {
      this.captureGapPending = false;
      this.captureGapTimer = undefined;
    }, 1_500);
  }

  protected receivePlaybackReport(playedMs = 0, segment?: string): void {
    if (!this.playbackReportTimer) return;
    clearTimeout(this.playbackReportTimer);
    this.playbackReportTimer = undefined;
    this.truncatePlayback(this.takePlayback(segment, !segment), playedMs);
    this.startNextTurn();
  }

  protected takePlayback(segment: string | undefined, beforePlayback: boolean): Playback[] {
    const index = segment ? this.playbackSegments.findIndex(playback => playback.segment === segment)
      : beforePlayback ? -1 : this.playbackSegments.length - 1;
    const affected = index < 0 ? [] : this.playbackSegments.splice(index);
    this.playbackSegments.length = 0;
    this.playbackUntil = 0;
    return affected;
  }

  protected truncatePlayback(affected: Playback[], playedMs: number): void {
    for (const [offset, playback] of affected.entries()) {
      const audioEndMs = offset === 0 ? playedMs : 0;
      if (audioEndMs >= Math.floor(playback.bytes / 48)) continue;
      const eventId = crypto.randomUUID();
      this.ignoredProviderErrors.add(eventId);
      this.provider?.send(JSON.stringify({
        type: 'conversation.item.truncate', item_id: playback.itemId, content_index: playback.contentIndex,
        audio_end_ms: audioEndMs, event_id: eventId,
      }));
    }
  }

  protected override clearProviderSpeech(): void {
    this.providerSpeech = undefined;
    clearTimeout(this.providerCommitTimer);
    this.providerCommitTimer = undefined;
    clearTimeout(this.playbackReportTimer);
    this.playbackReportTimer = undefined;
    clearTimeout(this.captureGapTimer);
    this.captureGapTimer = undefined;
    this.captureGapPending = false;
    this.captureGapCandidateFenceUntil = 0;
  }

  private get rejectedItems(): Set<string> {
    this.rejectedInputItems ??= new Set();
    return this.rejectedInputItems;
  }

  private rejectProviderSpeech(reason: 'too_short' | 'speech_timeout' | 'speech_end_missing' | 'commit_timeout' | 'capture_gap', providerSpeechMs?: number): void {
    const itemId = this.providerSpeech?.itemId;
    if (itemId) {
      this.ignoreProviderInput(itemId);
      this.speechDropEvidence(itemId);
    }
    this.providerSpeech = undefined;
    clearTimeout(this.providerCommitTimer);
    this.providerCommitTimer = undefined;
    this.bufferedAudio = false;
    if (this.state === 'active') this.send({ type: 'speech_rejected' });
    console.info('live_voice_turn_admission', {
      callId: this.voiceId, outcome: 'rejected', reason, providerSpeechMs: providerSpeechMs ?? null,
    });
  }

  private deleteProviderInput(itemId: string): void {
    if (!this.provider) return;
    const eventId = crypto.randomUUID();
    this.ignoredProviderErrors.add(eventId);
    this.provider.send(JSON.stringify({ type: 'conversation.item.delete', event_id: eventId, item_id: itemId }));
  }
}
