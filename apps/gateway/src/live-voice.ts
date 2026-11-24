import { z } from 'zod';
import { normaliseLiveVoiceHandoff, type LiveVoiceHandoff } from '@dsh-office/hosted-office/live-voice-workflows';
import type { Env } from './types.js';

const MAX_AUDIO_FRAME_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_CHARS = 8_000;
const MAX_REPLY_CHARS = 24_000;
const MAX_ACTIVE_MS = 10 * 60 * 1000;
const MAX_DRAIN_MS = 2 * 60 * 1000;
const IDLE_MS = 90 * 1000;
const AUTHORITY_MS = 30 * 1000;
const MAX_DAILY_ADMISSIONS = 20;
const MAX_TURNS = 64;
const MAX_COMMIT_ATTEMPTS = 128;
const MAX_PENDING_COMMITS = 8;
const MAX_SPEECH_BYTES = 24_000 * 2 * 2 * 60;

const clientEvent = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('start'),
    workspaceId: z.string().regex(/^[a-f0-9]{32}$/u),
    organisationId: z.string().min(1).max(128),
    sourceSessionId: z.string().min(1).max(256).optional(),
  }).strict(),
  z.object({ type: z.literal('commit') }).strict(),
  z.object({ type: z.literal('interrupt') }).strict(),
  z.object({ type: z.literal('end') }).strict(),
  z.object({ type: z.literal('stop') }).strict(),
]);

const runtimeReply = z.object({
  text: z.string().max(MAX_REPLY_CHARS),
  handoffs: z.array(z.unknown()).max(4).optional(),
}).strict();

type RuntimeReply = { text: string; handoffs?: LiveVoiceHandoff[] };
type ClientEvent = z.infer<typeof clientEvent>;
type LiveVoiceEvent = {
  type: 'ready' | 'transcript' | 'thinking' | 'reply' | 'speaking' | 'idle' | 'draining' | 'done' | 'error';
  text?: string;
  final?: boolean;
  handoffs?: RuntimeReply['handoffs'];
};

export interface LiveVoiceRuntime {
  start(input: { voiceId: string; workspaceId: string; organisationId: string; sourceSessionId?: string }): Promise<void | 'daily-limit'>;
  turn(input: { voiceId: string; turnId: string; text: string }): Promise<RuntimeReply>;
  end(input: { voiceId: string }): Promise<{ draining: boolean }>;
  stop(input: { voiceId: string }): Promise<void>;
}

export interface LiveVoiceConnectionOptions {
  env: Env;
  runtime: LiveVoiceRuntime;
  authorised: () => Promise<boolean>;
  onClosed: () => void;
}

type PendingCommit = {
  turnId: string; commitEventId?: string; itemId?: string; transcript?: string; failed?: boolean;
};

function configuredOrganisations(value: string | undefined): Set<string> {
  return new Set((value ?? '').split(',').map(item => item.trim()).filter(Boolean));
}

export function liveVoiceEnabled(env: Pick<Env, 'LIVE_VOICE_ORGANISATIONS' | 'LIVE_VOICE_OPENAI_API_KEY'>, organisationId: string): boolean {
  return Boolean(env.LIVE_VOICE_OPENAI_API_KEY) && configuredOrganisations(env.LIVE_VOICE_ORGANISATIONS).has(organisationId);
}

type LiveVoiceBudgetStorage = { transaction<T>(operation: (tx: {
  get<TValue>(key: string): Promise<TValue | undefined>; put(key: string, value: unknown): Promise<void>;
}) => Promise<T>): Promise<T> };

/** Reserves a pilot admission in a single UTC-day record. */
export function reserveLiveVoiceAdmission(storage: LiveVoiceBudgetStorage, timestamp = Date.now()): Promise<boolean> {
  const day = new Date(timestamp).toISOString().slice(0, 10);
  return storage.transaction(async tx => {
    const value = z.object({ day: z.string(), admissions: z.number().int().nonnegative() }).safeParse(
      await tx.get<unknown>('liveVoiceBudget'),
    ).data;
    const admissions = value?.day === day ? value.admissions : 0;
    if (admissions >= MAX_DAILY_ADMISSIONS) return false;
    await tx.put('liveVoiceBudget', { day, admissions: admissions + 1 });
    return true;
  });
}

