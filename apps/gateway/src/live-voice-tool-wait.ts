import type { ActiveTurn, TurnOutcome } from './live-voice-protocol.js';

export const VOICE_HOLD_DELAY_MS = 3_000;
export const VOICE_BACKGROUND_DELAY_MS = 20_000;

/** Only an accepted, foreground workspace lookup can request hold audio. */
export class LiveVoiceToolWait {
  private readonly startTimer: ReturnType<typeof setTimeout>;
  private readonly backgroundTimer: ReturnType<typeof setTimeout>;
  private playing = false;

  constructor(private readonly sound: (playing: boolean) => void, background: () => void) {
    this.startTimer = setTimeout(() => {
      this.playing = true;
      this.sound(true);
    }, VOICE_HOLD_DELAY_MS);
    this.backgroundTimer = setTimeout(background, VOICE_BACKGROUND_DELAY_MS);
  }

  stop(): void {
    clearTimeout(this.startTimer);
    clearTimeout(this.backgroundTimer);
    if (!this.playing) return;
    this.playing = false;
    this.sound(false);
  }

  get playingHold(): boolean { return this.playing; }
}

export function logLiveVoiceTurn(turn: ActiveTurn, outcome: TurnOutcome, callId: string): void {
  const toolMs = turn.toolStartedAt === undefined || turn.toolFinishedAt === undefined ? null : turn.toolFinishedAt - turn.toolStartedAt;
  const usefulAudioAt = turn.answerAudioAt ?? turn.firstAudioAt;
  console.info('live_voice_turn_timing', {
    callId, turn: turn.index, outcome, route: turn.toolRoute ?? 'speech',
    commitAcknowledgedMs: turn.acceptedAt - turn.startedAt,
    speechEndToCommitMs: turn.speechEndedAt === undefined ? null : Math.max(0, turn.acceptedAt - turn.speechEndedAt),
    speechEndToUsefulAudioMs: turn.speechEndedAt === undefined || usefulAudioAt === undefined
      ? null : Math.max(0, usefulAudioAt - turn.speechEndedAt),
    propertyConfirmed: turn.propertyConfirmed ?? false,
    responseRequestMs: turn.responseStartedAt === undefined ? null : turn.responseStartedAt - turn.acceptedAt,
    responseAcknowledgementMs: turn.responseStartedAt === undefined || turn.responseAcknowledgedAt === undefined
      ? null : turn.responseAcknowledgedAt - turn.responseStartedAt,
    firstAudioMs: turn.firstAudioAt === undefined ? null : turn.firstAudioAt - turn.startedAt,
    workspaceMs: turn.toolRoute === 'workspace' ? toolMs : null,
    historyMs: turn.toolRoute === 'history' ? toolMs : null,
    navigationMs: turn.toolRoute === 'navigation' ? toolMs : null,
    workspaceSucceeded: turn.toolSucceeded ?? null,
    answerAudioMs: turn.answerAudioAt === undefined ? null : turn.answerAudioAt - turn.startedAt,
    totalMs: Date.now() - turn.startedAt,
  });
}

export function logBackgroundWorkspaceResult(turn: ActiveTurn, finishedAt: number, callId: string): void {
  console.info('live_voice_turn_timing', {
    callId, turn: turn.index, route: 'workspace', outcome: 'background-completed',
    workspaceMs: finishedAt - (turn.toolStartedAt ?? finishedAt), workspaceSucceeded: turn.toolSucceeded,
  });
}
