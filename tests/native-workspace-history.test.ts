import { describe, expect, it } from 'vitest';
import { projectNativeTimeline } from '../apps/gateway/src/native-workspace-history.js';
import type { PropertyResultReference } from '../apps/gateway/src/workspace-store.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

describe('native workspace durable history', () => {
  it('labels partial voice segments without changing their text or exposing transcript metadata', () => {
    const message = (text: string) => [{ type: 'text', text }];
    const items = projectNativeTimeline([
      {
        seq: 1, type: 'assistant/message', surfaceOp: 'append',
        data: { voiceTranscript: { incomplete: true, itemId: 'internal-voice-item' }, message: { content: message('What’s the valuation for, and') } },
      },
      {
        seq: 2, type: 'user/message', surfaceOp: 'append',
        data: { source: { kind: 'user' }, voiceTranscript: { incomplete: true }, content: message('It’s for') },
      },
      { seq: 3, type: 'assistant/message', surfaceOp: 'append', data: { message: { content: message('A typed reply.') } } },
    ], []);
    expect(items[0]).toMatchObject({ text: 'What’s the valuation for, and', voiceTranscriptIncomplete: true });
    expect(items[1]).toMatchObject({ text: 'It’s for', voiceTranscriptIncomplete: true });
    expect(items[2]).not.toHaveProperty('voiceTranscriptIncomplete');
    expect(JSON.stringify(items)).not.toContain('internal-voice-item');
  });

  it('projects only display-safe message content and paginates the real owner store', async () => {
    const { workspace } = await createWorkspaceFixture();
    const request = (path: string, body: unknown) => workspace.runtimeRequest(new Request(
      `http://office.internal${path}`,
      { method: 'POST', body: JSON.stringify(body) },
    ), 'current');
    await request('/sessions', { header: { id: 'root-history', createdAt: 1000 } });
    await request('/sessions/root-history/append', [
      {
        seq: 0, time: 1000, type: 'user/message', surfaceOp: 'append',
        data: { source: { kind: 'user' }, content: [
          { type: 'text', text: 'Please review this' },
          { type: 'file', attachment: {
            attachmentId: `sha256:${'a'.repeat(64)}`, name: 'brief.pdf', mediaType: 'application/pdf', bytes: 123,
          } },
        ] },
      },
      {
        seq: 1, time: 1001, type: 'user/message', surfaceOp: 'append',
        data: { source: { kind: 'inject', prompt: 'internal prompt' }, content: [{ type: 'text', text: 'injected secret' }] },
      },
      {
        seq: 2, time: 1002, type: 'assistant/message', surfaceOp: 'append',
        data: {
          privateStream: 'private stream data', model: 'private model',
          message: { content: [
            { type: 'reasoning', text: 'private reasoning' },
            { type: 'text', text: 'The review is complete.' },
            { type: 'tool-call', name: 'internal_tool', input: { password: 'secret' } },
          ] },
        },
      },
      {
        seq: 3, time: 1003, type: 'tool/result', surfaceOp: 'append',
        data: { output: 'private tool output', diagnostics: 'private diagnostics' },
      },
      {
        seq: 4, time: 1004, type: 'assistant/message', surfaceOp: 'append',
        data: { message: { content: [{ type: 'reasoning', text: 'reasoning only' }] } },
      },
      {
        seq: 5, time: 1005, type: 'assistant/message', surfaceOp: 'replace',
        data: { message: { content: [{ type: 'text', text: 'replacement internals' }] } },
      },
    ]);

    const newest = await workspace.nativeConversationHistory('root-history', undefined, 3);
    expect(newest).toEqual({
      conversationId: 'root-history', revision: '6', eventCount: 6,
      items: [
        { kind: 'unsupported', sequence: 3, time: 1003, reason: 'rich-content' },
        { kind: 'unsupported', sequence: 4, time: 1004, reason: 'rich-content' },
      ],
      nextBefore: 3, richParity: 'partial',
    });

    const older = await workspace.nativeConversationHistory('root-history', newest?.nextBefore ?? undefined, 3);
    expect(older).toMatchObject({
      conversationId: 'root-history', revision: '6', eventCount: 6, nextBefore: null,
      items: [
        {
          kind: 'message', sequence: 0, role: 'user', text: 'Please review this',
          attachments: [{
            kind: 'file', id: `sha256:${'a'.repeat(64)}`, name: 'brief.pdf', mediaType: 'application/pdf', bytes: 123,
          }],
          hasUnsupportedContent: false,
        },
        {
          kind: 'message', sequence: 2, role: 'assistant', text: 'The review is complete.',
          attachments: [], hasUnsupportedContent: true,
        },
      ],
    });
    const serialised = JSON.stringify([newest, older]);
    for (const secret of [
      'internal prompt', 'injected secret', 'private stream data', 'private model',
      'private reasoning', 'internal_tool', 'password', 'private tool output',
      'private diagnostics', 'reasoning only', 'replacement internals',
    ]) expect(serialised).not.toContain(secret);
  });

  it('hides delegated and blank sessions at the exact workspace owner', async () => {
    const { workspace } = await createWorkspaceFixture();
    const request = (path: string, body: unknown) => workspace.runtimeRequest(new Request(
      `http://office.internal${path}`,
      { method: 'POST', body: JSON.stringify(body) },
    ), 'current');
    await request('/sessions', { header: { id: 'root', createdAt: 1000, delegationDepth: 0 } });
    await request('/sessions', { header: {
      id: 'child', createdAt: 1001, origin: 'subagent', parentSession: 'root', delegationDepth: 1,
    } });
    await request('/sessions', { header: { id: 'blank', createdAt: 1002, blank: true } });

    await expect(workspace.nativeConversationHistory('child')).resolves.toBeNull();
    await expect(workspace.nativeConversationHistory('blank')).resolves.toBeNull();
    await expect(workspace.nativeConversationHistory('missing')).resolves.toBeNull();
  });

  it('returns only presentation-verified exact result references', () => {
    const exact: PropertyResultReference = {
      referenceId: '11111111-1111-4111-8111-111111111111',
      artifactId: '22222222-2222-4222-8222-222222222222',
      filename: 'outputs/report.pdf', contentType: 'application/pdf', bytes: 456,
      digest: 'b'.repeat(64), artifactVersion: 7, propertyId: 'property-1',
      instructionId: 'instruction-1', attributed: true, presentationVerified: true,
      presentedEventSeq: 10, createdAt: 2000,
    };
    const legacy = {
      ...exact, referenceId: '33333333-3333-4333-8333-333333333333',
      artifactId: '44444444-4444-4444-8444-444444444444', presentationVerified: false,
    };
    const projected = projectNativeTimeline([
      { seq: 10, time: 1900, type: 'deliverables/presented', data: { privatePath: '/workspace/outputs/report.pdf' } },
    ], [exact, legacy]);
    expect(projected).toEqual([{
      kind: 'result', sequence: 10, time: 1900,
      referenceId: exact.referenceId, filename: 'outputs/report.pdf', contentType: 'application/pdf',
      bytes: 456, digest: 'b'.repeat(64), artifactVersion: 7, createdAt: 2000,
      attribution: { propertyId: 'property-1', instructionId: 'instruction-1' },
    }]);
    expect(JSON.stringify(projected)).not.toContain('/workspace/');
    expect(JSON.stringify(projected)).not.toContain(legacy.referenceId);
  });
});
