import { describe, expect, it } from 'vitest';
import { projectNativeTimeline } from '../apps/gateway/src/native-workspace-history.js';
import type { PropertyResultReference } from '../apps/gateway/src/workspace-store.js';
import { createWorkspaceFixture } from './workspace-fixture.js';

describe('native workspace durable history', () => {
  it('projects bounded activity only for opted-in clients without exposing reasoning or tool payloads', () => {
    const events = [
      {
        seq: 1, time: 1_000, type: 'assistant/message', surfaceOp: 'append',
        data: {
          stream: [
            { type: 'reasoning-chunks', time0: 1_000, index: 0, dt: [1_000], texts: ['private', 'reasoning'] },
            { type: 'text-chunks', time0: 5_000, index: 1, dt: [], texts: ['Done'] },
          ],
          message: {
            source: { kind: 'model', model: 'private-model', replayState: {
              response: { kind: 'deepseek-messages', version: 1, model: 'private-model' },
              blocks: [
                { type: 'reasoning' }, { type: 'text' },
                { type: 'reasoning', signature: '\u0000dsh:openrouter:hosted_tool:v1:web_search:1' },
              ],
            } },
            content: [
              { type: 'reasoning', text: 'private reasoning' }, { type: 'text', text: 'Done' },
              { type: 'reasoning', text: '' },
            ],
          },
        },
      },
      {
        seq: 2, time: 6_000, type: 'tool/call', surfaceOp: 'append',
        data: { callId: 'private-call-id', name: 'estate_valuation_property_search', arguments: '{"secret":"query"}' },
      },
      {
        seq: 3, time: 7_000, type: 'tool/result', surfaceOp: 'append',
        data: { message: { source: { callId: 'private-call-id' }, content: [{ type: 'text', text: 'private result' }] } },
      },
    ];
    const legacy = projectNativeTimeline(events, []);
    expect(legacy.map(item => item.kind)).toEqual(['message', 'unsupported', 'unsupported']);

    const activity = projectNativeTimeline(events, [], undefined, { activities: true });
    expect(activity).toMatchObject([
      { kind: 'activity', sequence: 1, activity: { kind: 'thinking', state: 'completed', title: 'Thought', durationMs: 4_000 } },
      {
        kind: 'activity', sequence: 1,
        activity: { kind: 'webSearch', state: 'completed', title: 'Web search', summary: '1 request' },
      },
      { kind: 'message', sequence: 1, text: 'Done' },
      { kind: 'activity', sequence: 3, activity: { kind: 'tool', state: 'completed', title: 'CRM check' } },
    ]);
    const serialised = JSON.stringify(activity);
    for (const secret of [
      'private reasoning', 'private-call-id', 'secret', 'query', 'private result', 'hosted_tool', 'private-model',
    ]) {
      expect(serialised).not.toContain(secret);
    }
    const forged = structuredClone(events[0]) as any;
    forged.data.message.source.model = 'different-model';
    const forgedItems = projectNativeTimeline([forged], [], undefined, { activities: true });
    expect(forgedItems.filter(item => item.kind === 'activity')).toHaveLength(1);
    expect(JSON.stringify(forgedItems)).not.toContain('Web search');
  });

  it('uses durable terminal evidence for tool and sub-agent state across a turn boundary', () => {
    const events = [
      {
        seq: 1, time: 100, type: 'tool/call',
        data: { callId: 'call-complete', name: 'estate_valuation_search_price_register', arguments: '{}' },
      },
      {
        seq: 2, time: 200, type: 'tool/result',
        data: { message: { source: { callId: 'call-complete' }, content: [] } },
      },
      {
        seq: 3, time: 300, type: 'tool/call',
        data: { callId: 'call-open', name: 'estate_valuation_property_search', arguments: '{}' },
      },
      { seq: 4, time: 400, type: 'turn/end', data: { reason: 'completed' } },
      {
        seq: 5, time: 500, type: 'subagent/catalog', surfaceOp: 'append',
        data: { version: 3, childId: 'private-child-id', childCreatedAt: 450, mode: 'continuable', name: 'reviewer' },
      },
      {
        seq: 6, time: 600, type: 'user/message', surfaceOp: 'append',
        data: {
          source: {
            kind: 'subagent-settled', senderSessionId: 'private-child-id', stopReason: 'completed',
            summary: 'private settlement summary',
          },
          content: [{ type: 'text', text: 'private child output' }],
        },
      },
    ];
    const items = projectNativeTimeline(events, [], undefined, { activities: true, showRunningActivities: true });
    expect(projectNativeTimeline(events, [], undefined, { activities: true })).toEqual(items);
    expect(items).toMatchObject([
      {
        kind: 'activity', sequence: 2,
        activity: { id: 'activity:tool:1', state: 'completed', title: 'Property register search' },
      },
      {
        kind: 'activity', sequence: 4,
        activity: { id: 'activity:tool:3', state: 'interrupted', title: 'CRM check' },
      },
      {
        kind: 'activity', sequence: 6,
        activity: { id: 'activity:subagent:5', kind: 'subagent', state: 'completed', detail: 'reviewer' },
      },
    ]);
    expect(JSON.stringify(items)).not.toMatch(/private-child-id|private settlement|private child output/u);
  });

  it('closes fixed comparable research only from its bounded collect outcome', () => {
    const items = projectNativeTimeline([
      {
        seq: 1, time: 100, type: 'subagent/catalog', surfaceOp: 'append',
        data: {
          version: 1, childId: 'session-valuation-comparables-11111111-1111-4111-8111-111111111111',
          childCreatedAt: 100, mode: 'one-shot', label: 'Research comparable sales',
        },
      },
      {
        seq: 2, time: 200, type: 'tool/call', surfaceOp: 'append',
        data: { callId: 'collect', name: 'estate_valuation_comparables_collect', arguments: '{"private":true}' },
      },
      {
        seq: 3, time: 300, type: 'tool/result', surfaceOp: 'append',
        data: { message: {
          toolCallId: 'collect', content: [{ type: 'text', text: '{"outcome":"completed","evidence":"private"}' }],
        } },
      },
    ], [], undefined, { activities: true, showRunningActivities: true });
    expect(items).toMatchObject([{
      kind: 'activity', sequence: 3,
      activity: { kind: 'subagent', state: 'completed', title: 'Sub-agent', detail: 'Research comparable sales' },
    }]);
    expect(JSON.stringify(items)).not.toMatch(/collect|private|session-valuation/u);
  });

  it('caps activity expansion while retaining every ordinary snapshot item', () => {
    const events = Array.from({ length: 4_000 }, (_, sequence) => ({
      seq: sequence, time: sequence, type: 'assistant/message', surfaceOp: 'append',
      data: { message: { content: [
        { type: 'reasoning', text: 'private' }, { type: 'text', text: `Message ${sequence}` },
      ] } },
    }));
    const items = projectNativeTimeline(events, [], undefined, { activities: true, maximumItems: 4_000 });
    expect(items).toHaveLength(4_000);
    expect(items.every(item => item.kind === 'message')).toBe(true);
    expect(items[0]).toMatchObject({ sequence: 0, text: 'Message 0' });
    expect(items.at(-1)).toMatchObject({ sequence: 3_999, text: 'Message 3999' });
  });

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

  it('correlates activity with one bounded older page without changing the requested cursor', async () => {
    const { workspace } = await createWorkspaceFixture();
    const request = (path: string, body: unknown) => workspace.runtimeRequest(new Request(
      `http://office.internal${path}`, { method: 'POST', body: JSON.stringify(body) },
    ), 'current');
    await request('/sessions', { header: { id: 'activity-page', createdAt: 1_000 } });
    await request('/sessions/activity-page/append', [
      {
        seq: 0, time: 1_000, type: 'tool/call', surfaceOp: 'append',
        data: { callId: 'private-call', name: 'estate_valuation_property_search', arguments: '{"secret":true}' },
      },
      {
        seq: 1, time: 2_000, type: 'tool/result', surfaceOp: 'append',
        data: { message: { toolCallId: 'private-call', content: [{ type: 'text', text: 'private result' }] } },
      },
    ]);
    const page = await workspace.nativeConversationHistory('activity-page', undefined, 1, true);
    expect(page).toMatchObject({
      nextBefore: 1,
      items: [{ kind: 'activity', sequence: 1, activity: { state: 'completed', title: 'CRM check' } }],
    });
    expect(JSON.stringify(page)).not.toMatch(/private-call|secret|private result/u);
  });

  it('does not charge older activity context against the requested page text budget', async () => {
    const { workspace } = await createWorkspaceFixture();
    const request = (path: string, body: unknown) => workspace.runtimeRequest(new Request(
      `http://office.internal${path}`, { method: 'POST', body: JSON.stringify(body) },
    ), 'current');
    await request('/sessions', { header: { id: 'activity-budget', createdAt: 1_000 } });
    await request('/sessions/activity-budget/append', [
      ...Array.from({ length: 32 }, (_, seq) => ({
        seq, time: seq, type: 'assistant/message', surfaceOp: 'append',
        data: { message: { content: [{ type: 'text', text: 'x'.repeat(32_000) }] } },
      })),
      {
        seq: 32, time: 32, type: 'assistant/message', surfaceOp: 'append',
        data: { message: { content: [{ type: 'text', text: 'Current answer' }] } },
      },
    ]);
    const page = await workspace.nativeConversationHistory('activity-budget', undefined, 1, true);
    expect(page?.items).toMatchObject([{ kind: 'message', sequence: 32, text: 'Current answer' }]);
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
