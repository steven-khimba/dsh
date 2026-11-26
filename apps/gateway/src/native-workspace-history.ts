import type { PropertyResultReference, WorkspaceStore } from './workspace-store.js';

const maximumMessageCharacters = 32_000;
const maximumPageCharacters = 1_000_000;
const maximumAttachmentsPerMessage = 8;

export function readNativeConversationHistory(store: WorkspaceStore, sessionId: string, before: number | undefined,
  limit: number): NativeConversationHistoryPage | null {
  try {
    const session = store.session(sessionId);
    if (!session || session.header.origin === 'subagent' || session.header.blank === true) return null;
    const page = store.eventPage(sessionId, before, limit);
    return {
      conversationId: sessionId, revision: session.revision, eventCount: session.eventCount,
      items: projectNativeTimeline(page.events, store.propertyResults(sessionId),
        sequences => store.replacedMessageSequences(sessionId, sequences)), nextBefore: page.nextBefore,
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

export type NativeTimelineItem = NativeTimelineMessage | NativeTimelineResult | NativeTimelineUnsupported;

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
  let remainingCharacters = maximumPageCharacters;

  for (const { value, seq } of events) {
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
  return items.map(item => item.kind === 'message' && replaced?.has(item.sequence)
    ? { ...item, captureUnavailable: true as const } : item).sort((left, right) => left.sequence - right.sequence
    || (left.kind === 'result' ? 1 : 0) - (right.kind === 'result' ? 1 : 0));
}
