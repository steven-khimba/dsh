import type { PropertyResultReference, WorkspaceStore } from './workspace-store.js';
import { hostedToolActivity } from './model.js';

const maximumMessageCharacters = 32_000;
const maximumPageCharacters = 1_000_000;
const maximumAttachmentsPerMessage = 8;

export function readNativeConversationHistory(store: WorkspaceStore, sessionId: string, before: number | undefined,
  limit: number, activities = false): NativeConversationHistoryPage | null {
  try {
    const session = store.session(sessionId);
    if (!session || session.header.origin === 'subagent' || session.header.blank === true) return null;
    const page = store.eventPage(sessionId, before, limit);
    const pageSequences = new Set(page.events.flatMap(event => {
      const seq = sequence(record(event)?.seq);
      return seq === undefined ? [] : [seq];
    }));
    const oldest = pageSequences.size ? Math.min(...pageSequences) : 0;
    const activityContext = activities && oldest > 0
      ? store.eventPage(sessionId, oldest, 100).events.filter(isActivityContextEvent) : [];
    return {
      conversationId: sessionId, revision: session.revision, eventCount: session.eventCount,
      items: projectNativeTimeline([...activityContext, ...page.events], store.propertyResults(sessionId),
        sequences => store.replacedMessageSequences(sessionId, sequences), { activities })
        .filter(item => pageSequences.has(item.sequence)), nextBefore: page.nextBefore,
      // Native receives opaque placeholders for rich tool cards and replacement surfaces.
      richParity: 'partial',
    };
  } catch { return null; }
}

export interface NativeTimelineAttachment {
  kind: 'file' | 'image';
  id: string;
  name: string | null;
  mediaType: string | null;
  bytes: number | null;
}

export interface NativeTimelineMessage {
  kind: 'message';
  sequence: number;
  time: number | null;
  role: 'user' | 'assistant';
  text: string;
  textTruncated: boolean;
  attachments: NativeTimelineAttachment[];
  hasUnsupportedContent: boolean;
  captureUnavailable?: true;
  voiceTranscriptIncomplete?: true;
}

export interface NativeTimelineResult {
  kind: 'result';
  sequence: number;
  time: number | null;
  referenceId: string;
  filename: string;
  contentType: string;
  bytes: number;
  digest: string;
  artifactVersion: number;
  createdAt: number;
  attribution: { propertyId: string; instructionId: string | null } | null;
}

export interface NativeTimelineUnsupported {
  kind: 'unsupported';
  sequence: number;
  time: number | null;
  reason: 'rich-content';
}

export type NativeActivityKind = 'thinking' | 'webSearch' | 'tool' | 'subagent';
export type NativeActivityState = 'running' | 'completed' | 'failed' | 'interrupted';

export interface NativeActivity {
  id: string;
  kind: NativeActivityKind;
  state: NativeActivityState;
  title: string;
  detail?: string;
  summary?: string;
  durationMs?: number;
}

export interface NativeTimelineActivity {
  kind: 'activity';
  sequence: number;
  time: number | null;
  activity: NativeActivity;
}

export type NativeTimelineItem = NativeTimelineMessage | NativeTimelineResult
  | NativeTimelineUnsupported | NativeTimelineActivity;

export interface NativeConversationHistoryPage {
  conversationId: string;
  revision: string;
  eventCount: number;
  items: NativeTimelineItem[];
  nextBefore: number | null;
  richParity: 'partial';
}

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as UnknownRecord
    : undefined;
}

function sequence(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined;
}

function eventTime(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null;
}

function boundedString(value: unknown, maximum: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum ? value : null;
}

function isActivityContextEvent(value: unknown): boolean {
  const event = record(value);
  if (event?.type === 'tool/call' || event?.type === 'tool/result'
    || event?.type === 'subagent/catalog' || event?.type === 'turn/end') return true;
  return event?.type === 'user/message' && record(record(event.data)?.source)?.kind === 'subagent-settled';
}

function toolLabel(name: unknown): Pick<NativeActivity, 'kind' | 'title'> | undefined {
  if (typeof name !== 'string' || name.length < 1 || name.length > 128) return undefined;
  if (name === 'subagent') return undefined;
  if (name === 'estate_valuation_comparables_start' || name === 'estate_valuation_comparables_collect') return undefined;
  if (name === 'openrouter:web_search' || name === 'web_search' || name === 'search_query'
    || name === 'web_search_preview') return { kind: 'webSearch', title: 'Web search' };
  if (name.includes('search_price_register')) return { kind: 'tool', title: 'Property register search' };
  if (name.includes('property_search') || name.startsWith('crm_')) return { kind: 'tool', title: 'CRM check' };
  return { kind: 'tool', title: 'Tool call' };
}