export function parseLiveVoiceClientEvent(value: string): ClientEvent | undefined {
  if (value.length > 2048) return undefined;
  try { return clientEvent.safeParse(JSON.parse(value)).data; }
  catch { return undefined; }
}

export function validLiveVoiceAudioFrame(value: unknown): value is ArrayBuffer {
  return value instanceof ArrayBuffer && value.byteLength > 0 && value.byteLength <= MAX_AUDIO_FRAME_BYTES && value.byteLength % 2 === 0;
}

export function normaliseLiveVoiceRuntimeReply(value: unknown): RuntimeReply {
  const parsed = runtimeReply.parse(value);
  const handoffs = parsed.handoffs?.map(normaliseLiveVoiceHandoff)
    .filter((handoff): handoff is LiveVoiceHandoff => handoff !== undefined);
  if (parsed.handoffs?.length && !handoffs?.length) throw new Error('Runtime returned no permitted handoff');
  return { text: parsed.text, ...(handoffs?.length ? { handoffs } : {}) };
}

export function completedLiveVoiceSpeechResponse(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && (value as { status?: unknown }).status === 'completed');
}

const LIVE_VOICE_WORKLET = `class DshLiveVoiceCapture extends AudioWorkletProcessor {
  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    if (input?.length) this.port.postMessage(input.slice());
    for (const output of outputs) for (const channel of output) channel.fill(0);
    return true;
  }
}
registerProcessor('dsh-live-voice-capture', DshLiveVoiceCapture);\n`;

export function liveVoiceWorkletResponse(): Response {
  return new Response(LIVE_VOICE_WORKLET, { headers: {
    'content-type': 'text/javascript; charset=utf-8',
    'cache-control': 'private, max-age=3600',
    'x-content-type-options': 'nosniff',
  } });
}

/** Handles the account-facing live-voice surfaces; a valid websocket request falls through to the Workspace DO. */
export function liveVoiceWorkspaceSurface(
  request: Request, env: Pick<Env, 'LIVE_VOICE_ORGANISATIONS' | 'LIVE_VOICE_OPENAI_API_KEY'>, organisationId: string,
): Response | undefined {
  const path = new URL(request.url).pathname;
  if (path !== '/api/voice/live' && path !== '/api/voice/live-worklet.js') return undefined;
  if (!liveVoiceEnabled(env, organisationId)) return new Response('Live voice is unavailable', { status: 404 });
  if (path === '/api/voice/live-worklet.js') {
    return request.method === 'GET' ? liveVoiceWorkletResponse() : new Response('Method not allowed', { status: 405 });
  }
  return request.method === 'GET' && request.headers.get('upgrade')?.toLowerCase() === 'websocket'
    ? undefined : new Response('A WebSocket connection is required', { status: 426 });
}

function encodeAudio(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = '';
  for (let offset = 0; offset < view.length; offset += 0x8000) {
    binary += String.fromCharCode(...view.subarray(offset, Math.min(view.length, offset + 0x8000)));
  }
  return btoa(binary);
}

function decodeAudio(value: unknown): Uint8Array | undefined {
  if (typeof value !== 'string' || value.length > 512 * 1024) return undefined;
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch { return undefined; }
}

export async function openProviderSocket(url: string, apiKey: string): Promise<WebSocket> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Live voice provider handshake timed out')), 15_000);
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { authorization: `Bearer ${apiKey}`, upgrade: 'websocket' }, redirect: 'manual',
      signal: controller.signal,
    });
  } finally {
    // The Workers runtime keeps the fetch signal attached to the upgraded socket.
    clearTimeout(timer);
  }
  if (response.status !== 101 || !response.webSocket) {
    await response.body?.cancel();
    throw new Error('Live voice provider connection failed');
  }
  response.webSocket.accept();
  return response.webSocket;
}

function messageText(event: MessageEvent): string | undefined {
  return typeof event.data === 'string' && event.data.length <= 1024 * 1024 ? event.data : undefined;
}

