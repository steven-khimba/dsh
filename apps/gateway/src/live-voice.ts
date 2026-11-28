import { z } from 'zod';
import { liveVoiceWorkflow, liveVoiceWorkflows } from '@dsh-office/hosted-office/live-voice-workflows';
import { ANSWER_VALUATION_VOICE_TOOL, CHAT_HISTORY_VOICE_TOOL, greetingResponse, HANG_UP_VOICE_TOOL, NAVIGATION_VOICE_TOOL, parseRealtimeVoiceEvent, REALTIME_VOICE_URL, sendRealtimeToolOutput, sessionUpdate, START_VALUATION_VOICE_TOOL, WORKSPACE_STATUS_VOICE_TOOL, WORKSPACE_VOICE_TOOL, valuationVoiceTools, type RealtimeVoiceEvent, type RealtimeVoiceOutput } from './live-voice-realtime.js';
import { configureVoiceProvider, openProviderSocket, providerFailureCode, voiceStartup } from './live-voice-startup.js';
import { MAX_ACTIVE_MS, MAX_DRAIN_MS, IDLE_MS, AUTHORITY_MS, MAX_TURNS, MAX_COMMIT_ATTEMPTS, MAX_PENDING_COMMITS, MAX_SPEECH_BYTES, MAX_GREETING_BYTES, MAX_CONTEXT_ITEMS, MAX_PLAYBACK_SEGMENTS, PROVIDER_COMMIT_MS, PROVIDER_RESPONSE_IDLE_MS, PROVIDER_RESPONSE_MAX_MS, PROVIDER_WATCHDOG_REFRESH_MS, WORKSPACE_AUDIO_REPLY_CHARS, TRANSCRIPT_GRACE_MS, MAX_HANG_UP_PLAYBACK_MS, buildAddressChoiceTurn, encodeAudio, makeAddressReview, parseLiveVoiceClientEvent, validLiveVoiceAudioFrame, type AcceptedTurn, type ActiveGreeting, type ActiveTurn, type AddressChoiceEvent, type ClientEvent, type LiveVoiceConnectionOptions, type LiveVoiceEvent, type PendingCommit, type Playback, type TurnOutcome, type VoiceEndTrigger } from './live-voice-protocol.js';
import { MAX_DAILY_ADMISSIONS } from './live-voice-admission.js';
import { LiveVoiceTranscriptCapture } from './live-voice-transcript-capture.js';
import { LiveVoiceToolWait, logBackgroundWorkspaceResult, logLiveVoiceTurn } from './live-voice-tool-wait.js';
import { HISTORY_SPOKEN_RESULT, LiveVoiceWorkspaceUpdates, normaliseLiveVoiceRuntimeReply, WORKSPACE_SPOKEN_RESULT, type WorkspaceResult } from './live-voice-workspace-updates.js';
import { voiceChatHistoryRequest } from './live-voice-chat-history.js';
import { prepareVoiceValuationIntake, type VoicePropertyLookup } from './live-voice-valuation-job.js';
import { confirmVoiceEircodeAddress, prepareVoiceWorkspaceRequest } from './live-voice-workspace-request.js';

export { liveVoiceEnabled, liveVoiceWorkletResponse, liveVoiceWorkspaceSurface } from './live-voice-surface.js';
export { reserveLiveVoiceAdmission } from './live-voice-admission.js';
export { normaliseLiveVoiceRuntimeReply } from './live-voice-workspace-updates.js';
export { openProviderSocket } from './live-voice-startup.js';
export { parseLiveVoiceClientEvent, validLiveVoiceAudioFrame, type LiveVoiceConnectionOptions, type LiveVoiceRuntime } from './live-voice-protocol.js';

const navigationToolInput = z.object({ workflow: z.enum(liveVoiceWorkflows) }).strict();

/** One private client connection and one persistent, audio-only provider session. */
export class LiveVoiceConnection {
  readonly response: Response;
  private readonly browser: WebSocket;
  readonly voiceId = `voice-${crypto.randomUUID()}`;
  private provider?: WebSocket;
  private providerHandshake?: AbortController;
  private playbackSegments: Playback[] = [];
  private state: 'opening' | 'starting' | 'active' | 'ending' | 'draining' | 'closed' = 'opening';
  private generation = 0;
  private browserOpen = true;
  private serverTurns = false;
  private supportsAddressReview = false;
  private supportsValuationJobs = false;
  private addressReview?: { id: string; turnId: string };
  private providerSpeech?: { itemId: string; startedAt: number };
  private playbackReportTimer?: ReturnType<typeof setTimeout>;
  private providerCommitTimer?: ReturnType<typeof setTimeout>;
  private bufferedAudio = false;
  private committedAudioBytes = 0;
  private committedTurns = 0;
  private commitAttempts = 0;
  private pendingCommits: PendingCommit[] = [];
  private commitItems = new Set<string>();
  private ignoredProviderErrors = new Set<string>();
  private activeTurn?: ActiveTurn;
  private lastCheckedProperty?: VoicePropertyLookup;
  private greeting?: ActiveGreeting;
  private queuedTurns: AcceptedTurn[] = [];
  private contextTurns: string[][] = [];
  private detachedToolWork = new Map<string, Promise<void>>();
  private workspaceUpdates?: LiveVoiceWorkspaceUpdates;
  private gracefulEnding = false;
  private finalising?: Promise<void>;
  private transcript?: LiveVoiceTranscriptCapture;
  private transcriptEndReason?: VoiceEndTrigger | 'stopped';
  private assistantHangUp?: ReturnType<typeof setTimeout>;
  private playbackUntil = 0;
  private activityAt = Date.now();
  private readonly openedAt = Date.now();
  private startedAt = Date.now();
  private authorityTimer?: ReturnType<typeof setInterval>;
  private idleTimer?: ReturnType<typeof setInterval>;
  private maximumTimer?: ReturnType<typeof setTimeout>;
  constructor(private readonly options: LiveVoiceConnectionOptions) {
    const pair = new WebSocketPair();
    const client = pair[0];
    this.browser = pair[1];
    this.browser.binaryType = 'arraybuffer';
    this.browser.accept();
    this.browser.addEventListener('message', event => { void this.receive(event).catch(() => this.abort('Live voice could not continue.')); });
    this.browser.addEventListener('close', event => this.clientDisconnected('close', event.code));
    this.browser.addEventListener('error', () => this.clientDisconnected('error'));
    this.authorityTimer = setInterval(() => { void this.checkAuthority().catch(() => undefined); }, AUTHORITY_MS);
    this.idleTimer = setInterval(() => this.checkIdle(), 5_000);
    this.maximumTimer = setTimeout(() => this.finish('time_limit'), MAX_ACTIVE_MS);
    this.response = new Response(null, { status: 101, webSocket: client, headers: options.responseHeaders });
  }

