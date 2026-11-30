import { z } from 'zod';
import { projectNativeTimeline, type NativeTimelineMessage, type NativeTimelineResult } from './native-workspace-history.js';
import { isLiveVoiceIdentity } from './live-voice-identity.js';
import { readVoiceValuationJob, voiceValuationIntake, type VoiceValuationIntake, type VoiceValuationJob } from './live-voice-valuation-job.js';
import type { PropertyResultReference, WorkspaceStore } from './workspace-store.js';

const query = z.string().trim().min(1).max(300).optional();
const conversationId = z.string().trim().min(1).max(256).optional();
export const voiceChatHistoryRequest = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('latest_chat'), query }),
  z.strictObject({ mode: z.literal('latest_call'), query }),
  z.strictObject({ mode: z.literal('search'), query: z.string().trim().min(1).max(300), latest: z.boolean().optional() }),
  z.strictObject({ mode: z.literal('conversation'), conversationId, query }),
]);
export type VoiceChatHistoryRequest = z.infer<typeof voiceChatHistoryRequest>;
export interface VoiceChatHistoryScope {
  sourceSessionId?: string;
  recentMatchId?: string;
  allowedConversationIds?: ReadonlySet<string>;
}

type ConversationKind = 'chat' | 'call';
type Candidate = { conversationId: string; title: string; kind: ConversationKind; updatedAt: number };
type VisibleMessage = { role: 'user' | 'assistant'; text: string };
export type VoiceChatHistoryResult =
  | { status: 'found'; conversation: Candidate & { messages: VisibleMessage[]; results: { filename: string }[];
    valuation?: VoiceValuationJob['status']; valuationSubject?: string; valuationPurpose?: string }; searchIncomplete: boolean }
  | { status: 'multiple'; candidates: Candidate[]; searchIncomplete: boolean }
  | { status: 'not_found'; searchIncomplete: boolean };

