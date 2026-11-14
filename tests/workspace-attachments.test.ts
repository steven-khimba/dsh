import { describe, expect, it } from 'vitest';
import { attachmentDigestsInEvent } from '../apps/gateway/src/workspace-attachments.js';

const digest = 'a'.repeat(64);

describe('workspace attachment references', () => {
  it('ignores digest-shaped user text and unrelated metadata', () => {
    expect([...attachmentDigestsInEvent({
      type: 'user/message',
      data: { content: [{ type: 'text', text: `Investigate sha256:${digest}` }], diagnostic: `sha256:${digest}` },
    })]).toEqual([]);
  });

  it('reads current native file and image content blocks', () => {
    expect([...attachmentDigestsInEvent({
      type: 'user/message',
      data: { content: [
        { type: 'file', attachment: { attachmentId: `sha256:${digest}`, name: 'evidence.txt' } },
        { type: 'image', attachment: { attachmentId: `sha256:${'b'.repeat(64)}`, mediaType: 'image/png' } },
      ] },
    })]).toEqual([digest, 'b'.repeat(64)]);
  });

  it('reads completed assistant blocks and the explicit historical attachment field', () => {
    expect([...attachmentDigestsInEvent({
      type: 'assistant/attempt',
      data: { stream: [{ type: 'chunk', chunk: { type: 'block-end', block: {
        type: 'file', attachment: { attachmentId: `sha256:${digest}`, name: 'result.txt' },
      } } }] },
    })]).toEqual([digest]);
    expect([...attachmentDigestsInEvent({ type: 'message', data: { attachment: `sha256:${digest}` } })]).toEqual([digest]);
  });
});