  valuationActivity(conversationId: string): void {
    this.workspaceUpdates?.valuationActivity(conversationId);
  }

  private send(event: LiveVoiceEvent): void {
    if (this.state === 'closed' || !this.browserOpen) return;
    try { this.browser.send(JSON.stringify(event)); }
    catch { this.clientDisconnected('send_failed'); }
  }
  private get updates(): LiveVoiceWorkspaceUpdates {
    const { progress, valuationStatus, answerValuation } = this.options.runtime;
    this.workspaceUpdates ??= new LiveVoiceWorkspaceUpdates({
      ...(progress ? { progress: turnId => progress({ voiceId: this.voiceId, turnId }) } : {}),
      ...(valuationStatus ? { valuationStatus: conversationId => valuationStatus({ voiceId: this.voiceId, conversationId }) } : {}),
      ...(answerValuation ? { answerValuation: input => answerValuation({ voiceId: this.voiceId, ...input }) } : {}),
      publishValuation: valuationJob => { if (this.state === 'active') this.send({ type: 'valuation_job', valuationJob }); },
      pending: workspacePending => { if (this.state === 'active') this.send({ type: 'working', workspacePending, activitySound: false }); },
      canSpeak: id => this.state === 'active' && !!this.provider && !this.greeting && !this.assistantHangUp
        && !this.bufferedAudio && !this.playbackReportTimer && !this.pendingCommits.length && !this.queuedTurns.length
        && Date.now() >= Math.max(this.playbackUntil, this.activityAt + 700)
        && (!this.activeTurn || (this.activeTurn.id === id && !this.activeTurn.responseCommandId
          && !this.activeTurn.workspaceWait?.playingHold)),
      send: event => this.provider?.send(JSON.stringify(event)),
      cancel: id => this.cancelResponse(id),
      pcm: (id, event) => { if (this.state === 'active') this.sendPcm(id, event); },
      traceStart: (id, turn) => this.transcript?.response(id, turn),
      traceEnd: (id, complete) => {
        this.transcript?.completeResponse(id, complete);
        if (this.state === 'active' && !this.activeTurn?.responseCommandId && !this.providerSpeech) this.send({ type: 'idle' });
      },
    });
    return this.workspaceUpdates;
  }

  private logSocket(side: 'client' | 'provider' | 'gateway', event: string, code?: number, phase = this.greeting ? 'greeting' : this.state): void {
    console.info('live_voice_socket_status', {
      client: this.options.nativeGreeting ? 'ios' : 'web', side, event,
      phase,
      elapsedMs: Date.now() - this.openedAt,
      ...(code === undefined ? {} : { code }),
    });
  }

  private clientDisconnected(event: 'close' | 'error' | 'send_failed', code?: number, finish = true): void {
    if (!this.browserOpen) return;
    this.logSocket('client', event, code);
    this.browserOpen = false;
    if (finish) this.finish('client_disconnected');
  }

  private async checkAuthority(): Promise<void> {
    if (this.state === 'closed') return;
    try {
      if (!await this.options.authorised()) await this.close(true, 'Your workspace session ended.');
    } catch { await this.close(true, 'Workspace access could not be verified.'); }
  }

  private checkIdle(): void {
    if (this.state !== 'active' || this.greeting || this.activeTurn || this.pendingCommits.length
      || this.queuedTurns.length || this.detachedToolWork.size || this.workspaceUpdates?.hasActiveValuation) return;
    if (Date.now() - Math.max(this.activityAt, this.playbackUntil) >= IDLE_MS) this.finish('idle_limit');
  }

