import { MAX_DAILY_ADMISSIONS } from './live-voice-admission.js';
import {
  AUTHORITY_MS, IDLE_MS, MAX_ACTIVE_MS, MAX_DRAIN_MS, MAX_GREETING_BYTES, PROVIDER_RESPONSE_IDLE_MS, TRANSCRIPT_GRACE_MS,
  type AcceptedTurn, type ActiveGreeting, type ActiveTurn, type ClientEvent, type LiveVoiceConnectionOptions,
  type LiveVoiceEvent, type PendingCommit, type Playback, type VoiceEndTrigger,
} from './live-voice-protocol.js';
import { greetingResponse, REALTIME_VOICE_URL, sessionUpdate, type RealtimeVoiceEvent } from './live-voice-realtime.js';
import { configureVoiceProvider, openProviderSocket, providerFailureCode, voiceStartup } from './live-voice-startup.js';
import { LiveVoiceTranscriptCapture } from './live-voice-transcript-capture.js';
import type { LiveVoiceWorkspaceUpdates } from './live-voice-workspace-updates.js';
import { LiveVoiceMicrophoneStatus } from './live-voice-microphone-status.js';

/** Socket admission, greeting, authority and graceful shutdown for a call. */
export abstract class LiveVoiceConnectionLifecycle {
  readonly response: Response;
  protected readonly browser: WebSocket;
  readonly voiceId = `voice-${crypto.randomUUID()}`;
  protected provider?: WebSocket;
  protected providerHandshake?: AbortController;
  protected playbackSegments: Playback[] = [];
  protected state: 'opening' | 'starting' | 'active' | 'ending' | 'draining' | 'closed' = 'opening';
  protected generation = 0;
  protected browserOpen = true;
  protected serverTurns = false;
  protected supportsAddressReview = false;
  protected supportsValuationJobs = false;
  protected supportsFocusedCapture = false;
  protected microphoneStatus?: LiveVoiceMicrophoneStatus;
  protected bufferedAudio = false;
  protected pendingCommits: PendingCommit[] = [];
  protected commitItems = new Set<string>();
  protected ignoredProviderErrors = new Set<string>();
  protected activeTurn?: ActiveTurn;
  protected greeting?: ActiveGreeting;
  protected queuedTurns: AcceptedTurn[] = [];
  protected contextTurns: string[][] = [];
  protected detachedToolWork = new Map<string, Promise<void>>();
  protected workspaceUpdates?: LiveVoiceWorkspaceUpdates;
  protected gracefulEnding = false;
  private finalising?: Promise<void>;
  protected transcript?: LiveVoiceTranscriptCapture;
  private transcriptEndReason?: VoiceEndTrigger | 'stopped';
  protected assistantHangUp?: ReturnType<typeof setTimeout>;
  protected playbackUntil = 0;
  protected activityAt = Date.now();
  private readonly openedAt = Date.now();
  private authorityTimer?: ReturnType<typeof setInterval>;
  private idleTimer?: ReturnType<typeof setInterval>;
  protected maximumTimer?: ReturnType<typeof setTimeout>;

