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

export function logLiveVoiceTurn(turn: ActiveTurn, outcome: TurnOutcome): void {
  const toolMs = turn.toolStartedAt === undefined || turn.toolFinishedAt === undefined ? null : turn.toolFinishedAt - turn.toolStartedAt;
  console.info('live_voice_turn_timing', {
    turn: turn.index, outcome, route: turn.toolRoute ?? 'speech',
    commitAcknowledgedMs: turn.acceptedAt - turn.startedAt,
    firstAudioMs: turn.firstAudioAt === undefined ? null : turn.firstAudioAt - turn.startedAt,
    workspaceMs: turn.toolRoute === 'workspace' ? toolMs : null,
    historyMs: turn.toolRoute === 'history' ? toolMs : null,
    navigationMs: turn.toolRoute === 'navigation' ? toolMs : null,
    workspaceSucceeded: turn.toolSucceeded ?? null,
    answerAudioMs: turn.answerAudioAt === undefined ? null : turn.answerAudioAt - turn.startedAt,
    totalMs: Date.now() - turn.startedAt,
  });
}

export function logBackgroundWorkspaceResult(turn: ActiveTurn, finishedAt: number): void {
  console.info('live_voice_turn_timing', {
    turn: turn.index, route: 'workspace', outcome: 'background-completed',
    workspaceMs: finishedAt - (turn.toolStartedAt ?? finishedAt), workspaceSucceeded: turn.toolSucceeded,
  });
}