  private async receive(event: MessageEvent): Promise<void> {
    if (this.state === 'closed') return;
    if (typeof event.data === 'string' || !this.serverTurns) this.activityAt = Date.now();
    if (typeof event.data !== 'string') {
      if (this.greeting) return;
      if (this.state !== 'active' || !validLiveVoiceAudioFrame(event.data) || !this.provider) {
        if (this.state === 'active') this.fail('Use 24 kHz mono PCM audio.');
        return;
      }
      this.committedAudioBytes += event.data.byteLength;
      if (this.committedAudioBytes > 24_000 * 2 * 60 * 10) return this.finish('audio_limit');
      if (!this.serverTurns) {
        this.bufferedAudio = true;
        this.workspaceUpdates?.pauseAnnouncement();
      }
      this.provider.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: encodeAudio(event.data) }));
      return;
    }
    const input = parseLiveVoiceClientEvent(event.data);
    if (!input) return this.fail('The live voice command was invalid.');
    if (this.state === 'ending' || this.state === 'draining') {
      if (input.type === 'stop') return this.stop();
      return;
    }
    if (input.type === 'start') return this.start(input);
    if (input.type === 'address_choice') return this.chooseAddress(input);
    if (input.type === 'valuation_answer') {
      const { conversationId, batchId, answers } = input;
      const result = await this.updates.submitValuationAnswers({ conversationId, batchId, answers });
      if (this.state === 'active') this.send({ type: 'valuation_answer_result', conversationId, batchId, ...result });
      return;
    }
    if (input.type === 'interrupt') {
      if (this.serverTurns) this.receivePlaybackReport(input.playedMs, input.playbackSegment);
      else if (!this.greeting) this.interrupt(input.playedMs, input.beforePlayback, input.playbackSegment);
      return;
    }
    if (input.type === 'stop') return this.stop();
    if (input.type === 'end') return this.finish('client_end');
    if (input.type === 'commit' && !this.serverTurns) return this.commit();
  }

  private async start(input: Extract<ClientEvent, { type: 'start' }>): Promise<void> {
    if (this.state !== 'opening') return this.fail('Live voice is already active.');
    if (input.transcription && !this.options.transcript) return this.close(false, 'Saved call transcripts are unavailable. Please reopen live voice.');
    this.state = 'starting';
    this.serverTurns = input.serverTurns === true && this.options.nativeGreeting === true;
    this.supportsAddressReview = input.addressReview === true && this.options.nativeGreeting === true;
    this.supportsValuationJobs = input.valuationJobs === true && this.options.nativeGreeting === true
      && typeof this.options.runtime.startValuation === 'function' && typeof this.options.runtime.valuationStatus === 'function';
    const generation = ++this.generation;
    const client = this.options.nativeGreeting ? 'ios' : 'web';
    const authorised = () => voiceStartup('scope', client, this.options.authorised);
    const initiallyAuthorised = await authorised();
    if (generation !== this.generation || this.state !== 'starting') return this.close(false);
    if (!initiallyAuthorised) return this.close(true, 'Your workspace session ended.');
    const result = await voiceStartup('workspace', client, () => this.options.runtime.start({
      voiceId: this.voiceId, workspaceId: input.workspaceId, organisationId: input.organisationId,
      ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
    }));
    if (result === 'daily-limit') {
      if (generation === this.generation && this.state === 'starting') {
        await this.close(false, `Daily live voice limit reached (${MAX_DAILY_ADMISSIONS} starts). Resets at midnight UTC.`);
      }
      return;
    }
    const runtimeAuthorised = await authorised();
    if (generation !== this.generation || this.state !== 'starting' || !runtimeAuthorised) {
      await this.options.runtime.stop({ voiceId: this.voiceId }).catch(() => undefined);
      return this.close(false);
    }
    if (input.transcription && this.options.transcript) {
      this.transcript = new LiveVoiceTranscriptCapture(this.options.transcript(this.voiceId));
    }
    const apiKey = this.options.env.LIVE_VOICE_OPENAI_API_KEY!;
    const handshake = new AbortController();
    this.providerHandshake = handshake;
    const provider = await voiceStartup('provider_upgrade', client, () => openProviderSocket(REALTIME_VOICE_URL, apiKey, handshake.signal))
      .finally(() => { this.providerHandshake = undefined; });
    if (generation !== this.generation || this.state !== 'starting') {
      provider.close(1000, 'Stale');
      return;
    }
    this.provider = provider;
    const [, readyAuthorised] = await Promise.all([
      voiceStartup('provider_configure', client, () => this.configureProvider(provider)), authorised(),
    ]);
    if (generation !== this.generation || this.state !== 'starting' || !readyAuthorised || provider.readyState !== WebSocket.OPEN) {
      provider.close(1000, 'Stale');
      await this.options.runtime.stop({ voiceId: this.voiceId }).catch(() => undefined);
      return this.close(false);
    }
    provider.addEventListener('message', event => {
      try { this.receiveProvider(event.data); }
      catch { this.providerDisconnected(provider); }
    });
    provider.addEventListener('close', event => this.providerSocketEnded(provider, 'close', event.code));
    provider.addEventListener('error', () => this.providerSocketEnded(provider, 'error'));
    this.state = 'active';
    this.startedAt = Date.now();
    this.activityAt = this.startedAt;
    if (this.maximumTimer) clearTimeout(this.maximumTimer);
    this.maximumTimer = setTimeout(() => this.finish('time_limit'), MAX_ACTIVE_MS);
    this.logSocket('provider', 'ready');
    this.send({ type: 'ready', playbackTiming: true, ...(this.serverTurns ? { serverTurns: true } : {}) });
    if (this.state === 'active' && input.greet && this.options.nativeGreeting) this.startGreeting(provider);
  }

  private startGreeting(provider: WebSocket): void {
    const commandId = crypto.randomUUID();
    const timer = setTimeout(() => this.failGreeting('timeout'), PROVIDER_RESPONSE_IDLE_MS);
    this.greeting = { commandId, timer, audioBytes: 0, startedAt: Date.now() };
    try { provider.send(JSON.stringify(greetingResponse(commandId))); }
    catch { this.failGreeting('send_failed'); }
  }

  private logGreeting(outcome: 'first_audio' | 'completed' | 'failed', code?: string): void {
    const greeting = this.greeting;
    if (!greeting) return;
    const attributes = {
      outcome, elapsedMs: Date.now() - greeting.startedAt,
      ...(greeting.firstAudioAt === undefined ? {} : { firstAudioMs: greeting.firstAudioAt - greeting.startedAt }),
      ...(code === undefined ? {} : { code }),
    };
    if (outcome === 'failed') console.warn('live_voice_greeting_status', attributes);
    else console.info('live_voice_greeting_status', attributes);
  }

  private failGreeting(code: string): void {
    this.logGreeting('failed', code);
    this.abort('Reagent could not answer the call. Please try again.').catch(() => undefined);
  }

  private receiveGreeting(greeting: ActiveGreeting, event: RealtimeVoiceEvent): void {
    if (event.type === 'responseCreated' && event.turnKey === greeting.commandId && !greeting.responseId) {
      greeting.responseId = event.responseId;
      this.transcript?.response(event.responseId, 0);
    }
    if (event.type === 'error') return this.failGreeting(providerFailureCode(event.code));
    if ((event.type !== 'pcm' && event.type !== 'done') || event.responseId !== greeting.responseId) return;
    if (event.type === 'pcm') {
      greeting.audioBytes += event.bytes.byteLength;
      if (greeting.audioBytes > MAX_GREETING_BYTES) return this.failGreeting('audio_limit');
      this.transcript?.expect('assistant', event.itemId, event.contentIndex, 0, event.responseId);
      if (this.state === 'active' && this.sendPcm(greeting.commandId, event) && greeting.firstAudioAt === undefined) {
        greeting.firstAudioAt = Date.now();
        this.logGreeting('first_audio');
      }
      return;
    }
    this.transcript?.completeResponse(event.responseId, event.status === 'completed' && !event.invalidOutput);
    if (event.status !== 'completed') return this.failGreeting(event.status);
    if (event.invalidOutput || !event.items.length || event.items.some(item => item.kind !== 'audio')) {
      return this.failGreeting('invalid_output');
    }
    if (greeting.firstAudioAt === undefined) return this.failGreeting('no_audio');
    this.logGreeting('completed');
    this.clearGreeting();
    if (this.state === 'active') this.send({ type: 'idle' });
  }

  private clearGreeting(): void {
    if (!this.greeting) return;
    clearTimeout(this.greeting.timer);
    this.greeting = undefined;
    this.playbackSegments.length = 0;
  }

  private configureProvider(socket: WebSocket): Promise<void> {
    return configureVoiceProvider(socket, sessionUpdate({
      transcription: Boolean(this.transcript), serverTurns: this.serverTurns, valuationJobs: this.supportsValuationJobs,
      chatHistory: Boolean(this.options.runtime.chatHistory),
    }), (event, code) => {
      if (this.provider === socket) this.logSocket('provider', event, code, 'configure');
    });
  }

  private commit(): void {
    if (this.state !== 'active' || this.greeting || !this.provider || !this.bufferedAudio) return;
    this.bufferedAudio = false;
    if (this.committedTurns >= MAX_TURNS || this.commitAttempts >= MAX_COMMIT_ATTEMPTS) {
      this.provider.send(JSON.stringify({ type: 'input_audio_buffer.clear' }));
      this.fail('This voice session has reached its turn limit. End it to start a new one.');
      return;
    }
    const outstanding = this.pendingCommits.length + this.queuedTurns.length + this.detachedToolWork.size + (this.activeTurn ? 1 : 0);
    if (outstanding >= MAX_PENDING_COMMITS) {
      this.provider.send(JSON.stringify({ type: 'input_audio_buffer.clear' }));
      this.fail('Please wait for the current voice tasks to finish.');
      return;
    }
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      if (this.provider && this.pendingCommits.some(commit => commit.id === id)) {
        console.warn('live_voice_provider_status', { phase: 'commit', code: 'timeout' });
        this.providerDisconnected(this.provider, 'timed-out');
      }
    }, PROVIDER_COMMIT_MS);
    let acknowledge = () => {};
    const acknowledged = new Promise<void>(resolve => { acknowledge = resolve; });
    const commit: PendingCommit = {
      id, startedAt: Date.now(), index: ++this.commitAttempts, acknowledged,
      acknowledge() { clearTimeout(timer); acknowledge(); },
    };
    this.committedTurns += 1;
    this.pendingCommits.push(commit);
    this.provider.send(JSON.stringify({ type: 'input_audio_buffer.commit', event_id: commit.id }));
  }

  private receiveProvider(data: unknown): void {
    if (!this.canRunTurn() || !this.provider) return;
    const event = parseRealtimeVoiceEvent(data);
    if (!event || event.type === 'ready') return;
    if (event.type === 'inputTranscript' || event.type === 'outputTranscript') {
      const assistant = event.type === 'outputTranscript';
      this.transcript?.record({
        speaker: assistant ? 'assistant' : 'user', itemId: event.itemId, part: event.contentIndex,
        ...(assistant ? { responseId: event.responseId } : {}), text: event.text,
        phase: event.status === 'completed' ? 'complete' : event.status,
      });
      return;
    }
    if (this.greeting) return this.receiveGreeting(this.greeting, event);
    if (this.workspaceUpdates?.receive(event)) return;
    if (event.type === 'error') return this.providerError(event);
    if (event.type === 'speechStarted' || event.type === 'speechStopped') {
      this.receiveProviderSpeech(event.type, event.itemId);
      return;
    }
    if (event.type === 'committed') {
      if (this.commitItems.has(event.itemId)) return;
      const commit = this.serverTurns ? this.acceptProviderCommit(event.itemId) : this.pendingCommits.shift();
      if (!commit) return;
      commit.acknowledge();
      return this.acceptTurn(commit, event.itemId);
    }
    const turn = this.activeTurn;
    if (!turn) return;
    if (event.type === 'responseCreated') {
      if (!turn.responseId && turn.responseCommandId
        && (event.turnKey === undefined || event.turnKey === turn.responseCommandId)) {
        turn.responseId = event.responseId;
        this.transcript?.response(event.responseId, turn.index);
        this.armResponseWatchdog(turn);
        if (turn.interrupted) this.cancelResponse(turn.responseId);
      }
      return;
    }
    if (event.responseId !== turn.responseId) return;
    if (event.type === 'pcm') return this.forwardAudio(turn, event);
    this.responseDone(turn, event);
  }

  private canRunTurn(): boolean {
    return this.state === 'active' || (this.state === 'ending' && this.gracefulEnding);
  }

  private receiveProviderSpeech(phase: 'speechStarted' | 'speechStopped', itemId: string): void {
    if (!this.serverTurns || this.state !== 'active') return;
    if (phase === 'speechStopped') {
      if (this.providerSpeech?.itemId !== itemId || this.providerCommitTimer) return;
      this.providerCommitTimer = setTimeout(() => {
        if (this.provider) this.providerDisconnected(this.provider, 'timed-out');
      }, PROVIDER_COMMIT_MS);
      this.send({ type: 'speech_stopped' });
      return;
    }
    if (this.providerSpeech?.itemId === itemId || this.commitItems.has(itemId)) return;
    this.clearAddressReview();
    this.activityAt = Date.now();
    this.bufferedAudio = true;
    this.providerSpeech = { itemId, startedAt: this.activityAt };
    clearTimeout(this.playbackReportTimer);
    // Let the client measure what actually played before starting the next reply.
    this.playbackReportTimer = setTimeout(() => this.receivePlaybackReport(), 1_500);
    this.send({ type: 'speech_started' });
    this.interrupt(0, true, undefined, true);
  }

  private acceptProviderCommit(itemId: string): PendingCommit | undefined {
    const speech = this.providerSpeech;
    if (speech?.itemId !== itemId) return;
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
    return { id: itemId, startedAt: speech.startedAt, index: ++this.commitAttempts, acknowledged: Promise.resolve(), acknowledge() {} };
  }

  private receivePlaybackReport(playedMs = 0, segment?: string): void {
    if (!this.playbackReportTimer) return;
    clearTimeout(this.playbackReportTimer);
    this.playbackReportTimer = undefined;
    this.truncatePlayback(this.takePlayback(segment, !segment), playedMs);
    this.startNextTurn();
  }

  private acceptTurn(commit: PendingCommit, itemId: string, text?: string): void {
    this.clearAddressReview();
    this.commitItems.add(itemId);
    this.transcript?.expect('user', itemId, 0, commit.index);
    if (text) this.transcript?.record({ speaker: 'user', itemId, part: 0, text, phase: 'complete' });
    this.queuedTurns.push({ ...commit, itemId, acceptedAt: Date.now() });
    this.startNextTurn();
  }

  private chooseAddress(input: AddressChoiceEvent): void {
    if (!this.provider || this.state !== 'active' || this.addressReview?.id !== input.addressReviewId
      || this.bufferedAudio || this.providerSpeech) return;
    if (this.committedTurns >= MAX_TURNS || this.commitAttempts >= MAX_COMMIT_ATTEMPTS) {
      return this.fail('This voice session has reached its turn limit. End it to start a new one.');
    }
    if (this.pendingCommits.length + this.queuedTurns.length + this.detachedToolWork.size >= MAX_PENDING_COMMITS - (this.activeTurn ? 1 : 0))
      return this.fail('Please wait for the current voice tasks to finish.');
    this.clearAddressReview();
    if (input.addressChoice === 'correct') this.lastCheckedProperty = undefined;
    const { commit, message, transcriptText } = buildAddressChoiceTurn(input.addressChoice, ++this.commitAttempts);
    this.workspaceUpdates?.pauseAnnouncement();
    this.provider.send(JSON.stringify(message));
    this.committedTurns += 1;
    this.acceptTurn(commit, commit.id, transcriptText);
  }

  private clearAddressReview(): void {
    if (!this.addressReview) return;
    this.addressReview = undefined;
    if (this.state === 'active') this.send({ type: 'address_review_closed' });
  }

  private startNextTurn(): void {
    if (!this.canRunTurn() || this.activeTurn || !this.provider || this.assistantHangUp
      || this.playbackReportTimer || this.providerSpeech) return;
    const request = this.queuedTurns.shift();
    if (!request) return;
    this.workspaceUpdates?.pauseAnnouncement();
    let settle = () => {};
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const turn: ActiveTurn = { ...request, settled, settle, audioBytes: 0, items: [request.itemId] };
    this.activeTurn = turn;
    if (turn.interrupted) return this.settleTurn(turn, 'interrupted');
    if (this.state === 'active') this.send({ type: 'thinking' });
    this.createResponse(turn);
  }

  private createResponse(turn: ActiveTurn): void {
    if (!this.provider) return this.settleTurn(turn, 'failed');
    const commandId = crypto.randomUUID();
    turn.responseCommandId = commandId;
    turn.responseId = undefined;
    turn.responseStartedAt = Date.now();
    this.armResponseWatchdog(turn);
    this.provider.send(JSON.stringify({
      type: 'response.create', event_id: commandId,
      response: {
        metadata: { voice_turn: commandId },
        input: [...[...this.contextTurns.flat(), ...turn.items].map(id => ({ type: 'item_reference', id })),
          ...(turn.continuation ? [] : this.workspaceUpdates?.valuationResponseInput() ?? [])],
        ...(turn.addressCorrection ? { tool_choice: 'none', instructions: 'Ask exactly “What’s the correct address or Eircode?”' } : turn.continuation ? {
          tool_choice: 'none',
          instructions: turn.toolRoute === 'history' ? HISTORY_SPOKEN_RESULT : turn.toolRoute === 'navigation'
            ? 'In one short sentence tell the user they can open the screen from the link now. If the tool failed, say so briefly. Do not claim to have navigated or saved anything.'
            : WORKSPACE_SPOKEN_RESULT,
        } : {}),
      },
    }));
  }

  private armResponseWatchdog(turn: ActiveTurn): void {
    const now = Date.now();
    const commandId = turn.responseCommandId;
    const remaining = PROVIDER_RESPONSE_MAX_MS - (now - (turn.responseStartedAt ?? now));
    clearTimeout(turn.responseTimer);
    turn.watchdogRefreshedAt = now;
    turn.responseTimer = setTimeout(() => {
      if (this.activeTurn !== turn || turn.responseCommandId !== commandId) return;
      if (this.provider) this.providerDisconnected(this.provider, 'timed-out');
    }, Math.min(PROVIDER_RESPONSE_IDLE_MS, Math.max(0, remaining)));
  }

  private forwardAudio(turn: ActiveTurn, event: Extract<RealtimeVoiceEvent, { type: 'pcm' }>): void {
    if (Date.now() - (turn.watchdogRefreshedAt ?? 0) >= PROVIDER_WATCHDOG_REFRESH_MS) this.armResponseWatchdog(turn);
    if (turn.interrupted || this.state !== 'active' || !this.browserOpen) return;
    turn.audioBytes += event.bytes.byteLength;
    if (turn.audioBytes > MAX_SPEECH_BYTES) {
      turn.interrupted = true;
      this.cancelResponse(event.responseId);
      this.fail('The spoken reply reached its time limit.');
      return;
    }
    const receivedAt = Date.now();
    turn.firstAudioAt ??= receivedAt;
    if (turn.continuation) turn.answerAudioAt ??= receivedAt;
    this.transcript?.expect('assistant', event.itemId, event.contentIndex, turn.index, event.responseId);
    this.sendPcm(turn.id, event);
  }

  private sendPcm(turnId: string, event: Extract<RealtimeVoiceEvent, { type: 'pcm' }>): boolean {
    if (!this.browserOpen) return false;
    let playback = this.playbackSegments.at(-1);
    if (playback?.itemId !== event.itemId || playback.contentIndex !== event.contentIndex) {
      playback = { segment: crypto.randomUUID(), turnId, itemId: event.itemId, contentIndex: event.contentIndex, bytes: 0 };
      this.playbackSegments.push(playback);
      if (this.playbackSegments.length > MAX_PLAYBACK_SEGMENTS) this.playbackSegments.shift();
      this.send({ type: 'speaking', playbackSegment: playback.segment });
      if (!this.browserOpen) return false;
    }
    playback.bytes += event.bytes.byteLength;
    try {
      this.browser.send(event.bytes);
      this.playbackUntil = Math.max(this.playbackUntil || 0, Date.now()) + event.bytes.byteLength / 48;
      return true;
    }
    catch { this.clientDisconnected('send_failed'); return false; }
  }

  private responseDone(turn: ActiveTurn, event: Extract<RealtimeVoiceEvent, { type: 'done' }>): void {
    this.transcript?.completeResponse(event.responseId, !turn.interrupted && event.status === 'completed' && !event.invalidOutput);
    clearTimeout(turn.responseTimer);
    turn.responseTimer = undefined;
    turn.responseCommandId = undefined;
    turn.responseId = undefined;
    for (const item of event.items) if (item.kind === 'audio') turn.items.push(item.itemId);
    if (turn.interrupted || event.status === 'cancelled') return this.settleTurn(turn, 'interrupted');
    if (event.status !== 'completed' || event.invalidOutput) return this.failTurn(turn);
    const tools = event.items.filter(item => item.kind === 'tool');
    if (!tools.length) {
      const audioAt = turn.continuation ? turn.answerAudioAt : turn.firstAudioAt;
      if (this.state === 'active' && audioAt === undefined) return this.failTurn(turn);
      return this.settleTurn(turn, 'completed');
    }
    const tool = tools[0]!;
    if (turn.continuation || tools.length !== 1) return this.failTurn(turn);
    if (tool.name === HANG_UP_VOICE_TOOL.name) return this.hangUp(turn, tool);
    if (tool.name === WORKSPACE_STATUS_VOICE_TOOL.name) {
      try { z.strictObject({}).parse(JSON.parse(tool.arguments)); }
      catch { return this.failTurn(turn); }
      turn.items.push(tool.itemId);
      sendRealtimeToolOutput(this.provider, turn.items, tool.callId, { ...this.updates.status(), scope: 'current_call', notificationDelivery: 'unavailable' });
      turn.continuation = true;
      return this.createResponse(turn);
    }
    const history = tool.name === CHAT_HISTORY_VOICE_TOOL.name && this.options.runtime.chatHistory;
    if (!history && tool.name !== WORKSPACE_VOICE_TOOL.name && tool.name !== NAVIGATION_VOICE_TOOL.name
      && !(this.supportsValuationJobs && valuationVoiceTools.some(candidate => candidate.name === tool.name))) {
      return this.failTurn(turn);
    }
    if (history) turn.historyContextStart = turn.items.length;
    turn.items.push(tool.itemId);
    turn.toolPending = true;
    turn.toolCallId = tool.callId;
    turn.toolRoute = history ? 'history' : tool.name === NAVIGATION_VOICE_TOOL.name ? 'navigation' : 'workspace';
    turn.toolStartedAt = Date.now();
    if (this.state === 'active') {
      if (turn.toolRoute === 'workspace' && turn.firstAudioAt !== undefined) this.send({ type: 'idle' });
      this.send({ type: 'thinking' });
    }
    const work = this.finishVoiceTool(turn, tool).catch(() => {
      if (this.activeTurn === turn) this.failTurn(turn);
    });
    turn.toolWork = work;
    const clearDetachedWork = () => { this.detachedToolWork.delete(turn.id); };
    void work.then(clearDetachedWork, clearDetachedWork);
  }

  private hangUp(turn: ActiveTurn, tool: Extract<RealtimeVoiceOutput, { kind: 'tool' }>): void {
    try { z.strictObject({}).parse(JSON.parse(tool.arguments)); }
    catch { return this.failTurn(turn); }
    sendRealtimeToolOutput(this.provider, turn.items, tool.callId, { status: 'ending' });
    if (this.state === 'active') {
      const delay = Math.min(MAX_HANG_UP_PLAYBACK_MS, Math.max(0, (this.playbackUntil || 0) - Date.now() + 150));
      this.assistantHangUp = setTimeout(() => this.finish('assistant_hang_up'), delay);
    }
    this.settleTurn(turn, 'completed');
  }

  private canDeliverTool(turn: ActiveTurn): boolean {
    return this.canRunTurn() && (this.activeTurn === turn || this.detachedToolWork.has(turn.id));
  }

  private async finishVoiceTool(turn: ActiveTurn, tool: Extract<RealtimeVoiceOutput, { kind: 'tool' }>): Promise<void> {
    let result: WorkspaceResult;
    try {
      const input: unknown = JSON.parse(tool.arguments);
      if (tool.name === START_VALUATION_VOICE_TOOL.name) {
        const intake = prepareVoiceValuationIntake(input, this.lastCheckedProperty);
        const valuationJob = await this.options.runtime.startValuation!({ voiceId: this.voiceId, turnId: turn.id, intake });
        if (this.state === 'active' && this.canDeliverTool(turn)) this.updates.trackValuation(valuationJob, turn.id, turn.index);
        result = { valuationJob };
      } else if (tool.name === ANSWER_VALUATION_VOICE_TOOL.name) {
        result = await this.updates.submitSpokenValuationAnswers(input);
      } else if (turn.toolRoute === 'history') {
        const request = voiceChatHistoryRequest.parse(input);
        result = { chatHistory: await this.options.runtime.chatHistory!({ voiceId: this.voiceId, request }) };
      } else if (turn.toolRoute === 'navigation') {
        const { workflow } = navigationToolInput.parse(input);
        const authorised = await this.options.authorised().catch(() => false);
        if (!this.canDeliverTool(turn)) return;
        if (!authorised) {
          await this.close(true, 'Your workspace session ended.');
          return;
        }
        this.send({ type: 'reply', handoffs: [liveVoiceWorkflow(workflow)] });
        result = { answer: 'The requested screen is available from the on-screen link.', reviewOnScreen: true };
      } else {
        const prepared = prepareVoiceWorkspaceRequest(input, this.lastCheckedProperty?.eircode);
        if ('eircode' in prepared) {
          this.lastCheckedProperty = undefined;
          const lookup = turn.addressLookup = new AbortController();
          const authorised = await this.options.authorised().catch(() => false);
          if (!this.canDeliverTool(turn)) return;
          if (!authorised) return await this.close(true, 'Your workspace session ended.');
          result = await confirmVoiceEircodeAddress(this.options.env, prepared.eircode, lookup);
        } else {
          result = 'result' in prepared ? prepared.result : await this.runVoiceWorkspaceRequest(turn, prepared.request);
        }
      }
    } catch {
      result = { error: tool.name === START_VALUATION_VOICE_TOOL.name
        ? 'I couldn’t confirm the valuation started. Check Chat before trying again.'
        : turn.toolRoute === 'history' ? 'I couldn’t read your saved chats just now.' : 'I couldn’t complete the workspace request. You can try again.' };
    }
    turn.workspaceWait?.stop();
    this.workspaceUpdates?.finish(turn.id, result, this.detachedToolWork.has(turn.id));
    if (!this.canDeliverTool(turn)) return;
    turn.toolPending = false;
    turn.toolFinishedAt = Date.now();
    turn.toolSucceeded = result.error === undefined;
    if (this.detachedToolWork.has(turn.id)) {
      this.activityAt = turn.toolFinishedAt;
      logBackgroundWorkspaceResult(turn, turn.toolFinishedAt);
      return;
    }
    if (!this.provider) return this.settleTurn(turn, 'failed');
    if (turn.toolRoute === 'history' && (turn.interrupted || this.state !== 'active')) return this.settleTurn(turn, 'interrupted');
    if (result.eircodeCorrection) this.lastCheckedProperty = undefined;
    if (result.validatedEircode) this.lastCheckedProperty = { eircode: result.validatedEircode, address: result.verifiedAddress };
    const addressReview = this.supportsAddressReview && this.state === 'active' && !turn.interrupted
      && result.verifiedAddress && makeAddressReview(result.verifiedAddress);
    if (addressReview) {
      this.addressReview = { id: addressReview.id, turnId: turn.id };
      result.addressReviewOnScreen = true;
      this.send({ type: 'address_review', addressReview });
    }
    sendRealtimeToolOutput(this.provider, turn.items, tool.callId, result);
    if (turn.interrupted || this.state !== 'active') return this.settleTurn(turn, turn.interrupted ? 'interrupted' : 'completed');
    turn.continuation = true;
    this.createResponse(turn);
  }

  private async runVoiceWorkspaceRequest(turn: ActiveTurn, text: string): Promise<WorkspaceResult> {
    const work = this.options.runtime.turn({ voiceId: this.voiceId, turnId: turn.id, text });
    this.updates.begin(turn.id, turn.index);
    if (this.state === 'active') turn.workspaceWait = new LiveVoiceToolWait(
      activitySound => { if (this.state === 'active') this.send({ type: 'working', workspacePending: true, activitySound }); },
      () => this.detachWorkspaceTool(turn, false));
    const reply = normaliseLiveVoiceRuntimeReply(await work);
    if (this.canDeliverTool(turn) && reply.handoffs?.length) this.send({ type: 'reply', handoffs: reply.handoffs });
    return {
      answer: reply.text.slice(0, WORKSPACE_AUDIO_REPLY_CHARS),
      ...(reply.questions ? { questions: reply.questions } : {}),
      ...(reply.handoffs?.length ? { reviewOnScreen: true } : {}),
      ...(reply.handoffs?.some(handoff => 'taskPrompt' in handoff) ? { chatDraftReady: true } : {}),
    };
  }

  private providerError(event: Extract<RealtimeVoiceEvent, { type: 'error' }>): void {
    const commandId = event.requestEventId;
    if (commandId && this.ignoredProviderErrors.has(commandId)) return;
    const rejected = this.pendingCommits.findIndex(commit => commit.id === commandId);
    if (rejected >= 0) {
      const commit = this.pendingCommits.splice(rejected, 1)[0]!;
      commit.acknowledge();
      this.committedTurns -= 1;
      this.transcript?.markIncomplete();
      this.ignoredProviderErrors.add(commit.id);
      this.fail('I could not process that audio. Please try again.');
      return;
    }
    if (this.activeTurn && commandId === this.activeTurn.responseCommandId && commandId) {
      this.failTurn(this.activeTurn);
      return;
    }
    if (this.provider) {
      console.warn('live_voice_provider_status', { phase: 'active', code: providerFailureCode(event.code) });
      this.providerDisconnected(this.provider);
    }
  }

  private failTurn(turn: ActiveTurn): void {
    if (this.state === 'active') this.fail('Reagent could not speak that reply. Please try again.');
    this.settleTurn(turn, 'failed');
  }

  private settleTurn(turn: ActiveTurn, outcome: TurnOutcome): void {
    if (this.activeTurn !== turn) return;
    if (outcome !== 'completed' && this.addressReview?.turnId === turn.id) this.clearAddressReview();
    clearTimeout(turn.responseTimer);
    turn.workspaceWait?.stop();
    this.activeTurn = undefined;
    this.activityAt = Date.now();
    if (outcome === 'completed' || outcome === 'backgrounded' || outcome === 'interrupted') {
      if (turn.historyContextStart !== undefined) turn.items.splice(turn.historyContextStart, 2); // Keep saved excerpts out of later turns.
      this.contextTurns.push(turn.items);
      while (this.contextTurns.flat().length > MAX_CONTEXT_ITEMS) this.contextTurns.shift();
    }
    logLiveVoiceTurn(turn, outcome);
    turn.settle();
    if (this.state === 'active') this.send({ type: 'idle' });
    this.startNextTurn();
  }

  private providerSocketEnded(provider: WebSocket, event: 'close' | 'error', code?: number): void {
    if (this.provider !== provider) return;
    this.logSocket('provider', event, code);
    this.providerDisconnected(provider);
  }
  private providerDisconnected(provider: WebSocket, outcome: TurnOutcome = 'failed'): void {
    if (this.provider !== provider) return;
    if (this.greeting) return this.failGreeting('provider_disconnected');
    this.provider = undefined;
    try { provider.close(1000, 'Voice ended'); } catch { /* The provider may already be closed. */ }
    const turn = this.activeTurn;
    this.discardPendingCommits();
    this.queuedTurns.length = 0;
    if (turn && !turn.toolPending) this.settleTurn(turn, outcome);
    if (this.state === 'active') {
      this.fail('Live audio disconnected.');
      this.finish('provider_disconnected');
    }
  }

  private cancelResponse(responseId: string): void {
    const eventId = crypto.randomUUID();
    this.ignoredProviderErrors.add(eventId);
    this.provider?.send(JSON.stringify({ type: 'response.cancel', response_id: responseId, event_id: eventId }));
  }

  private takePlayback(segment: string | undefined, beforePlayback: boolean): Playback[] {
    const index = segment ? this.playbackSegments.findIndex(playback => playback.segment === segment)
      : beforePlayback ? -1 : this.playbackSegments.length - 1;
    const affected = index < 0 ? [] : this.playbackSegments.splice(index);
    this.playbackSegments.length = 0;
    this.playbackUntil = 0;
    return affected;
  }

  private interrupt(playedMs = 0, beforePlayback = false, segment?: string, deferTruncation = false): void {
    this.workspaceUpdates?.pauseAnnouncement();
    if (beforePlayback) {
      const pending = this.pendingCommits.at(-1) ?? this.queuedTurns.at(-1);
      if (pending) pending.interrupted = true;
    }
    if (!this.provider) return;
    const affected = deferTruncation ? [] : this.takePlayback(segment, beforePlayback);
    if (this.assistantHangUp) {
      clearTimeout(this.assistantHangUp);
      this.assistantHangUp = undefined;
      this.startNextTurn();
    }
    const turn = this.activeTurn;
    if (turn && !turn.interrupted && (beforePlayback || affected.some(playback => turn.id === playback.turnId))) {
      turn.interrupted = true;
      if (turn.responseId) this.cancelResponse(turn.responseId);
    }
    this.truncatePlayback(affected, playedMs);
    if (turn?.interrupted && turn.toolRoute === 'workspace' && turn.toolPending && turn.toolWork && turn.toolCallId) {
      if (turn.addressLookup) {
        turn.addressLookup.abort();
        sendRealtimeToolOutput(this.provider, turn.items, turn.toolCallId, { status: 'interrupted' });
        return this.settleTurn(turn, 'interrupted');
      }
      return this.detachWorkspaceTool(turn, true);
    }
    if (!deferTruncation && (affected.length || beforePlayback)) this.send({ type: 'idle' });
  }

  private detachWorkspaceTool(turn: ActiveTurn, interrupted: boolean): void {
    if (this.state !== 'active' || this.activeTurn !== turn || !turn.toolPending || !turn.toolWork || !turn.toolCallId) return;
    sendRealtimeToolOutput(this.provider, turn.items, turn.toolCallId, { status: 'accepted_in_background', ...(interrupted ? { interrupted: true } : {}) });
    this.detachedToolWork.set(turn.id, turn.toolWork);
    this.settleTurn(turn, interrupted ? 'interrupted' : 'backgrounded');
    if (!interrupted) this.workspaceUpdates?.announceBackground(turn.id);
  }

  private truncatePlayback(affected: Playback[], playedMs: number): void {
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

  private finish(trigger: VoiceEndTrigger): void {
    // The draining update can synchronously report a socket failure and re-enter finish.
    if (this.finalising || this.state === 'ending' || this.state === 'draining' || this.state === 'closed') return;
    clearTimeout(this.assistantHangUp);
    this.assistantHangUp = undefined;
    this.transcriptEndReason = trigger;
    this.logSocket('gateway', trigger);
    this.clearProviderSpeech();
    if (this.state === 'opening' || this.state === 'starting') {
      this.finalising = this.close(true);
      return;
    }
    this.state = 'ending';
    this.gracefulEnding = true;
    this.activeTurn?.workspaceWait?.stop();
    this.generation += 1;
    this.playbackSegments.length = 0;
    if (this.bufferedAudio) this.transcript?.markIncomplete();
    this.bufferedAudio = false;
    try { this.provider?.send(JSON.stringify({ type: 'input_audio_buffer.clear' })); } catch { /* Provider may already be closed. */ }
    this.send({ type: 'draining' });
    const generation = this.generation;
    // Begin the bounded speech-text grace alongside accepted workspace work.
    // A stuck tool or runtime must not strand the transcript as capturing.
    this.transcript?.finalise(() => this.transcriptEndReason ?? 'connection_closed', TRANSCRIPT_GRACE_MS,
      () => { if (this.pendingCommits.length) this.transcript?.markIncomplete(); },
      this.pendingCommits.at(-1)?.acknowledged).catch(() => undefined);
    this.startNextTurn();
    this.finalising = this.drain(generation).catch(() => this.abort('Voice ended before the current task could settle.'));
  }

  private async drain(generation: number): Promise<void> {
    const deadline = Date.now() + MAX_DRAIN_MS;
    for (;;) {
      const pending = this.activeTurn?.settled ?? this.pendingCommits[0]?.acknowledged ?? this.detachedToolWork.values().next().value;
      if (!pending) break;
      await this.beforeDrainDeadline(() => pending, deadline);
      if (generation !== this.generation || this.state !== 'ending' || !this.gracefulEnding) return;
    }
    if (generation !== this.generation || this.state !== 'ending' || !this.gracefulEnding) return;
    await this.transcript?.finalise(() => this.transcriptEndReason ?? 'connection_closed');
    if (generation !== this.generation || this.state !== 'ending' || !this.gracefulEnding) return;
    this.state = 'draining';
    this.closeProvider('Voice ended');
    let result = await this.beforeDrainDeadline(() => this.options.runtime.end({ voiceId: this.voiceId }), deadline);
    if (generation !== this.generation || this.state !== 'draining') return;
    while (result.draining) {
      const authorised = await this.beforeDrainDeadline(() => this.options.authorised(), deadline);
      if (generation !== this.generation || this.state !== 'draining') return;
      if (!authorised) throw new Error('Live voice drain lost authority');
      await this.beforeDrainDeadline(() => new Promise(resolve => { setTimeout(resolve, 250); }), deadline);
      if (generation !== this.generation || this.state !== 'draining') return;
      result = await this.beforeDrainDeadline(() => this.options.runtime.end({ voiceId: this.voiceId }), deadline);
      if (generation !== this.generation || this.state !== 'draining') return;
    }
    this.send({ type: 'done' });
    await this.close(false);
  }

  private async beforeDrainDeadline<T>(operation: () => Promise<T>, deadline: number): Promise<T> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Live voice drain timed out');
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      operation(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Live voice drain timed out')), remaining);
      }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
  }

  private stop(): Promise<void> {
    if (this.state === 'closed') return Promise.resolve();
    this.state = 'ending';
    this.gracefulEnding = false;
    this.transcriptEndReason = 'stopped';
    this.send({ type: 'done' });
    return this.close(true);
  }

  get isClosed(): boolean { return this.state === 'closed'; }

  private fail(text: string): void {
    this.send({ type: 'error', text });
  }

  private async abort(text: string): Promise<void> {
    this.send({ type: 'error', text });
    await this.close(true);
  }

  private clearProviderSpeech(): void {
    this.providerSpeech = undefined;
    clearTimeout(this.providerCommitTimer);
    this.providerCommitTimer = undefined;
    clearTimeout(this.playbackReportTimer);
    this.playbackReportTimer = undefined;
  }

  private closeProvider(reason: string): void {
    this.providerHandshake?.abort();
    const provider = this.provider;
    this.provider = undefined;
    this.clearProviderSpeech();
    this.clearGreeting();
    this.workspaceUpdates?.end();
    this.playbackSegments.length = 0;
    this.bufferedAudio = false;
    this.discardPendingCommits();
    this.queuedTurns.length = 0;
    this.detachedToolWork.clear();
    if (this.activeTurn) this.settleTurn(this.activeTurn, 'closed');
    try { provider?.close(1000, reason); } catch { /* The provider may already be closed. */ }
  }

  private discardPendingCommits(): void {
    if (this.pendingCommits.length) this.transcript?.markIncomplete();
    for (const commit of this.pendingCommits) commit.acknowledge();
    this.pendingCommits.length = 0;
  }

  async close(stopRuntime: boolean, error?: string): Promise<void> {
    if (this.state === 'closed') return;
    if (error && this.browserOpen) {
      try { this.browser.send(JSON.stringify({ type: 'error', text: error })); }
      catch { this.clientDisconnected('send_failed', undefined, false); }
    }
    if (this.browserOpen) this.logSocket('gateway', 'close', 1000);
    this.state = 'closed';
    this.gracefulEnding = false;
    this.generation += 1;
    if (this.authorityTimer) clearInterval(this.authorityTimer);
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.maximumTimer) clearTimeout(this.maximumTimer);
    clearTimeout(this.assistantHangUp);
    if (this.bufferedAudio) this.transcript?.markIncomplete();
    this.closeProvider('Closed');
    const transcriptFinalising = this.transcript?.finalise(() => this.transcriptEndReason ?? 'connection_closed') ?? Promise.resolve();
    this.browserOpen = false;
    try { this.browser.close(1000, 'Closed'); } catch { /* Already closed. */ }
    const runtimeStopping = stopRuntime
      ? this.options.runtime.stop({ voiceId: this.voiceId }).catch(() => undefined)
      : Promise.resolve();
    await Promise.all([runtimeStopping, transcriptFinalising]);
    this.commitItems.clear();
    this.ignoredProviderErrors.clear();
    this.contextTurns.length = 0;
    this.options.onClosed();
  }
}