interface ActivityCall {
  callId: string;
  name: string;
  sequence: number;
  time: number | null;
  activity?: NativeActivity;
}

export function isNativeToolActivityEvent(event: UnknownRecord | undefined):
  event is UnknownRecord & { type: 'tool/call' | 'tool/result' } {
  return (event?.type === 'tool/call' || event?.type === 'tool/result')
    && (event.surfaceOp === undefined || event.surfaceOp === 'append');
}

function activityCall(event: UnknownRecord): ActivityCall | undefined {
  if (event.type !== 'tool/call' || !isNativeToolActivityEvent(event)) return undefined;
  const seq = sequence(event.seq);
  const data = record(event.data);
  const callId = boundedString(data?.callId, 256);
  const name = boundedString(data?.name, 128);
  const label = toolLabel(name);
  const trackedWithoutRow = name === 'subagent' || name === 'estate_valuation_comparables_start'
    || name === 'estate_valuation_comparables_collect';
  if (seq === undefined || !callId || !name || (!label && !trackedWithoutRow)) return undefined;
  return {
    callId, name, sequence: seq, time: eventTime(event.time),
    ...(label ? { activity: { id: `activity:tool:${seq}`, ...label, state: 'running' as const } } : {}),
  };
}

function activityResultCallId(event: UnknownRecord): string | undefined {
  if (event.type !== 'tool/result' || !isNativeToolActivityEvent(event)) return undefined;
  const data = record(event.data);
  const message = record(data?.message);
  return boundedString(record(message?.source)?.callId, 256)
    ?? boundedString(message?.toolCallId, 256)
    ?? undefined;
}

function activityResultState(event: UnknownRecord): NativeActivityState {
  const data = record(event.data);
  const message = record(data?.message);
  return data?.error !== undefined || message?.isError === true ? 'failed' : 'completed';
}

interface SubagentActivity {
  childId: string;
  sequence: number;
  time: number | null;
  activity: NativeActivity;
}

function subagentCatalogActivity(event: UnknownRecord): SubagentActivity | undefined {
  if (event.type !== 'subagent/catalog') return undefined;
  const seq = sequence(event.seq);
  const data = record(event.data);
  const childId = boundedString(data?.childId, 256);
  if (seq === undefined || !childId) return undefined;
  const name = boundedString(data?.name, 64);
  const valuationResearch = childId.startsWith('session-valuation-comparables-')
    && data?.label === 'Research comparable sales';
  return {
    childId, sequence: seq, time: eventTime(event.time),
    activity: {
      id: `activity:subagent:${seq}`, kind: 'subagent', state: 'running', title: 'Sub-agent',
      ...(valuationResearch ? { detail: 'Research comparable sales' }
        : name && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(name) ? { detail: name } : {}),
    },
  };
}

function comparableResearchOutcome(event: UnknownRecord): 'completed' | 'unavailable' | 'not_started' | undefined {
  const content = record(record(event.data)?.message)?.content;
  if (!Array.isArray(content)) return undefined;
  const text = content.map(record).find(block => block?.type === 'text')?.text;
  if (typeof text !== 'string' || text.length > 2_048) return undefined;
  try {
    const outcome = record(JSON.parse(text) as unknown)?.outcome;
    return outcome === 'completed' || outcome === 'unavailable' || outcome === 'not_started' ? outcome : undefined;
  } catch { return undefined; }
}

function subagentSettlement(event: UnknownRecord): { childId: string; state: NativeActivityState } | undefined {
  if (event.type !== 'user/message') return undefined;
  const source = record(record(event.data)?.source);
  const childId = source?.kind === 'subagent-settled' ? boundedString(source.senderSessionId, 256) : null;
  if (!source || !childId) return undefined;
  const state: NativeActivityState = source.stopReason === 'completed' ? 'completed'
    : source.stopReason === 'cancelled' ? 'interrupted' : 'failed';
  return { childId, state };
}