  constructor(protected readonly options: LiveVoiceConnectionOptions) {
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

  protected abstract receive(event: MessageEvent): Promise<void>;
  protected abstract receiveProvider(data: unknown): void;
  protected abstract providerSocketEnded(provider: WebSocket, event: 'close' | 'error', code?: number): void;
  protected abstract providerDisconnected(provider: WebSocket): void;
  protected abstract sendPcm(turnId: string, event: Extract<RealtimeVoiceEvent, { type: 'pcm' }>): boolean;
  protected abstract clearProviderSpeech(): void;
  protected abstract startNextTurn(): void;
  protected abstract closeProvider(reason: string): void;

  protected send(event: LiveVoiceEvent): void {
    if (this.state === 'closed' || !this.browserOpen) return;
    try { this.browser.send(JSON.stringify(event)); }
    catch { this.clientDisconnected('send_failed'); }
  }

  protected cancelResponse(responseId?: string): string {
    const eventId = crypto.randomUUID();
    this.ignoredProviderErrors.add(eventId);
    this.provider?.send(JSON.stringify({ type: 'response.cancel', event_id: eventId,
      ...(responseId ? { response_id: responseId } : {}) }));
    return eventId;
  }

  protected logSocket(side: 'client' | 'provider' | 'gateway', event: string, code?: number, phase = this.greeting ? 'greeting' : this.state): void {
    console.info('live_voice_socket_status', {
      callId: this.voiceId, client: this.options.nativeGreeting ? 'ios' : 'web', side, event,
      ...(this.options.env.RELEASE_ID ? { ownerRelease: this.options.env.RELEASE_ID } : {}),
      phase,
      elapsedMs: Date.now() - this.openedAt,
      ...(code === undefined ? {} : { code }),
    });
  }

  protected clientDisconnected(event: 'close' | 'error' | 'send_failed', code?: number, finish = true): void {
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

  protected async start(input: Extract<ClientEvent, { type: 'start' }>): Promise<void> {
    if (this.state !== 'opening') return this.fail('Live voice is already active.');
    if (input.transcription && !this.options.transcript) return this.close(false, 'Saved call transcripts are unavailable. Please reopen live voice.');
    this.state = 'starting';
    this.serverTurns = input.serverTurns === true && this.options.nativeGreeting === true;
    this.supportsAddressReview = input.addressReview === true && this.options.nativeGreeting === true;
    this.supportsValuationJobs = input.valuationJobs === true && this.options.nativeGreeting === true
      && typeof this.options.runtime.startValuation === 'function' && typeof this.options.runtime.valuationStatus === 'function';
    this.supportsFocusedCapture = this.serverTurns && input.focusedCapture === true;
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
    this.microphoneStatus = this.serverTurns ? new LiveVoiceMicrophoneStatus({
      send: event => provider.send(JSON.stringify(event)),
      failed: code => console.warn('live_voice_provider_status', {
        phase: 'microphone_status', code: code === 'timeout' ? code : providerFailureCode(code),
      }),
      valuationJobs: this.supportsValuationJobs,
      chatHistory: Boolean(this.options.runtime.chatHistory),
      workspaceJobs: Boolean(this.options.runtime.startWork && this.options.runtime.workStatus),
    }) : undefined;
    this.activityAt = Date.now();
    if (this.maximumTimer) clearTimeout(this.maximumTimer);
    this.maximumTimer = setTimeout(() => this.finish('time_limit'), MAX_ACTIVE_MS);
    this.logSocket('provider', 'ready');
    this.send({ type: 'ready', playbackTiming: true,
      ...(this.options.nativeGreeting ? { playbackEvidence: true } : {}),
      ...(this.serverTurns ? { serverTurns: true, microphoneStatus: true } : {}),
      ...(this.supportsFocusedCapture ? { focusedCapture: true } : {}) });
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

  protected failGreeting(code: string): void {
    this.logGreeting('failed', code);
    this.abort('Reagent could not answer the call. Please try again.').catch(() => undefined);
  }

  protected receiveGreeting(greeting: ActiveGreeting, event: RealtimeVoiceEvent): void {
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

  protected clearGreeting(): void {
    if (!this.greeting) return;
    clearTimeout(this.greeting.timer);
    this.greeting = undefined;
    this.playbackSegments.length = 0;
  }

  private configureProvider(socket: WebSocket): Promise<void> {
    return configureVoiceProvider(socket, sessionUpdate({
      transcription: true, serverTurns: this.serverTurns, valuationJobs: this.supportsValuationJobs,
      chatHistory: Boolean(this.options.runtime.chatHistory),
      workspaceJobs: Boolean(this.options.runtime.startWork && this.options.runtime.workStatus),
    }), (event, code) => {
      if (this.provider === socket) this.logSocket('provider', event, code, 'configure');
    });
  }

  protected canRunTurn(): boolean {
    return this.state === 'active' || (this.state === 'ending' && this.gracefulEnding);
  }

  protected finish(trigger: VoiceEndTrigger): void {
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
    this.activeTurn?.workspaceQuery?.abort();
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

  protected stop(): Promise<void> {
    if (this.state === 'closed') return Promise.resolve();
    this.state = 'ending';
    this.gracefulEnding = false;
    this.transcriptEndReason = 'stopped';
    this.send({ type: 'done' });
    return this.close(true);
  }

  get isClosed(): boolean { return this.state === 'closed'; }

  protected fail(text: string): void {
    this.send({ type: 'error', text });
  }

  protected async abort(text: string): Promise<void> {
    this.send({ type: 'error', text });
    await this.close(true);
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
    this.microphoneStatus?.close();
    this.microphoneStatus = undefined;
    this.contextTurns.length = 0;
    this.options.onClosed();
  }
}
