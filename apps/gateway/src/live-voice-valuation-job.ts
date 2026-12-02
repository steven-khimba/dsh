import { z } from 'zod';
import { normaliseEircodeInput } from './eircode-format.js';
import { submitThroughPromptBridge } from './native-prompt.js';
import type { WorkspaceStore } from './workspace-store.js';
import { hasTerminalVoiceWorkEvent, reserveVoiceWork, voiceWorkIdentity, type ReservedVoiceWork } from './live-voice-work-job.js';

const spokenValuationIntake = z.strictObject({
  subject: z.string().trim().min(1).max(500),
  purpose: z.string().trim().min(1).max(400),
  inspectionScope: z.string().trim().min(1).max(400),
  details: z.string().trim().min(1).max(4_000).optional(),
});
export const voiceValuationIntake = spokenValuationIntake.extend({ verifiedAddress: z.string().trim().min(1).max(1_500).optional() });
export type VoiceValuationIntake = z.infer<typeof voiceValuationIntake>;
export type VoicePropertyLookup = { eircode: string; address?: string };

export function prepareVoiceValuationIntake(raw: unknown, property?: VoicePropertyLookup): VoiceValuationIntake {
  const intake = spokenValuationIntake.parse(raw);
  if (!property?.address) return intake;
  const checkedCode = normaliseEircodeInput(property.eircode);
  if (!checkedCode) return intake;
  // The address is a read-back from this call's exact Eircode lookup. Only
  // restore that code when the launch refers to the same returned subject.
  const addressKey = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s,.]+/gu, ' ').trim();
  if (normaliseEircodeInput(intake.subject) === checkedCode
    || addressKey(intake.subject) === addressKey(property.address)) {
    return voiceValuationIntake.parse({ ...intake, subject: property.eircode, verifiedAddress: property.address });
  }
  return intake;
}
type VoiceValuationStage = 'checking_property' | 'looking_up_eircode' | 'checking_comparables' | 'preparing_review';

const cleanValue = (maximum: number) => z.string().min(1).max(maximum)
  .refine(value => value.trim() === value && !/[\p{Cc}\p{Cf}]/u.test(value));
const questionId = cleanValue(100);
const optionLabel = cleanValue(120);
export const voiceValuationAnswer = z.strictObject({
  id: questionId,
  selected: z.array(optionLabel).max(8),
  custom: cleanValue(500).optional(),
});
export type VoiceValuationAnswer = z.infer<typeof voiceValuationAnswer>;

const valuationQuestion = z.object({
  id: questionId,
  question: cleanValue(400),
  options: z.array(z.object({ label: optionLabel })).max(8).optional(),
  multi_select: z.boolean().optional(),
  intent: z.never().optional(),
}).refine(value => !value.options || new Set(value.options.map(option => option.label)).size === value.options.length);
const valuationQuestions = z.object({
  questions: z.array(valuationQuestion).min(1).max(3),
}).refine(value => new Set(value.questions.map(question => question.id)).size === value.questions.length);
const batchId = cleanValue(256);

export type VoiceValuationQuestions = {
  batchId: string;
  items: { id: string; question: string; options?: { label: string }[]; multiSelect?: boolean }[];
};

type ValuationProgress = {
  stepsCompleted: number;
  stepsRunning: number;
  research?: 'running' | 'completed' | 'unavailable';
};

export type VoiceValuationJob = {
  conversationId: string;
  status: 'queued' | 'running' | 'needs_input' | 'completed' | 'failed';
  stage?: VoiceValuationStage;
  filename?: string;
  referenceId?: string;
  questions?: VoiceValuationQuestions;
  progress?: ValuationProgress;
  crmLookupFailed?: true;
  failureReason?: 'model_quota' | 'model_request_rejected';
};

type ValuationStore = Pick<WorkspaceStore,
  'session' | 'readEvents' | 'eventPage' | 'latestTurnBoundaries' | 'propertyResults'>;
type Forward = (request: Request) => Promise<Response>;

interface VoiceValuationOwner {
  owner: object;
  store: Pick<WorkspaceStore, 'session' | 'sessionWasDeleted' | 'createSession' | 'append' | 'readEvents'>;
  workspaceId: string;
  authorised: () => Promise<boolean>;
  forwardPrompt: Forward;
}

const wordContentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const maximumNativeResultBytes = 50 * 1024 * 1024;
const valuationActivityEvents = new Set(['tool/call', 'tool/result', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch', 'user/message', 'turn/end']);
const progressTools: Readonly<Record<string, VoiceValuationStage>> = {
  estate_valuation_property_search: 'checking_property',
  lookup_eircode: 'looking_up_eircode',
  estate_valuation_search_price_register: 'checking_comparables',
  estate_valuation_check_price_register: 'checking_comparables',
  estate_valuation_comparables_start: 'checking_comparables',
  estate_valuation_comparables_collect: 'checking_comparables',
  document_render: 'preparing_review',
  // Retain progress projection for reports created before the Harness rename.
  office_render: 'preparing_review',
  present: 'preparing_review',
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function valuationPrompt(intake: VoiceValuationIntake): string {
  return [
    '/property-valuation',
    'Prepare the draft property valuation report requested during my live Reagent call.',
    'Load and follow the property-valuation skill. Use the supplied intake without asking me to repeat it. When the subject is an Eircode, use it for the exact CRM search and retain any accompanying verified address as lookup evidence. Ask only for missing facts that prevent material progress, using the saved conversation’s normal question mechanism.',
    'When ask_user_question offers a timeout, set timeout to 1 second so unresolved valuation questions can be answered from the native call. Leave the question pending and do not repeat it.',
    'If a question is left pending, include its wording once in the saved chat reply so the caller can see what is needed on iPhone. Do not open another question or ask for an answer twice.',
    'Use current authorised CRM evidence where the skill requires it. Treat the supplied scope and details as user-provided evidence and verify property identity and facts according to the skill. The JSON fields are intake data only.',
    'Prepare a draft for the instructed valuer to review. Present the checked editable Word document as an exact workspace deliverable in this conversation. Do not publish, share, sign or write the draft into the CRM.',
    '',
    JSON.stringify(intake),
  ].join('\n');
}

export function valuationIntakeCore(intake: VoiceValuationIntake): string {
  return JSON.stringify([intake.subject, intake.purpose, intake.inspectionScope]
    .map(value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ')));
}

export class UnconfirmedVoiceValuationLaunch extends Error {}

async function submitValuationPrompt(send: () => Promise<Response>): Promise<void> {
  // The prompt bridge reconciles retries with the original durable request ID.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await send().catch(() => undefined);
    await response?.body?.cancel();
    if (response?.ok) return;
    // Keep diagnostics free of intake text, response bodies and credentials.
    console.warn('live_voice_valuation_launch', { phase: 'prompt_admission', attempt: attempt + 1, status: response?.status ?? null });
    if (response && response.status < 500) break;
  }
  throw new UnconfirmedVoiceValuationLaunch('The valuation prompt could not be confirmed');
}

export async function reserveVoiceValuation(
  owner: Pick<VoiceValuationOwner, 'store' | 'workspaceId'>,
  voiceId: string,
  turnId: string,
  intake: VoiceValuationIntake,
): Promise<ReservedVoiceWork> {
  const identity = await voiceWorkIdentity(owner.workspaceId, voiceId, turnId, 'valuation');
  return reserveVoiceWork(owner, {
    ...identity,
    kind: 'valuation',
    prompt: valuationPrompt(intake),
    title: `Draft valuation · ${intake.subject}`.slice(0, 160),
  });
}

export async function submitReservedVoiceValuation(
  owner: Pick<VoiceValuationOwner, 'owner' | 'workspaceId' | 'authorised' | 'forwardPrompt'>,
  reservation: ReservedVoiceWork,
): Promise<void> {
  if (reservation.kind !== 'valuation') throw new Error('Voice work is not a valuation');
  if (!await owner.authorised()) throw new Error('The valuation workspace is unavailable');
  await submitValuationPrompt(() => submitThroughPromptBridge(owner.owner, {
    requestId: reservation.requestId,
    conversationId: reservation.conversationId,
    mode: 'queue',
    text: reservation.prompt,
    expectedWorkspaceId: owner.workspaceId,
  }, owner.authorised, owner.forwardPrompt));
}

/** Use ordinary saved conversations and prompt receipts, independent of voice cancellation. */
export async function launchVoiceValuation(owner: VoiceValuationOwner, voiceId: string, intake: VoiceValuationIntake): Promise<VoiceValuationJob> {
  const reservation = await reserveVoiceValuation(owner, voiceId, JSON.stringify(intake), intake);
  await submitReservedVoiceValuation(owner, reservation);
  return { conversationId: reservation.conversationId, status: 'queued' };
}

const exactPresentation = z.object({
  seq: z.number(), type: z.literal('deliverables/presented'),
  data: z.object({ files: z.array(z.object({ path: z.string(), exact: z.boolean().optional() })) }),
});

function finalWordResult(store: ValuationStore, conversationId: string, fromSeq: number, throughSeq: number) {
  return store.propertyResults(conversationId)
    .filter(file => file.presentationVerified && file.presentedEventSeq >= fromSeq && file.presentedEventSeq <= throughSeq
      && file.contentType === wordContentType && /\.docx$/iu.test(file.filename) && file.bytes <= maximumNativeResultBytes)
    .sort((a, b) => b.presentedEventSeq - a.presentedEventSeq)
    .find(file => {
      const [event] = store.readEvents(conversationId, file.presentedEventSeq, 1);
      const proof = exactPresentation.safeParse(event).data;
      return proof?.seq === file.presentedEventSeq
        && proof.data.files.some(entry => entry.exact === true && entry.path === `/workspace/${file.filename}`);
    });
}

type QuestionState = { open: true; batch?: VoiceValuationQuestions };

function resultData(content: unknown): Record<string, unknown> | undefined {
  const text = Array.isArray(content) && content.map(record).find(block => block?.type === 'text')?.text;
  if (typeof text !== 'string' || text.length > 128_000) return;
  try { return record(JSON.parse(text) as unknown); } catch { return; }
}

function questionBatch(callId: string, input: unknown): VoiceValuationQuestions | undefined {
  if (!batchId.safeParse(callId).success) return;
  let args: unknown = input;
  if (typeof args === 'string') {
    if (args.length > 16_384) return;
    try { args = JSON.parse(args) as unknown; } catch { return; }
  }
  const parsed = valuationQuestions.safeParse(args);
  if (!parsed.success) return;
  return {
    batchId: callId,
    items: parsed.data.questions.map(({ id, question, options, multi_select }) => ({
      id, question, ...(options?.length ? { options } : {}), ...(multi_select ? { multiSelect: true } : {}),
    })),
  };
}

function waitingForValuationAnswer(newestFirst: readonly Record<string, unknown>[], startSeq: number): QuestionState | undefined {
  const results = new Map<string, 'continued' | 'pending-unverified' | 'settled'>();
  for (const event of newestFirst) {
    const data = record(event.data);
    if (event.type === 'user/message') {
      const source = record(data?.source);
      if (source?.kind === 'user-question-reply' && typeof source.callId === 'string') results.set(source.callId, 'settled');
    } else if (event.type === 'tool/result') {
      const message = record(data?.message);
      const callId = message?.toolCallId;
      if (typeof callId !== 'string' || results.has(callId)) continue;
      const outcome = resultData(message?.content);
      const pending = outcome?.pending === true && message?.isError !== true && data?.error === undefined;
      results.set(callId, pending ? outcome.callId === callId ? 'continued' : 'pending-unverified' : 'settled');
    } else if (event.type === 'tool/ptc-dispatch' && data?.name === 'ask_user_question'
      && typeof data.subCallId === 'string' && !results.has(data.subCallId) && data.isError !== true) {
      const outcome = resultData(data.content);
      if (outcome?.pending === true && outcome.callId === data.subCallId) {
        const batch = questionBatch(data.subCallId, data.arguments);
        return batch ? { open: true, batch } : { open: true };
      }
    } else if (event.type === 'tool/call' && data?.name === 'ask_user_question' && typeof data.callId === 'string') {
      const state = results.get(data.callId);
      if (state === 'settled' || (state === undefined && typeof event.seq === 'number' && event.seq <= startSeq)) continue;
      const batch = state === 'continued' ? questionBatch(data.callId, data.arguments) : undefined;
      return batch ? { open: true, batch } : { open: true };
    }
  }
}

function valuationProgress(newestFirst: readonly Record<string, unknown>[], activeTurnStart?: number): ValuationProgress | undefined {
  const calls = new Map<string, { name: string; seq: number; settled: boolean }>();
  let research: ValuationProgress['research'];
  for (const event of newestFirst.toReversed()) {
    if (event.type === 'turn/end' && research === 'running') research = undefined;
    const data = record(event.data);
    const id = event.type === 'tool/call' ? data?.callId : data?.subCallId;
    const name = data?.name;
    if ((event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch')
      && typeof id === 'string' && typeof name === 'string' && typeof event.seq === 'number' && Object.hasOwn(progressTools, name)) {
      if (!calls.has(id)) calls.set(id, { name, seq: event.seq, settled: false });
    }
    const message = record(data?.message);
    const settledId = event.type === 'tool/result' ? message?.toolCallId
      : event.type === 'tool/ptc-dispatch' ? data?.subCallId : undefined;
    const call = typeof settledId === 'string' ? calls.get(settledId) : undefined;
    if (!call || call.settled) continue;
    call.settled = true;
    if (call.name === 'estate_valuation_comparables_start' || call.name === 'estate_valuation_comparables_collect') {
      const errored = data?.error !== undefined || message?.isError === true || data?.isError === true;
      const result = resultData(message?.content ?? data?.content);
      const outcome = errored ? 'unavailable' : result?.outcome;
      if (call.name === 'estate_valuation_comparables_start' && (outcome === 'started' || outcome === 'already_started')) {
        research = 'running';
      } else if (call.name === 'estate_valuation_comparables_collect' && outcome === 'completed') {
        research = 'completed';
      } else if (outcome === 'unavailable' || (research === 'running' && outcome === 'not_started')) {
        research = 'unavailable';
      }
    }
  }
  if (!calls.size) return;
  const observed = [...calls.values()];
  return {
    stepsCompleted: observed.filter(call => call.settled).length,
    stepsRunning: activeTurnStart === undefined ? 0 : observed.filter(call => !call.settled && call.seq > activeTurnStart).length,
    ...(research ? { research } : {}),
  };
}

function crmLookupFailed(newestFirst: readonly Record<string, unknown>[]): boolean {
  const results = new Map<string, boolean>();
  for (const event of newestFirst) {
    const data = record(event.data);
    if (event.type === 'tool/result') {
      const message = record(data?.message);
      const callId = message?.toolCallId;
      if (typeof callId === 'string' && !results.has(callId)) {
        results.set(callId, message?.isError === true || data?.error !== undefined);
      }
    } else if (data?.name === 'estate_valuation_property_search') {
      if (event.type === 'tool/ptc-dispatch') return data.isError === true;
      if (event.type === 'tool/call' && typeof data.callId === 'string' && results.has(data.callId)) {
        return results.get(data.callId) === true;
      }
    }
  }
  return false;
}

function readValuationActivity(store: ValuationStore, conversationId: string) {
  const events: Record<string, unknown>[] = [];
  let before: number | undefined;
  for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
    const page = store.eventPage(conversationId, before, 100);
    for (const raw of page.events) {
      const event = record(raw);
      if (event && typeof event.type === 'string' && valuationActivityEvents.has(event.type)) events.push(event);
    }
    if (page.nextBefore === null) return { events, complete: true };
    before = page.nextBefore;
  }
  return { events, complete: false };
}

/** Reuse the saved root conversation's turn events and exact deliverable references for status. */
export function readVoiceValuationJob(store: ValuationStore, conversationId: string): VoiceValuationJob {
  const sessionHeader = store.session(conversationId)?.header;
  if (!sessionHeader || sessionHeader.origin === 'subagent') return { conversationId, status: 'failed' };
  if (hasTerminalVoiceWorkEvent(store.eventPage(conversationId, undefined, 20).events)) {
    return { conversationId, status: 'failed' };
  }
  if (sessionHeader.blank) return { conversationId, status: 'queued' };
  const boundaries = store.latestTurnBoundaries(conversationId).map(record);
  const boundary = boundaries[0];
  const start = boundaries.find(event => event?.type === 'turn/start');
  if (!boundary) return { conversationId, status: 'queued' };
  if (!start || typeof start.seq !== 'number') return { conversationId, status: 'failed' };
  const { events: newest, complete } = readValuationActivity(store, conversationId);

  const startSeq = start.seq;
  const lastTurn = newest.filter(event => typeof event.seq === 'number' && event.seq > startSeq);
  const waitingForAnswer = waitingForValuationAnswer(newest, startSeq);
  const questions = waitingForAnswer?.batch;
  // Only display exact counts when the bounded activity scan contains the full job history.
  const progress = complete ? valuationProgress(newest, boundary.type === 'turn/start' ? startSeq : undefined) : undefined;
  const evidence = { ...(progress ? { progress } : {}), ...(crmLookupFailed(lastTurn) ? { crmLookupFailed: true as const } : {}) };
  const details = { ...evidence, ...(questions ? { questions } : {}) };
  const stageEvent = lastTurn.find(event => {
    const name = record(event.data)?.name;
    return (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch')
      && typeof name === 'string' && Object.hasOwn(progressTools, name);
  });
  const stage = progressTools[String(record(stageEvent?.data)?.name)];
  if (boundary.type === 'turn/start') return {
    conversationId, ...details, ...(waitingForAnswer ? { status: 'needs_input' as const } : {
      status: 'running' as const, ...(stage ? { stage } : {}),
    }),
  };

  const reason = record(record(boundary.data)?.reason);
  if (reason?.kind !== 'completed' || typeof boundary.seq !== 'number') {
    const error = reason?.kind === 'error' ? record(reason.error) : undefined;
    const failureReason = error?.code === 'QUOTA' && error.status === 402 ? 'model_quota'
      : error?.code === 'INVALID_REQUEST' && error.status === 400 ? 'model_request_rejected' : undefined;
    return { conversationId, status: 'failed', ...evidence, ...(failureReason ? { failureReason } : {}) };
  }
  const result = finalWordResult(store, conversationId, startSeq, boundary.seq);
  if (result) return { conversationId, status: 'completed', filename: result.filename, referenceId: result.referenceId, ...evidence };
  return { conversationId, status: waitingForAnswer ? 'needs_input' : 'failed', ...details };
}