function thinkingDuration(stream: unknown): number | undefined {
  if (!Array.isArray(stream)) return undefined;
  const timed: Array<{ time: number; reasoning: boolean }> = [];
  for (const raw of stream) {
    const item = record(raw);
    if (!item) continue;
    if ((item.type === 'reasoning-chunks' || item.type === 'text-chunks' || item.type === 'tool-call-chunks')
      && Number.isSafeInteger(item.time0) && (item.time0 as number) >= 0) {
      const members = item.type === 'tool-call-chunks' ? item.args : item.texts;
      if (!Array.isArray(members) || !Array.isArray(item.dt)) continue;
      const gaps = item.dt as unknown[];
      let time = item.time0 as number;
      for (let index = 0; index < members.length; index += 1) {
        if (index > 0) {
          const gap: unknown = gaps[index - 1];
          if (!Number.isSafeInteger(gap)) break;
          time += gap as number;
        }
        if (!Number.isSafeInteger(time)) break;
        timed.push({ time, reasoning: item.type === 'reasoning-chunks' });
      }
      continue;
    }
    if (item.type === 'chunk' && Number.isSafeInteger(item.time) && (item.time as number) >= 0) {
      timed.push({ time: item.time as number, reasoning: record(item.chunk)?.type === 'reasoning-delta' });
    }
  }
  const first = timed.findIndex(item => item.reasoning);
  if (first < 0) return undefined;
  const end = timed.slice(first + 1).find(item => !item.reasoning)?.time
    ?? timed.findLast(item => item.reasoning)?.time;
  const duration = end === undefined ? undefined : end - timed[first]!.time;
  return duration !== undefined && Number.isSafeInteger(duration) && duration > 0 && duration <= 3_600_000
    ? duration : undefined;
}

function assistantActivities(event: UnknownRecord): NativeTimelineActivity[] {
  if (event.type !== 'assistant/message' || event.surfaceOp !== 'append') return [];
  const seq = sequence(event.seq);
  const content = record(record(event.data)?.message)?.content;
  if (seq === undefined || !Array.isArray(content)) return [];
  const contentBlocks = content as unknown[];
  const message = record(record(event.data)?.message);
  const source = record(message?.source);
  const replayState = record(source?.replayState);
  const response = record(replayState?.response);
  const replayBlocks = source?.kind === 'model' && typeof source.model === 'string'
    && response?.kind === 'deepseek-messages' && response.version === 1 && response.model === source.model
    && Array.isArray(replayState?.blocks) && replayState.blocks.length === contentBlocks.length
    ? replayState.blocks as unknown[] : [];
  let hasReasoning = false;
  const activities: NativeTimelineActivity[] = [];
  for (let index = 0; index < contentBlocks.length; index += 1) {
    const raw: unknown = contentBlocks[index];
    const block = record(raw);
    if (block?.type !== 'reasoning') continue;
    const replay = record(replayBlocks[index]);
    const marker = block.text === '' && replay?.type === 'reasoning'
      ? hostedToolActivity(replay.signature) : undefined;
    if (!marker) { hasReasoning ||= block.text !== ''; continue; }
    activities.push({
      kind: 'activity', sequence: seq, time: eventTime(event.time),
      activity: {
        id: `activity:hosted:${seq}:${marker.tool}`,
        kind: 'webSearch', state: 'completed',
        title: marker.tool === 'web_search' ? 'Web search' : 'Web page fetch',
        summary: `${marker.count} ${marker.count === 1 ? 'request' : 'requests'}`,
      },
    });
  }
  const durationMs = thinkingDuration(record(event.data)?.stream);
  if (hasReasoning) activities.unshift({
    kind: 'activity', sequence: seq, time: eventTime(event.time),
    activity: {
      id: `activity:thinking:${seq}`, kind: 'thinking', state: 'completed', title: 'Thought',
      ...(durationMs === undefined ? {} : { durationMs }),
    },
  });
  return activities;
}