/** One private browser connection. Audio and transcripts live only in this object. */
export class LiveVoiceConnection {
  readonly response: Response;
  private readonly browser: WebSocket;
  private readonly voiceId = `voice-${crypto.randomUUID()}`;
  private provider?: WebSocket;
  private speech?: WebSocket;
  private sourceSessionId?: string;
  private state: 'opening' | 'starting' | 'active' | 'ending' | 'draining' | 'closed' = 'opening';
  private generation = 0;
  private speechGeneration = 0;
  private browserOpen = true;
  private bufferedAudio = false;
  private committedAudioBytes = 0;
  private committedTurns = 0;
  private commitAttempts = 0;
  private pendingCommits: PendingCommit[] = [];
  private completedTranscripts = new Map<string, string>();
  private failedTranscripts = new Set<string>();
  private processedItems = new Set<string>();
  private failedCommitEvents = new Set<string>();
  private activeTurn?: Promise<void>;
  private queuedTurns: Array<{ turnId: string; text: string }> = [];
  private gracefulEnding = false;
  private finalising?: Promise<void>;
  private stopping?: Promise<void>;
  private activityAt = Date.now();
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
    this.browser.addEventListener('close', () => { this.browserOpen = false; this.finish(); });
    this.browser.addEventListener('error', () => { this.browserOpen = false; this.finish(); });
    this.authorityTimer = setInterval(() => { void this.checkAuthority().catch(() => undefined); }, AUTHORITY_MS);
    this.idleTimer = setInterval(() => { if (Date.now() - this.activityAt >= IDLE_MS) void this.finish(); }, 5_000);
    this.maximumTimer = setTimeout(() => { void this.finish(); }, MAX_ACTIVE_MS);
    this.response = new Response(null, { status: 101, webSocket: client });
  }

  private send(event: LiveVoiceEvent): void {
    if (this.state === 'closed' || !this.browserOpen) return;
    try { this.browser.send(JSON.stringify(event)); }
    catch { this.browserOpen = false; this.finish(); }
  }

  private async checkAuthority(): Promise<void> {
    if (this.state === 'closed') return;
    try {
      if (!await this.options.authorised()) await this.close(true, 'Your workspace session ended.');
    } catch { await this.close(true, 'Workspace access could not be verified.'); }
  }

  private async receive(event: MessageEvent): Promise<void> {
    if (this.state === 'closed') return;
    this.activityAt = Date.now();
    if (typeof event.data !== 'string') {
      if (this.state !== 'active' || !validLiveVoiceAudioFrame(event.data) || !this.provider) {
        if (this.state === 'active') this.fail('Use 24 kHz mono PCM audio.');
        return;
      }
      this.committedAudioBytes += event.data.byteLength;
      if (this.committedAudioBytes > 24_000 * 2 * 60 * 10) return this.finish();
      this.bufferedAudio = true;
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
    if (input.type === 'interrupt') return this.interrupt();
    if (input.type === 'stop') return this.stop();
    if (input.type === 'end') return this.finish();
    if (input.type === 'commit') return this.commit();
  }

  private async start(input: Extract<ClientEvent, { type: 'start' }>): Promise<void> {
    if (this.state !== 'opening') return this.fail('Live voice is already active.');
    this.state = 'starting';
    const generation = ++this.generation;
    const initiallyAuthorised = await this.options.authorised();
    if (generation !== this.generation || this.state !== 'starting') return this.close(false);
    if (!initiallyAuthorised) return this.close(true, 'Your workspace session ended.');
    const result = await this.options.runtime.start({
      voiceId: this.voiceId, workspaceId: input.workspaceId, organisationId: input.organisationId,
      ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
    });
    if (result === 'daily-limit') {
      if (generation === this.generation && this.state === 'starting') {
        await this.close(false, `Daily live voice limit reached (${MAX_DAILY_ADMISSIONS} starts). Resets at midnight UTC.`);
      }
      return;
    }
    const runtimeAuthorised = await this.options.authorised();
    if (generation !== this.generation || this.state !== 'starting' || !runtimeAuthorised) {
      await this.options.runtime.stop({ voiceId: this.voiceId }).catch(() => undefined);
      return this.close(false);
    }
    this.sourceSessionId = input.sourceSessionId;
    const apiKey = this.options.env.LIVE_VOICE_OPENAI_API_KEY!;
    const provider = await openProviderSocket('https://api.openai.com/v1/realtime?intent=transcription', apiKey);
    this.provider = provider;
    let providerAuthorised: boolean;
    try { providerAuthorised = await this.options.authorised(); }
    catch (error) { provider.close(1000, 'Authority failed'); this.provider = undefined; throw error; }
    if (generation !== this.generation || this.state !== 'starting' || !providerAuthorised) {
      provider.close(1000, 'Stale');
      this.provider = undefined;
      await this.options.runtime.stop({ voiceId: this.voiceId }).catch(() => undefined);
      return this.close(false);
    }
    provider.addEventListener('message', event => { this.receiveProvider(event); });
    provider.addEventListener('close', () => {
      if (this.provider === provider) this.provider = undefined;
      if (this.state === 'active') { this.fail('Live transcription disconnected.'); this.finish(); }
    });
    provider.addEventListener('error', () => {
      if (this.state === 'active') { this.fail('Live transcription disconnected.'); this.finish(); }
    });
    const ready = this.waitForProviderEvent(provider, 'session.updated', 10_000);
    provider.send(JSON.stringify({
      type: 'session.update',
      session: { type: 'transcription', audio: { input: {
        format: { type: 'audio/pcm', rate: 24_000 },
        transcription: { model: 'gpt-live-transcribe', language: 'en' },
        turn_detection: null,
      } } },
    }));
    await ready;
    const readyAuthorised = await this.options.authorised();
    if (generation !== this.generation || this.state !== 'starting' || !readyAuthorised) {
      provider.close(1000, 'Stale');
      await this.options.runtime.stop({ voiceId: this.voiceId }).catch(() => undefined);
      return this.close(false);
    }
    this.state = 'active';
    this.startedAt = Date.now();
    if (this.maximumTimer) clearTimeout(this.maximumTimer);
    this.maximumTimer = setTimeout(() => { void this.finish(); }, MAX_ACTIVE_MS);
    this.send({ type: 'ready' });
  }

  private waitForProviderEvent(socket: WebSocket, expected: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('Live voice provider did not become ready')), timeoutMs);
      const onMessage = (event: MessageEvent) => {
        const raw = messageText(event);
        if (!raw) return;
        try { if ((JSON.parse(raw) as { type?: unknown }).type === expected) finish(); } catch { /* Ignore malformed provider events. */ }
      };
      const onClose = () => finish(new Error('Live voice provider disconnected'));
      const finish = (error?: Error) => {
        clearTimeout(timer); socket.removeEventListener('message', onMessage); socket.removeEventListener('close', onClose);
        if (error) reject(error); else resolve();
      };
      socket.addEventListener('message', onMessage);
      socket.addEventListener('close', onClose);
    });
  }

  private commit(): void {
    if (this.state !== 'active' || !this.provider || !this.bufferedAudio) return;
    this.bufferedAudio = false;
    if (this.committedTurns >= MAX_TURNS || this.commitAttempts >= MAX_COMMIT_ATTEMPTS) {
      try { this.provider.send(JSON.stringify({ type: 'input_audio_buffer.clear' })); } catch { /* Provider failure is handled by its socket listeners. */ }
      this.send({ type: 'error', text: 'This voice session has reached its turn limit. End it to start a new one.' });
      return;
    }
    if (this.pendingCommits.length + this.queuedTurns.length + (this.activeTurn ? 1 : 0) >= MAX_PENDING_COMMITS) {
      try { this.provider.send(JSON.stringify({ type: 'input_audio_buffer.clear' })); } catch { /* Provider failure is handled by its socket listeners. */ }
      this.send({ type: 'error', text: 'Please wait for the current voice tasks to finish.' });
      return;
    }
    this.commitAttempts += 1;
    this.committedTurns += 1;
    const commitEventId = `commit-${crypto.randomUUID()}`;
    this.pendingCommits.push({ turnId: crypto.randomUUID(), commitEventId });
    this.provider.send(JSON.stringify({ type: 'input_audio_buffer.commit', event_id: commitEventId }));
  }

  private receiveProvider(event: MessageEvent): void {
    if (this.state !== 'active' && this.state !== 'starting') return;
    const raw = messageText(event);
    if (!raw) return;
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const value = parsed as Record<string, unknown>;
    const type = value.type;
    if (type === 'error') {
      const error = value.error;
      const eventId = error && typeof error === 'object' && !Array.isArray(error)
        ? (error as { event_id?: unknown }).event_id : undefined;
      if (typeof eventId === 'string' && this.failedCommitEvents.has(eventId)) return;
      const failedIndex = typeof eventId === 'string'
        ? this.pendingCommits.findIndex(item => item.commitEventId === eventId) : -1;
      if (failedIndex >= 0) {
        this.pendingCommits.splice(failedIndex, 1);
        this.failedCommitEvents.add(eventId as string);
        this.committedTurns = Math.max(0, this.committedTurns - 1);
        this.fail('I could not process that audio. Please try again.');
        this.dispatchPending();
      } else if (this.state === 'starting') {
        this.abort('Live transcription could not start.').catch(() => undefined);
      } else {
        this.fail('Live transcription failed.');
        this.finish();
      }
      return;
    }
    if (type === 'input_audio_buffer.committed' && typeof value.item_id === 'string' && value.item_id.length <= 256) {
      if (this.processedItems.has(value.item_id) || this.pendingCommits.some(item => item.itemId === value.item_id)) return;
      const pending = this.pendingCommits.find(item => !item.itemId);
      if (!pending) return;
      pending.itemId = value.item_id;
      pending.transcript = this.completedTranscripts.get(value.item_id);
      pending.failed = this.failedTranscripts.has(value.item_id);
      this.dispatchPending();
      return;
    }
    if (type === 'conversation.item.input_audio_transcription.delta' && typeof value.delta === 'string') {
      if (typeof value.item_id !== 'string' || !this.pendingCommits.some(item => item.itemId === value.item_id)) return;
      this.send({ type: 'transcript', text: value.delta.slice(0, MAX_TRANSCRIPT_CHARS), final: false });
      return;
    }
    if (type === 'conversation.item.input_audio_transcription.completed'
      && typeof value.item_id === 'string' && value.item_id.length <= 256 && typeof value.transcript === 'string') {
      if (!this.pendingCommits.some(item => item.itemId === value.item_id || !item.itemId)) return;
      const transcript = value.transcript.trim().slice(0, MAX_TRANSCRIPT_CHARS);
      const pending = this.pendingCommits.find(item => item.itemId === value.item_id);
      if (pending) {
        pending.transcript = transcript;
      } else {
        if (!this.completedTranscripts.has(value.item_id) && this.completedTranscripts.size >= MAX_PENDING_COMMITS) return;
        this.completedTranscripts.set(value.item_id, transcript);
      }
      this.dispatchPending();
      return;
    }
    if (type === 'conversation.item.input_audio_transcription.failed'
      && typeof value.item_id === 'string' && value.item_id.length <= 256) {
      if (!this.pendingCommits.some(item => item.itemId === value.item_id || !item.itemId)) return;
      const pending = this.pendingCommits.find(item => item.itemId === value.item_id);
      if (pending) {
        pending.failed = true;
      } else {
        if (!this.failedTranscripts.has(value.item_id) && this.failedTranscripts.size >= MAX_PENDING_COMMITS) return;
        this.failedTranscripts.add(value.item_id);
      }
      this.dispatchPending();
    }
  }

  private dispatchPending(): void {
    for (;;) {
      const pending = this.pendingCommits[0];
      if (!pending?.itemId || pending.transcript === undefined && !pending.failed) return;
      this.pendingCommits.shift();
      if (this.processedItems.has(pending.itemId)) continue;
      this.processedItems.add(pending.itemId);
      this.completedTranscripts.delete(pending.itemId);
      this.failedTranscripts.delete(pending.itemId);
      if (pending.failed || !pending.transcript?.trim()) {
        this.send({ type: 'error', text: 'I could not hear that. Please try again.' });
        continue;
      }
      this.send({ type: 'transcript', text: pending.transcript, final: true });
      if (this.state !== 'active') continue;
      this.admitTurn(pending.turnId, pending.transcript);
    }
  }

  private admitTurn(turnId: string, text: string): void {
    if (this.state !== 'active' && !(this.state === 'ending' && this.gracefulEnding)) return;
    if (this.activeTurn) { this.queuedTurns.push({ turnId, text }); return; }
    const current = this.runTurn(turnId, text).catch(() => {
      if (this.state === 'active' || this.state === 'ending' && this.gracefulEnding) {
        this.send({ type: 'error', text: 'Reagent could not complete that turn.' });
      }
    }).finally(() => {
      if (this.activeTurn === current) this.activeTurn = undefined;
      if (this.state !== 'active' && !(this.state === 'ending' && this.gracefulEnding)) {
        this.queuedTurns.length = 0;
        return;
      }
      const next = this.queuedTurns.shift();
      if (next) this.admitTurn(next.turnId, next.text);
    });
    this.activeTurn = current;
  }

  private async runTurn(turnId: string, text: string): Promise<void> {
    if (this.state !== 'active' && !(this.state === 'ending' && this.gracefulEnding)) return;
    this.send({ type: 'thinking' });
    const reply = normaliseLiveVoiceRuntimeReply(await this.options.runtime.turn({ voiceId: this.voiceId, turnId, text }));
    if (this.state !== 'active' && !(this.state === 'ending' && this.gracefulEnding)) return;
    this.send({ type: 'reply', text: reply.text, ...(reply.handoffs ? { handoffs: reply.handoffs } : {}) });
    if (this.state !== 'active') return;
    const spoken = reply.handoffs?.length ? 'I’ve put the next step on screen.' : reply.text;
    if (spoken.trim()) {
      try { await this.speak(spoken); }
      catch {
        if (this.state === 'active') {
          this.send({ type: 'error', text: 'Voice playback was unavailable. The answer is on screen.' });
        }
      }
    }
    if (this.state === 'active') this.send({ type: 'idle' });
  }

  private async speak(text: string): Promise<void> {
    const apiKey = this.options.env.LIVE_VOICE_OPENAI_API_KEY!;
    const generation = ++this.speechGeneration;
    const socket = await openProviderSocket('https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini', apiKey);
    if (generation !== this.speechGeneration || this.state !== 'active') {
      socket.close(1000, 'Stale');
      return;
    }
    this.speech?.close(1000, 'Replaced');
    this.speech = socket;
    this.send({ type: 'speaking' });
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let audioBytes = 0;
      let responseCreated = false;
      const timer = setTimeout(() => finish(new Error('Speech generation timed out')), 30_000);
      const finish = (error?: Error) => {
        if (settled) return; settled = true; clearTimeout(timer);
        if (this.speech === socket) this.speech = undefined;
        if (error) { socket.close(1011, 'Speech failed'); reject(error); } else resolve();
      };
      socket.addEventListener('message', event => {
        const raw = messageText(event);
        if (!raw) return;
        let parsed: unknown;
        try { parsed = JSON.parse(raw); } catch { return; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        const value = parsed as Record<string, unknown>;
        if (value.type === 'session.updated' && !responseCreated) {
          responseCreated = true;
          socket.send(JSON.stringify({ type: 'response.create', response: {
            conversation: 'none', output_modalities: ['audio'],
            instructions: 'Read the supplied text exactly, without an introduction or explanation.',
            input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }],
          } }));
        } else if (value.type === 'response.output_audio.delta') {
          const bytes = decodeAudio(value.delta);
          if (!bytes) return;
          audioBytes += bytes.byteLength;
          if (audioBytes > MAX_SPEECH_BYTES) return finish(new Error('Speech generation exceeded its limit'));
          if (generation === this.speechGeneration && this.state === 'active' && this.browserOpen) {
            try { this.browser.send(bytes); } catch { this.browserOpen = false; this.finish(); }
          }
        } else if (value.type === 'response.done') {
          if (!completedLiveVoiceSpeechResponse(value.response)) {
            finish(new Error('Speech generation did not complete'));
          } else {
            finish();
            socket.close(1000, 'Complete');
          }
        } else if (value.type === 'error') finish(new Error('Speech generation failed'));
      });
      socket.addEventListener('close', () => finish(generation === this.speechGeneration
        ? new Error('Speech generation disconnected') : undefined));
      socket.addEventListener('error', () => finish(new Error('Speech generation failed')));
      socket.send(JSON.stringify({ type: 'session.update', session: {
        type: 'realtime', model: 'gpt-realtime-2.1-mini', output_modalities: ['audio'],
        instructions: 'Read supplied text exactly. Do not add commentary.',
        audio: { output: { format: { type: 'audio/pcm', rate: 24_000 }, voice: 'marin' } },
      } }));
    });
  }

  private interrupt(): void {
    this.speechGeneration += 1;
    const speech = this.speech;
    this.speech = undefined;
    if (speech) {
      try { speech.send(JSON.stringify({ type: 'response.cancel' })); } catch { /* Connection may already be closed. */ }
      speech.close(1000, 'Interrupted');
    }
    this.send({ type: 'idle' });
  }

  private finish(): void {
    if (this.finalising || this.state === 'closed') return;
    if (this.state === 'opening' || this.state === 'starting') {
      this.state = 'ending';
      this.generation += 1;
      this.finalising = this.options.runtime.stop({ voiceId: this.voiceId }).catch(() => undefined)
        .then(() => this.close(false));
      return;
    }
    this.state = 'ending';
    this.gracefulEnding = true;
    this.generation += 1;
    this.interrupt();
    this.bufferedAudio = false;
    this.pendingCommits.length = 0;
    try { this.provider?.send(JSON.stringify({ type: 'input_audio_buffer.clear' })); } catch { /* Provider may already be closed. */ }
    this.provider?.close(1000, 'Voice ended');
    this.provider = undefined;
    this.send({ type: 'draining' });
    const generation = this.generation;
    this.finalising = this.drain(generation).catch(() => this.abort('Voice ended before the current task could settle.'));
  }

  private async drain(generation: number): Promise<void> {
    const deadline = Date.now() + MAX_DRAIN_MS;
    for (;;) {
      const active = this.activeTurn;
      if (!active) break;
      await this.beforeDrainDeadline(() => active, deadline);
      if (generation !== this.generation || this.state !== 'ending' || !this.gracefulEnding) return;
    }
    if (generation !== this.generation || this.state !== 'ending' || !this.gracefulEnding) return;
    this.state = 'draining';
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
    if (this.stopping) return this.stopping;
    this.state = 'ending';
    this.gracefulEnding = false;
    this.generation += 1;
    this.interrupt();
    this.bufferedAudio = false;
    this.pendingCommits.length = 0;
    this.queuedTurns.length = 0;
    try { this.provider?.send(JSON.stringify({ type: 'input_audio_buffer.clear' })); } catch { /* Provider may already be closed. */ }
    this.provider?.close(1000, 'Voice stopped');
    this.provider = undefined;
    this.stopping = this.options.runtime.stop({ voiceId: this.voiceId }).catch(() => undefined).then(async () => {
      this.send({ type: 'done' });
      await this.close(false);
    });
    return this.stopping;
  }

  private fail(text: string): void {
    this.send({ type: 'error', text });
  }

  private async abort(text: string): Promise<void> {
    this.send({ type: 'error', text });
    await this.close(true);
  }

  async close(stopRuntime: boolean, error?: string): Promise<void> {
    if (this.state === 'closed') return;
    if (error) this.send({ type: 'error', text: error });
    this.state = 'closed';
    this.gracefulEnding = false;
    this.generation += 1;
    this.speechGeneration += 1;
    if (this.authorityTimer) clearInterval(this.authorityTimer);
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.maximumTimer) clearTimeout(this.maximumTimer);
    this.provider?.close(1000, 'Closed');
    this.speech?.close(1000, 'Closed');
    this.browserOpen = false;
    try { this.browser.close(1000, 'Closed'); } catch { /* Already closed. */ }
    if (stopRuntime) await this.options.runtime.stop({ voiceId: this.voiceId }).catch(() => undefined);
    this.completedTranscripts.clear();
    this.failedTranscripts.clear();
    this.failedCommitEvents.clear();
    this.pendingCommits.length = 0;
    this.queuedTurns.length = 0;
    this.options.onClosed();
  }
}
