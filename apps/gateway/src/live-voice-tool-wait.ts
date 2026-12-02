import type { ActiveTurn, ClientEvent, TurnOutcome } from './live-voice-protocol.js';

export const VOICE_HOLD_DELAY_MS = 3_000;
export const VOICE_QUERY_TIMEOUT_MS = 12_000;

export class LiveVoicePlaybackTelemetry {
  private readonly sent = new Map<string, { at: number; turn?: number; speechEndedAt?: number; continuation?: boolean }>();

  record(segment: string, turn: Pick<ActiveTurn, 'index' | 'speechEndedAt' | 'continuation'> | undefined): void {
    if (this.sent.size >= 16) this.sent.delete(this.sent.keys().next().value!);
    this.sent.set(segment, { at: Date.now(), turn: turn?.index, speechEndedAt: turn?.speechEndedAt, continuation: turn?.continuation });
  }

  report(callId: string, release: string | undefined, event: Extract<ClientEvent, { type: 'playback_rendered' }>): void {
    const sent = this.sent.get(event.playbackSegment);
    if (!sent) return;
    this.sent.delete(event.playbackSegment);
    const now = Date.now();
    if (now - sent.at > 30_000) return;
    console.info('live_voice_playback_rendered', {
      callId, release, turn: sent.turn ?? null, continuation: sent.continuation ?? false,
      route: event.route, clientRenderDelayMs: event.renderDelayMs,
      gatewayPcmToRenderAckMs: now - sent.at,
      speechEndToRenderAckMs: sent.speechEndedAt === undefined ? null : now - sent.speechEndedAt,
    });
  }
}

export function interruptibleVoiceQuery<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    const abort = () => resolve(undefined);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void work.then(value => {
      signal.removeEventListener('abort', abort);
      resolve(value);
    }, (error: unknown) => {
      signal.removeEventListener('abort', abort);
      reject(error instanceof Error ? error : new Error('Workspace lookup failed'));
    });
  });
}

/** Hold audio and a deadline for a foreground workspace lookup. */
export class LiveVoiceToolWait {
  private readonly startTimer: ReturnType<typeof setTimeout>;
  private readonly deadline: ReturnType<typeof setTimeout>;
  private playing = false;

  constructor(private readonly sound: (playing: boolean) => void, expire: () => void) {
    this.startTimer = setTimeout(() => {
      this.playing = true;
      this.sound(true);
    }, VOICE_HOLD_DELAY_MS);
    this.deadline = setTimeout(expire, VOICE_QUERY_TIMEOUT_MS);
  }

  stop(): void {
    clearTimeout(this.startTimer);
    clearTimeout(this.deadline);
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
    providerSpeechMs: turn.providerSpeechMs ?? null,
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
    workspaceOutcome: turn.toolRoute !== 'workspace' || turn.toolSucceeded === undefined ? null
      : turn.toolSucceeded ? (turn.workAccepted ? 'accepted' : 'answered') : 'failed',
    answerAudioMs: turn.answerAudioAt === undefined ? null : turn.answerAudioAt - turn.startedAt,
    totalMs: Date.now() - turn.startedAt,
  });
}

export function logDetachedWorkAdmission(turn: ActiveTurn, finishedAt: number, callId: string): void {
  console.info('live_voice_turn_timing', {
    callId, turn: turn.index, route: 'workspace', outcome: 'detached-admission',
    workspaceMs: finishedAt - (turn.toolStartedAt ?? finishedAt), workspaceSucceeded: turn.toolSucceeded,
    workspaceOutcome: turn.workAccepted ? 'accepted' : turn.toolSucceeded ? 'answered' : 'failed',
  });
}