function toolActivities(events: readonly { value: UnknownRecord; seq: number }[], showRunning: boolean): {
  items: NativeTimelineActivity[];
  consumed: ReadonlySet<number>;
} {
  const calls = new Map<string, ActivityCall>();
  const subagents = new Map<string, SubagentActivity>();
  const items = new Map<string, NativeTimelineActivity>();
  const consumed = new Set<number>();
  for (const { value, seq } of [...events].sort((left, right) => left.seq - right.seq)) {
    const child = subagentCatalogActivity(value);
    if (child) {
      subagents.set(child.childId, child);
      if (showRunning) items.set(child.activity.id, {
        kind: 'activity', sequence: child.sequence, time: child.time, activity: child.activity,
      });
      consumed.add(seq);
      continue;
    }
    const settlement = subagentSettlement(value);
    const settledChild = settlement ? subagents.get(settlement.childId) : undefined;
    if (settlement && settledChild) {
      items.set(settledChild.activity.id, {
        kind: 'activity', sequence: seq, time: eventTime(value.time),
        activity: { ...settledChild.activity, state: settlement.state },
      });
      subagents.delete(settlement.childId);
      consumed.add(seq);
      continue;
    }
    if (value.type === 'turn/end') {
      for (const call of calls.values()) {
        if (!call.activity) continue;
        items.set(call.activity.id, {
          kind: 'activity', sequence: seq, time: eventTime(value.time),
          activity: { ...call.activity, state: 'interrupted' },
        });
      }
      calls.clear();
      for (const child of subagents.values()) {
        if (child.activity.detail !== 'Research comparable sales') continue;
        items.set(child.activity.id, {
          kind: 'activity', sequence: seq, time: eventTime(value.time),
          activity: { ...child.activity, state: 'interrupted' },
        });
        subagents.delete(child.childId);
      }
      continue;
    }
    const call = activityCall(value);
    if (call) {
      calls.set(call.callId, call);
      if (showRunning && call.activity) items.set(call.activity.id, {
        kind: 'activity', sequence: call.sequence, time: call.time, activity: call.activity,
      });
      consumed.add(seq);
      continue;
    }
    const callId = activityResultCallId(value);
    const source = callId ? calls.get(callId) : undefined;
    if (!source) continue;
    const state = activityResultState(value);
    if (source.activity) items.set(source.activity.id, {
      kind: 'activity', sequence: seq, time: eventTime(value.time), activity: { ...source.activity, state },
    });
    if (source.name === 'estate_valuation_comparables_collect') {
      const outcome = comparableResearchOutcome(value);
      const research = [...subagents.values()].findLast(child => child.activity.detail === 'Research comparable sales');
      if (outcome && research) {
        items.set(research.activity.id, {
          kind: 'activity', sequence: seq, time: eventTime(value.time),
          activity: {
            ...research.activity,
            state: outcome === 'completed' ? 'completed' : outcome === 'unavailable' ? 'failed' : 'interrupted',
          },
        });
        subagents.delete(research.childId);
      }
    }
    calls.delete(source.callId);
    consumed.add(seq);
  }
  return { items: [...items.values()], consumed };
}

function attachment(block: UnknownRecord): NativeTimelineAttachment | undefined {
  if (block.type !== 'file' && block.type !== 'image') return undefined;
  const value = record(block.attachment);
  const id = boundedString(value?.attachmentId, 80);
  if (!id || !/^sha256:[a-f0-9]{64}$/u.test(id)) return undefined;
  const name = value?.name === undefined ? null : boundedString(value.name, 512);
  const mediaType = value?.mediaType === undefined ? null : boundedString(value.mediaType, 256);
  const bytes = value?.bytes === undefined ? null
    : Number.isSafeInteger(value.bytes) && (value.bytes as number) >= 0 ? value.bytes as number : null;
  return { kind: block.type, id, name, mediaType, bytes };
}

function messageItem(event: UnknownRecord, remainingCharacters: number): NativeTimelineMessage | NativeTimelineUnsupported | undefined {
  if (event.surfaceOp !== 'append' || (event.type !== 'user/message' && event.type !== 'assistant/message')) return undefined;
  const seq = sequence(event.seq);
  const data = record(event.data);
  if (seq === undefined || !data) return undefined;
  if (event.type === 'user/message' && record(data.source)?.kind !== 'user') return undefined;
  const message = event.type === 'assistant/message' ? record(data.message) : undefined;
  const voiceTranscript = record(data.voiceTranscript);
  const content = event.type === 'user/message' ? data.content : message?.content;
  if (!Array.isArray(content)) {
    return { kind: 'unsupported', sequence: seq, time: eventTime(event.time), reason: 'rich-content' };
  }

  const text: string[] = [];
  const attachments: NativeTimelineAttachment[] = [];
  let unsupported = false;
  for (const rawBlock of content) {
    const block = record(rawBlock);
    if (!block) { unsupported = true; continue; }
    if (block.type === 'text' && typeof block.text === 'string') {
      if (block.text) text.push(block.text);
      continue;
    }
    const safeAttachment = attachment(block);
    if (safeAttachment && attachments.length < maximumAttachmentsPerMessage) attachments.push(safeAttachment);
    else unsupported = true;
  }
  const joined = text.join('\n\n');
  const maximum = Math.max(0, Math.min(maximumMessageCharacters, remainingCharacters));
  const visibleText = joined.slice(0, maximum);
  const truncated = visibleText.length !== joined.length;
  if (!visibleText && !attachments.length) {
    return unsupported || joined.length > 0
      ? { kind: 'unsupported', sequence: seq, time: eventTime(event.time), reason: 'rich-content' }
      : undefined;
  }
  return {
    kind: 'message', sequence: seq, time: eventTime(event.time),
    role: event.type === 'user/message' ? 'user' : 'assistant',
    text: visibleText, textTruncated: truncated, attachments,
    hasUnsupportedContent: unsupported || truncated,
    ...(voiceTranscript?.incomplete === true ? { voiceTranscriptIncomplete: true as const } : {}),
  };
}

