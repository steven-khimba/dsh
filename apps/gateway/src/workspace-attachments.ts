const digestPattern = /^sha256:([a-f0-9]{64})$/u;

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;

function addAttachmentId(value: unknown, digests: Set<string>): void {
  if (typeof value !== 'string') return;
  const match = digestPattern.exec(value);
  if (match?.[1]) digests.add(match[1]);
}

function collectContent(value: unknown, digests: Set<string>): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    const block = object(item);
    if (!block || (block.type !== 'image' && block.type !== 'file')) continue;
    addAttachmentId(object(block.attachment)?.attachmentId, digests);
  }
}

/**
 * Read attachment identities only from fields declared by the pinned Harness
 * session format. Arbitrary message text and unrelated event metadata remain
 * opaque even when they happen to contain a content digest.
 */
export function attachmentDigestsInEvent(value: unknown): Set<string> {
  const digests = new Set<string>();
  const event = object(value);
  const data = object(event?.data);
  if (!event || !data) return digests;

  switch (event.type) {
    case 'user/message':
    case 'tool/ptc-dispatch':
      collectContent(data.content, digests);
      break;
    case 'system/message':
    case 'developer/message':
    case 'tool/result':
    case 'team/message/queued':
      collectContent(object(data.message)?.content, digests);
      break;
    case 'agent/inbox/spliced':
      if (Array.isArray(data.inserted)) {
        for (const message of data.inserted) collectContent(object(message)?.content, digests);
      }
      break;
    case 'compaction/summary':
      collectContent(data.summary, digests);
      collectContent(data.rawOutput, digests);
      break;
    case 'assistant/message':
      collectContent(object(data.message)?.content, digests);
      collectCompletedAssistantBlocks(data.stream, digests);
      break;
    case 'assistant/attempt':
      collectCompletedAssistantBlocks(data.stream, digests);
      break;
    case 'message':
      // Historical gateway fixtures stored one explicit attachment identity
      // here before the current typed content-block format was adopted.
      addAttachmentId(data.attachment, digests);
      break;
  }
  return digests;
}

function collectCompletedAssistantBlocks(value: unknown, digests: Set<string>): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    const record = object(item);
    const chunk = object(record?.chunk);
    if (record?.type === 'chunk' && chunk?.type === 'block-end') collectContent([chunk.block], digests);
  }
}
