import { z } from 'zod';
import type { VoiceChatHistoryRequest, VoiceChatHistoryResult } from './live-voice-chat-history.js';
import { voiceValuationAnswer, type VoiceValuationAnswer, type VoiceValuationIntake, type VoiceValuationJob } from './live-voice-valuation-job.js';
import type { LiveVoiceTranscriptSink } from './live-voice-transcript-capture.js';
import type { LiveVoiceToolWait } from './live-voice-tool-wait.js';
import type { VoiceWorkJob } from './live-voice-work-job.js';
import type { RuntimeReply, workspaceProgress } from './live-voice-workspace-updates.js';
import type { Env } from './types.js';

const MAX_AUDIO_FRAME_BYTES = 64 * 1024;
export const MAX_ACTIVE_MS = 10 * 60 * 1000;
export const MAX_DRAIN_MS = 2 * 60 * 1000;
export const IDLE_MS = 90 * 1000;
export const AUTHORITY_MS = 30 * 1000;
export const MAX_TURNS = 64;
export const MAX_COMMIT_ATTEMPTS = 128;
export const MAX_PENDING_COMMITS = 8;
export const MAX_SPEECH_BYTES = 24_000 * 2 * 2 * 60;
export const MAX_GREETING_BYTES = 24_000 * 2 * 12;
export const MAX_CONTEXT_ITEMS = 48;
export const MAX_PLAYBACK_SEGMENTS = 32;
export const PROVIDER_COMMIT_MS = 8_000;
export const PROVIDER_RESPONSE_IDLE_MS = 15_000;
export const PROVIDER_RESPONSE_MAX_MS = 120_000;
export const PROVIDER_WATCHDOG_REFRESH_MS = 2_000;
export const WORKSPACE_AUDIO_REPLY_CHARS = 3_000;
export const TRANSCRIPT_GRACE_MS = 2_500;
export const MAX_HANG_UP_PLAYBACK_MS = 7_000;

const clientEvent = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('start'),
    workspaceId: z.string().regex(/^[a-f0-9]{32}$/u),
    organisationId: z.string().min(1).max(128),
    sourceSessionId: z.string().min(1).max(256).optional(),
    greet: z.literal(true).optional(),
    transcription: z.literal(true).optional(),
    serverTurns: z.literal(true).optional(),
    addressReview: z.literal(true).optional(),
    valuationJobs: z.literal(true).optional(),
    focusedCapture: z.literal(true).optional(),
  }).strict(),
  z.object({ type: z.literal('commit') }).strict(),
  z.object({ type: z.literal('capture_gap') }).strict(),
  z.strictObject({
    type: z.literal('playback_rendered'), playbackSegment: z.uuid(),
    renderDelayMs: z.number().int().min(0).max(10_000),
    route: z.enum(['speaker', 'receiver', 'bluetooth', 'wired', 'other']),
  }),
  z.strictObject({ type: z.literal('microphone_status'), muted: z.boolean() }),
  z.object({
    type: z.literal('interrupt'), playedMs: z.number().int().min(0).max(120_000).optional(),
    beforePlayback: z.literal(true).optional(), playbackSegment: z.uuid().optional(),
  }).strict(),
  z.strictObject({
    type: z.literal('address_choice'), addressReviewId: z.uuid(), addressChoice: z.enum(['confirm', 'correct']),
  }),
  z.strictObject({
    type: z.literal('valuation_answer'),
    conversationId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
    batchId: z.string().min(1).max(256),
    answers: z.array(voiceValuationAnswer.refine(
      answer => answer.selected.length > 0 || answer.custom !== undefined,
    )).min(1).max(3),
  }),
  z.strictObject({ type: z.literal('focus_capture'), intakeId: z.uuid(), action: z.enum(['begin', 'end', 'cancel']) }),
  z.strictObject({ type: z.literal('eircode_submit'), intakeId: z.uuid(), eircode: z.string().trim().min(1).max(32) }),
  z.strictObject({ type: z.literal('eircode_recovery_decline'), intakeId: z.uuid() }),
  z.object({ type: z.literal('end') }).strict(),
  z.object({ type: z.literal('stop') }).strict(),
]);

export type ClientEvent = z.infer<typeof clientEvent>;
export type AddressChoiceEvent = Extract<ClientEvent, { type: 'address_choice' }>;
export type AddressReview = { id: string; address: string };
export type LiveVoiceEvent = {
  type: 'ready' | 'thinking' | 'reply' | 'speaking' | 'idle' | 'draining' | 'done' | 'error' | 'working'
    | 'speech_candidate' | 'speech_rejected' | 'speech_started' | 'speech_stopped' | 'address_review_closed';
  text?: string;
  playbackTiming?: true;
  playbackEvidence?: true;
  serverTurns?: true;
  microphoneStatus?: true;
  focusedCapture?: true;
  playbackSegment?: string;
  handoffs?: RuntimeReply['handoffs'];
  workspacePending?: boolean;
  activitySound?: boolean;
} | { type: 'address_review'; addressReview: AddressReview }
  | { type: 'property_intake'; active: boolean }
  | { type: 'eircode_recovery'; intakeId: string; available: boolean; message?: string }
  | { type: 'focus_capture'; intakeId: string; state: 'capturing' | 'idle' | 'unavailable' }
  | { type: 'valuation_job'; valuationJob: VoiceValuationJob }
  | { type: 'valuation_answer_result'; conversationId: string; batchId: string; accepted: boolean; message?: string };