const maximumSessions = 500;
const searchEventsPerSession = 30;
const maximumBodySearchSessions = 40;
const outputEvents = 50;
const maximumMessages = 10;
const maximumMessageCharacters = 1_200;
const maximumTotalCharacters = 6_000;
// The intake permits 5,300 characters across its fields, each of which can
// use a six-character JSON escape. Leave room for field names and punctuation.
const maximumIntakeJSONCharacters = 32_000;
const stopWords = new Set(['a', 'about', 'and', 'chat', 'conversation', 'did', 'in', 'last', 'my', 'of', 'our',
  'previous', 'started', 'that', 'the', 'we', 'were', 'what', 'with']);

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function normalise(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('en-IE').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function terms(value: string | undefined): string[] {
  if (!value) return [];
  return [...new Set(normalise(value).split(' ').filter(term => term.length > 1 && !stopWords.has(term)))].slice(0, 12);
}

type Eligible = Candidate & { eventCount: number };
type Evidence = {
  session: Eligible;
  events: unknown[];
  replaced: ReadonlySet<number>;
  introIntake?: VoiceValuationIntake | null;
};

function eligibleSessions(store: WorkspaceStore): { sessions: Eligible[]; capped: boolean } {
  const all = store.listSessions();
  const metadata = store.voiceHistoryMetadata();
  const sessions = all.slice(-maximumSessions).flatMap(session => {
    const id = session.header.id;
    if (session.header.origin === 'subagent' || session.header.blank === true || isLiveVoiceIdentity(id)) return [];
    const call = session.header.voiceTranscript === true;
    const status = metadata.get(id);
    if (call && !['complete', 'incomplete'].includes(status?.transcriptStatus ?? '')) return [];
    const createdAt = Number.isSafeInteger(session.header.createdAt) ? session.header.createdAt as number : 0;
    return [{ conversationId: id, title: (session.title || 'Untitled conversation').slice(0, 300),
      kind: call ? 'call' as const : 'chat' as const,
      updatedAt: status?.updatedAt ?? createdAt, eventCount: session.eventCount }];
  }).sort((left, right) => right.updatedAt - left.updatedAt || right.conversationId.localeCompare(left.conversationId));
  return { sessions, capped: all.length > maximumSessions };
}

function safeMessage(message: NativeTimelineMessage): VisibleMessage | undefined {
  const text = message.text.trim();
  // Skill commands may contain runtime instructions. Report the verified
  // workflow fact without copying their body into another model context.
  if (!text || message.captureUnavailable || message.voiceTranscriptIncomplete
    || message.role === 'user' && /^\//u.test(text)) return;
  return { role: message.role, text: text.slice(0, maximumMessageCharacters) };
}

function messageSequence(value: unknown): number | undefined {
  const event = record(value);
  return event?.surfaceOp === 'append' && (event.type === 'user/message' || event.type === 'assistant/message')
    && Number.isSafeInteger(event.seq) && (event.seq as number) >= 0 ? event.seq as number : undefined;
}

function loadEvidence(store: WorkspaceStore, session: Eligible): Evidence {
  const events = store.eventPage(session.conversationId, undefined, outputEvents).events;
  const sequences = events.flatMap(event => {
    const seq = messageSequence(event);
    return seq === undefined ? [] : [seq];
  });
  return {
    session, events,
    replaced: sequences.length ? store.replacedMessageSequences(session.conversationId, sequences) : new Set(),
  };
}

function projected(evidence: Evidence, events: readonly unknown[], results: readonly PropertyResultReference[] = []) {
  return projectNativeTimeline(events, results, () => evidence.replaced);
}

function savedValuationIntake(events: readonly unknown[], replacedSequences: (sequences: number[]) => ReadonlySet<number>) {
  const candidates: Array<{ seq: number; intake: VoiceValuationIntake }> = [];
  for (const raw of events) {
    const event = record(raw);
    const data = record(event?.data);
    const seq = messageSequence(raw);
    if (seq === undefined || event?.type !== 'user/message' || record(data?.source)?.kind !== 'user'
      || record(data?.voiceTranscript)?.incomplete === true || !Array.isArray(data?.content)) continue;
    for (const rawBlock of data.content) {
      const block = record(rawBlock);
      if (block?.type !== 'text' || typeof block.text !== 'string'
        || !block.text.startsWith('/property-valuation\nPrepare the draft property valuation report requested during my live Reagent call.')) continue;
      const text = block.text.trimEnd();
      const finalLine = text.slice(text.lastIndexOf('\n') + 1);
      if (!finalLine || finalLine.length > maximumIntakeJSONCharacters) continue;
      try {
        const parsed = voiceValuationIntake.safeParse(JSON.parse(finalLine) as unknown);
        if (parsed.success) {
          candidates.push({ seq, intake: parsed.data });
          break;
        }
      } catch { /* The fixed generated prompt must end in its bounded JSON intake. */ }
    }
  }
  if (!candidates.length) return undefined;
  const replaced = replacedSequences(candidates.map(candidate => candidate.seq));
  return candidates.find(candidate => !replaced.has(candidate.seq))?.intake;
}

function valuationIntake(store: WorkspaceStore, evidence: Evidence, events: readonly unknown[]) {
  const latest = savedValuationIntake(events, () => evidence.replaced);
  if (latest || evidence.session.eventCount <= events.length) return latest;
  // A durable valuation starts in a new Chat. Its intake can precede many tool events.
  if (evidence.introIntake === undefined) {
    const introInTail = evidence.session.eventCount <= evidence.events.length;
    const intro = introInTail ? evidence.events.slice(-12) : store.readEvents(evidence.session.conversationId, 0, 12).reverse();
    evidence.introIntake = savedValuationIntake(intro, seqs => introInTail
      ? evidence.replaced : store.replacedMessageSequences(evidence.session.conversationId, seqs)) ?? null;
  }
  return evidence.introIntake ?? undefined;
}

function searchText(store: WorkspaceStore, evidence: Evidence) {
  const events = evidence.events.slice(0, searchEventsPerSession);
  const visible = projected(evidence, events)
    .flatMap(item => item.kind === 'message' ? [safeMessage(item)] : []).filter(Boolean) as VisibleMessage[];
  const intake = valuationIntake(store, evidence, events);
  return {
    text: normalise([evidence.session.title, ...visible.map(message => message.text),
      ...(intake ? ['property valuation', intake.subject, intake.purpose] : [])].join(' ')),
    incomplete: evidence.session.eventCount > searchEventsPerSession,
  };
}

function conversationResult(store: WorkspaceStore, evidence: Evidence, searchIncomplete: boolean,
  requestedTerms: readonly string[] = []): VoiceChatHistoryResult {
  const { session } = evidence;
  const items = projected(evidence, evidence.events, store.propertyResults(session.conversationId));
  const allMessages = items.flatMap(item => item.kind === 'message' ? [safeMessage(item)] : []).filter(Boolean) as VisibleMessage[];
  const pertinent = requestedTerms.length
    ? allMessages.filter(message => requestedTerms.some(term => normalise(message.text).includes(term)))
    : allMessages;
  const selected = (pertinent.length ? pertinent : allMessages).slice(-maximumMessages);
  let remaining = maximumTotalCharacters;
  const messages = selected.toReversed().flatMap(message => {
    if (remaining <= 0) return [];
    const text = message.text.slice(Math.max(0, message.text.length - remaining));
    remaining -= text.length;
    return [{ ...message, text }];
  }).reverse();
  const results = items.filter((item): item is NativeTimelineResult => item.kind === 'result')
    .slice(-5).map(item => ({ filename: item.filename.slice(0, 512) }));
  const intake = valuationIntake(store, evidence, evidence.events);
  const valuation = intake ? readVoiceValuationJob(store, session.conversationId).status : undefined;
  return { status: 'found', conversation: { conversationId: session.conversationId, title: session.title,
    kind: session.kind, updatedAt: session.updatedAt, messages, results, ...(valuation ? { valuation } : {}),
    ...(intake ? { valuationSubject: intake.subject, valuationPurpose: intake.purpose } : {}) },
  searchIncomplete: searchIncomplete || session.eventCount > outputEvents };
}

/** Reads only user-visible history in the already authorised owning workspace. */
export function readVoiceChatHistory(store: WorkspaceStore, rawRequest: VoiceChatHistoryRequest,
  scope: VoiceChatHistoryScope = {}): VoiceChatHistoryResult {
  const request = voiceChatHistoryRequest.parse(rawRequest);
  const { sessions, capped } = eligibleSessions(store);
  const requestedTerms = terms(request.query);
  if (request.mode === 'conversation') {
    const selectedId = request.conversationId ?? scope.recentMatchId ?? scope.sourceSessionId;
    const allowed = selectedId !== undefined && (selectedId === scope.recentMatchId || selectedId === scope.sourceSessionId
      || scope.allowedConversationIds?.has(selectedId) === true);
    const match = allowed ? sessions.find(session => session.conversationId === selectedId) : undefined;
    return match ? conversationResult(store, loadEvidence(store, match), capped, requestedTerms) : { status: 'not_found', searchIncomplete: capped };
  }
  if (request.mode === 'latest_chat' || request.mode === 'latest_call') {
    const kind = request.mode === 'latest_call' ? 'call' : 'chat';
    const match = sessions.find(session => session.kind === kind && session.conversationId !== scope.sourceSessionId)
      ?? sessions.find(session => session.kind === kind);
    return match ? conversationResult(store, loadEvidence(store, match), capped, requestedTerms) : { status: 'not_found', searchIncomplete: capped };
  }
  if (!requestedTerms.length) return { status: 'not_found', searchIncomplete: capped };
  const titleMatches = sessions.filter(session => {
    const title = normalise(session.title);
    return requestedTerms.every(term => title.includes(term));
  });
  if (request.latest !== true && titleMatches.length === 1) return conversationResult(store, loadEvidence(store, titleMatches[0]!), capped, requestedTerms);
  if (request.latest !== true && titleMatches.length > 1) return { status: 'multiple', candidates: titleMatches.slice(0, 3)
    .map(({ eventCount: _eventCount, ...candidate }) => candidate), searchIncomplete: capped || titleMatches.length > 3 };
  let incomplete = capped;
  const bodyCandidates = sessions.slice(0, maximumBodySearchSessions);
  incomplete ||= sessions.length > bodyCandidates.length;
  let firstBodyEvidence: Evidence | undefined;
  const bodyMatches = bodyCandidates.filter(session => {
    const loaded = loadEvidence(store, session);
    const searched = searchText(store, loaded);
    incomplete ||= searched.incomplete;
    const matches = requestedTerms.every(term => searched.text.includes(term));
    if (matches && firstBodyEvidence === undefined) firstBodyEvidence = loaded;
    return matches;
  });
  const matches = request.latest === true
    ? [...new Map([...titleMatches, ...bodyMatches].map(session => [session.conversationId, session])).values()]
      .sort((left, right) => right.updatedAt - left.updatedAt || right.conversationId.localeCompare(left.conversationId))
    : bodyMatches;
  if (!matches.length) return { status: 'not_found', searchIncomplete: incomplete };
  if (request.latest === true) {
    const match = matches[0]!;
    const loaded = firstBodyEvidence?.session.conversationId === match.conversationId
      ? firstBodyEvidence : loadEvidence(store, match);
    return conversationResult(store, loaded, incomplete, requestedTerms);
  }
  if (matches.length > 1) return { status: 'multiple', candidates: matches.slice(0, 3)
    .map(({ eventCount: _eventCount, ...candidate }) => candidate), searchIncomplete: incomplete || matches.length > 3 };
  return conversationResult(store, firstBodyEvidence!, incomplete, requestedTerms);
}
