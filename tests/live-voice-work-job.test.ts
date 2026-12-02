import { describe, expect, it, vi } from 'vitest';
import {
  failReservedVoiceWork, findRecentReservedVoiceWork, genericVoiceWorkPrompt, hasAdmittedVoiceWorkEvent,
  markReservedVoiceWorkAdmitted, readReservedVoiceWork, readVoiceWorkJob, reserveVoiceWork, submitBrowserVoiceWork,
  voiceWorkIdentity,
} from '../apps/gateway/src/live-voice-work-job.js';
import { WorkspaceStore } from '../apps/gateway/src/workspace-store.js';
import { database } from './helpers.js';

describe('durable live voice workspace work', () => {
  it('uses a stable dedicated conversation identity for one accepted turn', async () => {
    const first = await voiceWorkIdentity('a'.repeat(32), 'voice-one', 'turn-one', 'workspace');
    const retry = await voiceWorkIdentity('a'.repeat(32), 'voice-one', 'turn-one', 'workspace');
    const later = await voiceWorkIdentity('a'.repeat(32), 'voice-one', 'turn-two', 'workspace');
    expect(first).toEqual(retry);
    expect(first.requestId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(first.conversationId).toMatch(/^voice-work-[A-Za-z0-9_-]{43}$/u);
    expect(later).not.toEqual(first);
  });

  it('persists an ignorable reservation once and derives status from ordinary turns', async () => {
    const store = new WorkspaceStore(database().storage as any);
    const owner = { store, workspaceId: 'a'.repeat(32) };
    const identity = await voiceWorkIdentity(owner.workspaceId, 'voice-one', 'turn-one', 'workspace');
    const prompt = genericVoiceWorkPrompt('Prepare a private summary of the property notes.');
    const input = { ...identity, kind: 'workspace' as const, prompt, title: 'Reagent voice request' };
    const reserved = reserveVoiceWork(owner, input);
    expect(reserveVoiceWork(owner, input)).toEqual(reserved);
    expect(store.session(identity.conversationId)?.eventCount).toBe(2);
    expect(readReservedVoiceWork(store, identity.conversationId)).toEqual(reserved);
    expect(readVoiceWorkJob(store, identity.conversationId)).toEqual({
      conversationId: identity.conversationId, status: 'queued',
    });

    store.append(identity.conversationId, [{ seq: 2, type: 'turn/start', data: { turn: 1 } }]);
    expect(readVoiceWorkJob(store, identity.conversationId).status).toBe('running');
    store.append(identity.conversationId, [{
      seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } },
    }]);
    expect(readVoiceWorkJob(store, identity.conversationId).status).toBe('completed');
  });

  it('rejects reuse of a reservation identity for different content', async () => {
    const store = new WorkspaceStore(database().storage as any);
    const owner = { store, workspaceId: 'a'.repeat(32) };
    const identity = await voiceWorkIdentity(owner.workspaceId, 'voice-one', 'turn-one', 'workspace');
    reserveVoiceWork(owner, {
      ...identity, kind: 'workspace', prompt: genericVoiceWorkPrompt('First request'), title: 'Reagent voice request',
    });
    expect(() => reserveVoiceWork(owner, {
      ...identity, kind: 'workspace', prompt: genericVoiceWorkPrompt('Different request'), title: 'Reagent voice request',
    })).toThrow(/conflict/u);
  });

  it('finds only a bounded recent reservation with the exact normalised brief', async () => {
    const store = new WorkspaceStore(database().storage as any);
    const owner = { store, workspaceId: 'a'.repeat(32) };
    const identity = await voiceWorkIdentity(owner.workspaceId, 'voice-first', 'turn-one', 'workspace');
    const prompt = genericVoiceWorkPrompt('Prepare  the PRIVATE summary.');
    reserveVoiceWork(owner, { ...identity, kind: 'workspace', prompt, title: 'Reagent voice request' });
    expect(findRecentReservedVoiceWork(store, {
      kind: 'workspace', prompt: genericVoiceWorkPrompt('prepare the private summary.'),
    }).map(item => item.conversationId)).toEqual([identity.conversationId]);
    expect(findRecentReservedVoiceWork(store, {
      kind: 'workspace', prompt: genericVoiceWorkPrompt('Prepare a different summary.'),
    })).toEqual([]);
    expect(findRecentReservedVoiceWork(store, {
      kind: 'workspace', prompt, now: Date.now() + 31 * 60 * 1_000,
    })).toEqual([]);
  });

  it('uses the ordinary browser request identity and requires an explicit Harness acknowledgement', async () => {
    const store = new WorkspaceStore(database().storage as any);
    const workspaceId = 'a'.repeat(32);
    const identity = await voiceWorkIdentity(workspaceId, 'voice-browser', 'turn-one', 'workspace');
    const reservation = reserveVoiceWork({ store, workspaceId }, {
      ...identity,
      kind: 'workspace',
      prompt: genericVoiceWorkPrompt('Prepare a private note.'),
      title: 'Reagent voice request',
    });
    const forward = vi.fn(async (request: Request) => {
      const body = await request.json() as {
        rpcId: string;
        payload: { args: { request: { sessionId: string; requestId: string; content: [{ text: string }] } } };
      };
      expect(body.payload.args.request).toMatchObject({
        sessionId: identity.conversationId,
        requestId: identity.requestId,
      });
      expect(body.payload.args.request.requestId).not.toContain('reagent-ios:');
      return Response.json({ rpcId: body.rpcId, result: { ok: true, value: { accepted: true } } });
    });
    await expect(submitBrowserVoiceWork(reservation, forward)).resolves.toMatchObject({ status: 200 });
    expect(forward).toHaveBeenCalledOnce();
  });

  it('projects a terminal admission failure and writes it idempotently', async () => {
    const store = new WorkspaceStore(database().storage as any);
    const workspaceId = 'a'.repeat(32);
    const identity = await voiceWorkIdentity(workspaceId, 'voice-failed', 'turn-one', 'workspace');
    reserveVoiceWork({ store, workspaceId }, {
      ...identity,
      kind: 'workspace',
      prompt: genericVoiceWorkPrompt('Prepare a private note.'),
      title: 'Reagent voice request',
    });
    failReservedVoiceWork(store, identity.conversationId, identity.requestId);
    failReservedVoiceWork(store, identity.conversationId, identity.requestId);
    expect(store.session(identity.conversationId)?.eventCount).toBe(3);
    expect(readVoiceWorkJob(store, identity.conversationId)).toEqual({
      conversationId: identity.conversationId, status: 'failed',
    });
  });

  it('records an admitted prompt durably and idempotently before its first turn starts', async () => {
    const store = new WorkspaceStore(database().storage as any);
    const workspaceId = 'a'.repeat(32);
    const identity = await voiceWorkIdentity(workspaceId, 'voice-admitted', 'turn-one', 'workspace');
    reserveVoiceWork({ store, workspaceId }, {
      ...identity, kind: 'workspace', prompt: genericVoiceWorkPrompt('Prepare a private note.'),
      title: 'Reagent voice request',
    });
    markReservedVoiceWorkAdmitted(store, identity.conversationId, identity.requestId);
    markReservedVoiceWorkAdmitted(store, identity.conversationId, identity.requestId);
    expect(hasAdmittedVoiceWorkEvent(store, identity.conversationId, identity.requestId)).toBe(true);
    expect(store.session(identity.conversationId)?.eventCount).toBe(3);
    expect(readVoiceWorkJob(store, identity.conversationId).status).toBe('queued');
  });
});