export interface LiveVoiceRuntime {
  start(input: { voiceId: string; workspaceId: string; organisationId: string; sourceSessionId?: string }): Promise<void | 'daily-limit'>;
  turn(input: { voiceId: string; turnId: string; text: string; signal?: AbortSignal }): Promise<RuntimeReply>;
  chatHistory?(input: { voiceId: string; request: VoiceChatHistoryRequest }): Promise<VoiceChatHistoryResult>;
  progress?(input: { voiceId: string; turnId: string }): Promise<z.infer<typeof workspaceProgress>>;
  startWork?(input: { voiceId: string; turnId: string; text: string }): Promise<VoiceWorkJob>;
  workStatus?(input: { voiceId: string; conversationId: string }): Promise<VoiceWorkJob>;
  startValuation?(input: { voiceId: string; turnId: string; intake: VoiceValuationIntake }): Promise<VoiceValuationJob>;
  valuationStatus?(input: { voiceId: string; conversationId: string }): Promise<VoiceValuationJob>;
  answerValuation?(input: { voiceId: string; conversationId: string; batchId: string; answers: VoiceValuationAnswer[] }): Promise<boolean>;
  end(input: { voiceId: string }): Promise<{ draining: boolean }>;
  stop(input: { voiceId: string }): Promise<void>;
}

export interface LiveVoiceConnectionOptions {
  env: Env;
  runtime: LiveVoiceRuntime;
  authorised: () => Promise<boolean>;
  onClosed: () => void;
  responseHeaders?: HeadersInit;
  nativeGreeting?: true;
  transcript?: (voiceId: string) => LiveVoiceTranscriptSink;
}

export function makeAddressReview(address: string): AddressReview | undefined {
  if (!address.trim() || address.length > 512 || /[\p{Cc}\p{Cf}]/u.test(address)) return;
  return { id: crypto.randomUUID(), address };
}

const addressChoiceText = {
  confirm: 'Yes, that is the correct property address.',
  correct: 'That is the wrong property address. Please ask me for the correct address or Eircode.',
} as const;
const addressChoiceTranscript = { confirm: '[Confirmed address on screen]', correct: '[Selected Correct address on screen]' } as const;

export function buildAddressChoiceTurn(choice: AddressChoiceEvent['addressChoice'], index: number) {
  const id = 'item_' + crypto.randomUUID().replaceAll('-', '').slice(0, 20);
  const commit: PendingCommit = {
    id, startedAt: Date.now(), index, acknowledged: Promise.resolve(), acknowledge() {},
    ...(choice === 'correct' ? { addressCorrection: true } : { addressConfirmed: true }),
  };
  return {
    commit,
    transcriptText: addressChoiceTranscript[choice],
    message: {
      type: 'conversation.item.create', event_id: crypto.randomUUID(),
      item: { id, type: 'message', role: 'user', content: [{ type: 'input_text', text: addressChoiceText[choice] }] },
    },
  };
}

export function parseLiveVoiceClientEvent(value: string): ClientEvent | undefined {
  if (value.length > 8192) return undefined;
  try {
    const parsed = clientEvent.safeParse(JSON.parse(value)).data;
    return value.length <= 2048 || parsed?.type === 'valuation_answer' ? parsed : undefined;
  }
  catch { return undefined; }
}

export function validLiveVoiceAudioFrame(value: unknown): value is ArrayBuffer {
  return value instanceof ArrayBuffer && value.byteLength > 0 && value.byteLength <= MAX_AUDIO_FRAME_BYTES && value.byteLength % 2 === 0;
}

export function encodeAudio(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = '';
  for (let offset = 0; offset < view.length; offset += 0x8000) {
    binary += String.fromCharCode(...view.subarray(offset, Math.min(view.length, offset + 0x8000)));
  }
  return btoa(binary);
}

export type PendingCommit = {
  id: string; startedAt: number; index: number; interrupted?: boolean;
  addressCorrection?: true;
  addressConfirmed?: true;
  speechEndedAt?: number;
  providerSpeechMs?: number;
  typedEircode?: string;
  eircodeIntakeId?: string;
  eircodeGeneration?: number;
  eircodeReply?: string;
  addressFallback?: true;
  acknowledged: Promise<void>; acknowledge(): void;
};
export type AcceptedTurn = PendingCommit & { itemId: string; acceptedAt: number };
export type Playback = { segment: string; turnId: string; itemId: string; contentIndex: number; bytes: number };
export type ActiveGreeting = {
  commandId: string;
  responseId?: string;
  timer: ReturnType<typeof setTimeout>;
  audioBytes: number;
  startedAt: number;
  firstAudioAt?: number;
};
export type ActiveTurn = AcceptedTurn & {
  settle(): void;
  settled: Promise<void>;
  responseCommandId?: string;
  responseId?: string;
  responseTimer?: ReturnType<typeof setTimeout>;
  responseStartedAt?: number;
  responseAcknowledgedAt?: number;
  responseCancelRequested?: true | string; // True for a scoped cancel, otherwise the speculative command ID.
  propertyConfirmed?: true;
  watchdogRefreshedAt?: number;
  toolPending?: boolean;
  workspaceWait?: LiveVoiceToolWait;
  workspaceQuery?: AbortController;
  workAdmission?: true;
  workAccepted?: true;
  addressLookup?: AbortController;
  toolRoute?: 'navigation' | 'workspace' | 'history';
  historyContextStart?: number;
  toolCallId?: string;
  toolWork?: Promise<void>;
  toolStartedAt?: number;
  toolFinishedAt?: number;
  toolSucceeded?: boolean;
  answerAudioAt?: number;
  firstAudioAt?: number;
  audioBytes: number;
  interrupted?: boolean;
  continuation?: boolean;
  items: string[];
};
export type TurnOutcome = 'completed' | 'interrupted' | 'failed' | 'closed' | 'timed-out';
export type VoiceEndTrigger = 'client_end' | 'client_disconnected' | 'provider_disconnected' | 'idle_limit' | 'time_limit' | 'audio_limit' | 'assistant_hang_up';
