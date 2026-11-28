import { describe, expect, it, vi } from 'vitest';
import { readVoiceChatHistory, voiceChatHistoryRequest } from '../apps/gateway/src/live-voice-chat-history.js';
import { valuationPrompt } from '../apps/gateway/src/live-voice-valuation-job.js';
import { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';
import { database } from './helpers.js';

function fixture() {
  const db = database();
  const store = new WorkspaceStore(db.storage as any);
  const create = (id: string, createdAt: number, title: string,
    messages: Array<{ role: 'user' | 'assistant'; text: string }>,
    extra: { voice?: boolean; status?: 'capturing' | 'complete' | 'incomplete' } = {}) => {
    store.createSession({ header: { id, createdAt, ...(extra.voice ? { voiceTranscript: true } : {}) } });
    const events: any[] = [{ seq: 0, time: createdAt, type: 'session/title', data: { title } }];
    for (const message of messages) {
      const seq = events.length;
      events.push(message.role === 'user'
        ? { seq, time: createdAt + seq, type: 'user/message', surfaceOp: 'append', data: {
          content: [{ type: 'text', text: message.text }], source: { kind: 'user' },
        } }
        : { seq, time: createdAt + seq, type: 'assistant/message', surfaceOp: 'append', data: { message: {
          role: 'assistant', content: [{ type: 'text', text: message.text }],
        } } });
    }
    if (extra.status) events.push({ seq: events.length, time: createdAt + events.length,
      type: 'plugin:reagent.voice/transcript-status', data: { status: extra.status } });
    store.append(id, events);
  };
  return { store, create, db };
}

describe('live voice saved-chat history', () => {
  it('validates a small mode-specific request surface', () => {
    expect(voiceChatHistoryRequest.parse({ mode: 'latest_chat', query: 'valuation' })).toEqual({
      mode: 'latest_chat', query: 'valuation',
    });
    expect(voiceChatHistoryRequest.parse({ mode: 'search', query: 'valuation', latest: true })).toEqual({
      mode: 'search', query: 'valuation', latest: true,
    });
    expect(voiceChatHistoryRequest.parse({ mode: 'conversation' })).toEqual({ mode: 'conversation' });
    expect(() => voiceChatHistoryRequest.parse({ mode: 'search', query: '', conversationId: 'injected' })).toThrow();
  });

  it('reads the latest ordinary chat while excluding calls and the selected source when another chat exists', () => {
    const { store, create } = fixture();
    create('older-chat', 100, 'Probate valuation', [{ role: 'user', text: 'Please value Oak House.' }]);
    create('selected-chat', 200, 'Selected', [{ role: 'user', text: 'Current selected chat.' }]);
    create('latest-call', 300, 'Live voice call', [{ role: 'user', text: 'A recorded call.' }],
      { voice: true, status: 'complete' });
    expect(readVoiceChatHistory(store, { mode: 'latest_chat' }, { sourceSessionId: 'selected-chat' })).toMatchObject({
      status: 'found', conversation: { conversationId: 'older-chat', title: 'Probate valuation', kind: 'chat' },
    });
  });

  it('returns only a finalised latest call and never exposes an active capture', () => {
    const { store, create } = fixture();
    create('complete-call', 100, 'Live voice call', [{ role: 'user', text: 'Earlier call.' }],
      { voice: true, status: 'complete' });
    create('active-call', 200, 'Renamed while capturing', [{ role: 'user', text: 'Still capturing.' }],
      { voice: true, status: 'capturing' });
    expect(readVoiceChatHistory(store, { mode: 'latest_call' })).toMatchObject({
      status: 'found', conversation: { conversationId: 'complete-call', messages: [{ text: 'Earlier call.' }] },
    });
  });

  it('finds a valuation request without exposing its skill command', () => {
    const { store, create } = fixture();
    create('valuation', 200, 'Untitled conversation', [
      { role: 'user', text: '/property-valuation\nPrepare the draft property valuation report requested during my live Reagent call.\nInternal runtime instructions.\n{"subject":"Oak House","purpose":"Probate","inspectionScope":"Desktop review"}' },
      { role: 'assistant', text: 'I started the valuation for Oak House and need the inspection scope.' },
    ]);
    expect(readVoiceChatHistory(store, { mode: 'search', query: 'our last chat started a property valuation' })).toEqual({
      status: 'found',
      conversation: {
        conversationId: 'valuation', title: 'Untitled conversation', kind: 'chat', updatedAt: 202,
        messages: [{ role: 'assistant', text: 'I started the valuation for Oak House and need the inspection scope.' }],
        results: [], valuation: 'queued', valuationSubject: 'Oak House', valuationPurpose: 'Probate',
      },
      searchIncomplete: false,
    });
  });

  it('recognises a saved valuation intake with the full permitted field lengths', () => {
    const { store, create } = fixture();
    const subject = 'Oak House'.padEnd(500, 'a');
    const purpose = 'Probate'.padEnd(400, 'b');
    create('full-intake', 200, 'Untitled conversation', [{ role: 'user', text: valuationPrompt({
      subject, purpose, inspectionScope: 'Desktop'.padEnd(400, 'c'), details: '"'.repeat(4_000),
    }) }]);

    expect(readVoiceChatHistory(store, { mode: 'latest_chat' })).toMatchObject({
      status: 'found', conversation: { valuation: 'queued', valuationSubject: subject, valuationPurpose: purpose },
    });
  });

  it.each([0, 55])('excludes a replaced valuation intake with %i following events', followingEvents => {
    const { store, create } = fixture();
    create('replaced-intake', 200, 'Routine notes', [{ role: 'user', text: valuationPrompt({
      subject: 'Old Orchard House', purpose: 'Probate', inspectionScope: 'Desktop',
    }) }]);
    store.append('replaced-intake', [
      { seq: 2, time: 202, type: 'user/message', surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
        data: { content: [{ type: 'text', text: 'Retained note' }], source: { kind: 'user' } } },
      ...Array.from({ length: followingEvents }, (_, index) => ({ seq: 3 + index, time: 203 + index, type: 'tool/call', data: {} })),
    ]);

    expect(readVoiceChatHistory(store, { mode: 'search', query: 'Old Orchard House' })).toEqual({
      status: 'not_found', searchIncomplete: followingEvents > 0,
    });
    const latest = readVoiceChatHistory(store, { mode: 'latest_chat' });
    expect(latest).toMatchObject({
      status: 'found', conversation: { conversationId: 'replaced-intake', messages: [] },
    });
    expect(latest).not.toHaveProperty('conversation.valuationSubject');
    expect(latest).not.toHaveProperty('conversation.valuationPurpose');
  });

  it('reports a failed valuation when its original request precedes the recent event window', () => {
    const { store, create } = fixture();
    create('failed-valuation', 200, 'Untitled conversation', [{ role: 'user',
      text: '/property-valuation\nPrepare the draft property valuation report requested during my live Reagent call.\n{"subject":"Oak House","purpose":"Probate","inspectionScope":"Desktop review"}',
    }]);
    store.append('failed-valuation', [
      { seq: 2, time: 202, type: 'turn/start', data: {} },
      ...Array.from({ length: 55 }, (_, index) => ({ seq: 3 + index, time: 203 + index, type: 'tool/call', data: {} })),
      { seq: 58, time: 258, type: 'turn/end', data: { reason: { kind: 'error' } } },
    ]);
    const eventPage = vi.spyOn(store, 'eventPage');
    const readEvents = vi.spyOn(store, 'readEvents');
    expect(readVoiceChatHistory(store, { mode: 'search', query: 'property valuation', latest: true })).toMatchObject({
      status: 'found', conversation: { valuation: 'failed', valuationSubject: 'Oak House', results: [] },
    });
    expect(eventPage.mock.calls.filter(([id, , limit]) => id === 'failed-valuation' && limit === 50)).toHaveLength(1);
    expect(readEvents.mock.calls.filter(([id, offset, limit]) => id === 'failed-valuation' && offset === 0 && limit === 12))
      .toHaveLength(1);
  });

  it('returns bounded candidates for ambiguous searches', () => {
    const { store, create } = fixture();
    create('one', 100, 'Oak House', [{ role: 'user', text: 'Property valuation' }]);
    create('two', 200, 'Oak Lodge', [{ role: 'assistant', text: 'Property valuation ready' }]);
    expect(readVoiceChatHistory(store, { mode: 'search', query: 'Oak property valuation' })).toMatchObject({
      status: 'multiple', candidates: [{ conversationId: 'two' }, { conversationId: 'one' }],
    });
  });

  it('chooses the newest matching body when the caller asks for the latest match', () => {
    const { store, create } = fixture();
    create('older-title', 100, 'Property valuation', [{ role: 'assistant', text: 'Old valuation.' }]);
    create('newer-body', 200, 'Oak House', [{ role: 'assistant', text: 'The property valuation was started.' }]);
    const eventPage = vi.spyOn(store, 'eventPage');
    const propertyResults = vi.spyOn(store, 'propertyResults');
    expect(readVoiceChatHistory(store, { mode: 'search', query: 'property valuation', latest: true })).toMatchObject({
      status: 'found', conversation: { conversationId: 'newer-body' },
    });
    expect(eventPage.mock.calls).toEqual([
      ['newer-body', undefined, 50], ['older-title', undefined, 50],
    ]);
    expect(propertyResults.mock.calls).toEqual([['newer-body']]);
  });

  it('does not search or return a message removed by a later replacement operation', () => {
    const { store, create } = fixture();
    create('replaced', 100, 'Routine notes', [{ role: 'user', text: 'Private superseded phrase' }]);
    store.append('replaced', [{
      seq: 2, time: 102, type: 'user/message',
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
      data: { content: [{ type: 'text', text: 'Current retained phrase' }], source: { kind: 'user' } },
    }]);
    expect(readVoiceChatHistory(store, { mode: 'search', query: 'superseded phrase' })).toEqual({
      status: 'not_found', searchIncomplete: false,
    });
  });

  it('retains exact presented result filenames for the selected winner only', () => {
    const { store, create, db } = fixture();
    create('result-chat', 100, 'Probate result', [{ role: 'assistant', text: 'The draft is ready.' }]);
    const presented = {
      seq: 2, time: 102, type: 'deliverables/presented',
      data: { turn: 1, callId: 'present-result', files: [{ path: '/workspace/Oak House.docx', exact: true }] },
    };
    db.raw.prepare('INSERT INTO office_events VALUES(?,?,?)').run('result-chat', 2, JSON.stringify(presented));
    db.raw.prepare('UPDATE office_sessions SET next_seq=3 WHERE id=?').run('result-chat');
    db.raw.prepare('UPDATE office_sessions SET result_refs_json=? WHERE id=?').run(JSON.stringify([{
      referenceId: 'b70112d4-8fc7-4ea0-9095-2e3a74e58f00', artifactId: '6c8effd6-d004-47a3-b4a6-c723d0801fa2',
      filename: 'Oak House.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: 1024, digest: 'a'.repeat(64), artifactVersion: 1, propertyId: null, instructionId: null,
      attributed: false, presentationVerified: true, presentedEventSeq: 2, createdAt: 102,
    }]), 'result-chat');
    create('other-chat', 200, 'Routine', [{ role: 'assistant', text: 'No result here.' }]);
    const propertyResults = vi.spyOn(store, 'propertyResults');

    expect(readVoiceChatHistory(store, { mode: 'search', query: 'probate result' })).toMatchObject({
      status: 'found', conversation: { conversationId: 'result-chat', results: [{ filename: 'Oak House.docx' }] },
    });
    expect(propertyResults.mock.calls).toEqual([['result-chat']]);
  });

  it('opens only a conversation fenced by the current live-call scope', () => {
    const { store, create } = fixture();
    create('allowed', 100, 'Allowed', [{ role: 'user', text: 'Probate valuation for Oak House.' }]);
    create('other', 200, 'Other', [{ role: 'user', text: 'Another private chat.' }]);
    expect(readVoiceChatHistory(store, { mode: 'conversation', query: 'Oak' }, { recentMatchId: 'allowed' })).toMatchObject({
      status: 'found', conversation: { conversationId: 'allowed', messages: [{ text: 'Probate valuation for Oak House.' }] },
    });
    expect(readVoiceChatHistory(store, { mode: 'conversation', conversationId: 'other' },
      { recentMatchId: 'allowed' })).toEqual({ status: 'not_found', searchIncomplete: false });
    expect(readVoiceChatHistory(store, { mode: 'conversation', conversationId: 'other' },
      { allowedConversationIds: new Set(['other']) })).toMatchObject({ status: 'found', conversation: { conversationId: 'other' } });
  });

  it('finds an old exact title without scanning its capped body', () => {
    const { store, create } = fixture();
    const messages = Array.from({ length: 35 }, (_, index) => ({ role: 'user' as const, text: `ordinary note ${index}` }));
    create('old-title', 100, 'Ballymore valuation', messages);
    create('newer', 200, 'Routine', [{ role: 'user', text: 'Newer chat.' }]);
    expect(readVoiceChatHistory(store, { mode: 'search', query: 'Ballymore valuation' })).toMatchObject({
      status: 'found', conversation: { conversationId: 'old-title' }, searchIncomplete: false,
    });
  });
});