function genericUnsupported(event: UnknownRecord): NativeTimelineUnsupported | undefined {
  const seq = sequence(event.seq);
  if (seq === undefined || event.surfaceOp !== 'append'
    || event.type === 'system/message' || event.type === 'developer/message'
    || event.type === 'user/message' || event.type === 'assistant/message') return undefined;
  return { kind: 'unsupported', sequence: seq, time: eventTime(event.time), reason: 'rich-content' };
}

function resultItem(reference: PropertyResultReference, time: number | null): NativeTimelineResult {
  return {
    kind: 'result', sequence: reference.presentedEventSeq, time,
    referenceId: reference.referenceId, filename: reference.filename,
    contentType: reference.contentType, bytes: reference.bytes, digest: reference.digest,
    artifactVersion: reference.artifactVersion, createdAt: reference.createdAt,
    attribution: reference.attributed && reference.propertyId
      ? { propertyId: reference.propertyId, instructionId: reference.instructionId }
      : null,
  };
}

/**
 * Project a backwards owner page into the deliberately small native contract.
 *
 * Replacement operations and synthetic user injections are not human transcript
 * entries. Tool payloads, reasoning, prompts and diagnostics are never copied;
 * an append-only rich surface is represented by an opaque placeholder instead.
 */
export function projectNativeTimeline(
  rawEvents: readonly unknown[],
  resultReferences: readonly PropertyResultReference[],
  replacedSequences?: (sequences: readonly number[]) => ReadonlySet<number>,
  options: { activities?: boolean; showRunningActivities?: boolean; maximumItems?: number } = {},
): NativeTimelineItem[] {
  const events = rawEvents.flatMap(raw => {
    const value = record(raw);
    const seq = sequence(value?.seq);
    return value && seq !== undefined ? [{ value, seq }] : [];
  });
  const eventSequences = new Set(events.map(event => event.seq));
  const eventTimes = new Map(events.map(event => [event.seq, eventTime(event.value.time)]));
  const verifiedResults = resultReferences.filter(reference => reference.presentationVerified
    && eventSequences.has(reference.presentedEventSeq));
  const verifiedSequences = new Set(verifiedResults.map(reference => reference.presentedEventSeq));
  const items: NativeTimelineItem[] = [];
  const activities = options.activities
    ? toolActivities(events, options.showRunningActivities ?? false)
    : { items: [], consumed: new Set<number>() };
  items.push(...activities.items);
  let remainingCharacters = maximumPageCharacters;

  for (const { value, seq } of events) {
    if (options.activities) {
      items.push(...assistantActivities(value));
      if (activities.consumed.has(seq)) continue;
    }
    const message = messageItem(value, remainingCharacters);
    if (message) {
      items.push(message);
      if (message.kind === 'message') remainingCharacters -= message.text.length;
      continue;
    }
    if (value.type === 'deliverables/presented' && verifiedSequences.has(seq)) continue;
    const unsupported = genericUnsupported(value);
    if (unsupported) items.push(unsupported);
  }
  for (const reference of verifiedResults) {
    items.push(resultItem(reference, eventTimes.get(reference.presentedEventSeq) ?? null));
  }
  const replaced = replacedSequences?.(items.flatMap(item => item.kind === 'message' ? [item.sequence] : []));
  const ordered = items.map(item => item.kind === 'message' && replaced?.has(item.sequence)
    ? { ...item, captureUnavailable: true as const } : item).sort((left, right) => left.sequence - right.sequence
    || (left.kind === 'activity' ? -1 : left.kind === 'result' ? 1 : 0)
      - (right.kind === 'activity' ? -1 : right.kind === 'result' ? 1 : 0));
  if (options.maximumItems === undefined || ordered.length <= options.maximumItems) return ordered;
  const essential = ordered.filter(item => item.kind !== 'activity');
  if (essential.length >= options.maximumItems) return essential.slice(-options.maximumItems);
  const activitySlots = options.maximumItems - essential.length;
  const retainedActivities = ordered.filter(item => item.kind === 'activity').slice(-activitySlots);
  const retained = new Set(retainedActivities.map(item => item.activity.id));
  return ordered.filter(item => item.kind !== 'activity' || retained.has(item.activity.id)).slice(-options.maximumItems);
}
