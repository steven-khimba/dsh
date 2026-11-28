import { Context } from '@deepseek-ai/cordis';
import { readFileSync } from 'node:fs';
import { SessionId, SessionLogOffset, SessionSeq, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools';
import { LiveVoiceRuntime, recentVoiceContext } from '../packages/hosted-office/src/live-voice-runtime.js';
import { RemotePersistence, VolatileHandle, VolatileSessionLimitError } from '../packages/hosted-office/src/persistence.js';

const voiceId = SessionId('voice-123e4567-e89b-42d3-a456-426614174000');
const header = (id: string, extra: Partial<SessionHeader> = {}): SessionHeader => ({
  id: SessionId(id), version: 4, createdAt: 1_000, isSeeded: false, delegationDepth: 0, ...extra,
});
const event = (type: SessionEvent['type'], seq: number, data: unknown): SessionEvent => ({
  type, seq: SessionSeq(seq), time: 1_000 + seq, data,
} as SessionEvent);

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('temporary live voice persistence', () => {
  it('registers the exact volatile namespace with the native session-log exclusion', () => {
    const source = readFileSync('packages/hosted-office/src/index.ts', 'utf8');
    expect(source).toContain('sessionLogDeepSeek.registerExclusion');
    expect(source).toContain('isReservedVolatileIdentity(sessionId)');
    expect(source).toContain('await withinDeadline(liveVoice.runtime.quiesce(), signal)');
    expect(source).toContain('liveVoice.runtime.resume()');
  });

  it('uses memory only for an exact reservation and rejects descendants while live or ended', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const persistence = new RemotePersistence(new Context());
    persistence.reserveVolatileSession(voiceId);
    const root = await persistence.create(header(voiceId));
    expect(root).toBeInstanceOf(VolatileHandle);
    await root.append([event('turn/start', 0, { turn: 1 })]);
    const detached = await root.read();
    (detached.events[0]!.data as { turn: number }).turn = 99;
    expect((await root.read()).events[0]!.data).toEqual({ turn: 1 });

    const childId = SessionId('agent-child');
    await expect(persistence.create(header(childId, {
      parentSession: voiceId, origin: 'subagent', isSeeded: true, delegationDepth: 1,
    }), { inheritedEventCount: SessionLogOffset(1) })).rejects.toThrow('cannot create descendants');
    expect(fetch).not.toHaveBeenCalled();
    await root.close();
    expect(persistence.isVolatileSession(voiceId)).toBe(false);
    await expect(persistence.create(header('late-descendant', {
      parentSession: voiceId, origin: 'subagent', isSeeded: true, delegationDepth: 1,
    }), { inheritedEventCount: SessionLogOffset(1) })).rejects.toThrow('cannot create descendants');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('only reserves the exact server voice namespace', () => {
    const persistence = new RemotePersistence(new Context());
    expect(() => persistence.reserveVolatileSession(SessionId('ordinary-session'))).toThrow('identity is invalid');
  });

  it('fails closed at the aggregate volatile session memory limit', async () => {
    const id = SessionId('voice-223e4567-e89b-42d3-a456-426614174000');
    const persistence = new RemotePersistence(new Context());
    persistence.reserveVolatileSession(id);
    const handle = await persistence.create(header(id));
    await expect(handle.append([event('turn/start', 0, { turn: 1, padding: 'x'.repeat(8 * 1024 * 1024) })]))
      .rejects.toBeInstanceOf(VolatileSessionLimitError);
    expect((handle as VolatileHandle).failed).toBe(true);
    await handle.close();
  });

  it('rejects a voice-looking client identity before it can become durable', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(new RemotePersistence(new Context()).create(header(voiceId)))
      .rejects.toThrow('not reserved by the runtime');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reads only a bounded tail from a saved source conversation', async () => {
    const savedId = SessionId('saved-source');
    const stored = { header: header(savedId), inheritedEventCount: 0, eventCount: 1_000, revision: '1' };
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      return Response.json(url.includes('/events?') ? [] : stored);
    }));
    const events = await new RemotePersistence(new Context()).readSavedEvents(savedId);
    expect(events).toEqual([]);
    expect(requests.some(url => url.includes('/events?offset=744&limit=256'))).toBe(true);
  });
});

describe('temporary live voice turn lifecycle', () => {
  it('returns valuation intake questions, retains the spoken answer and offers a review handoff', async () => {
    const events: SessionEvent[] = [];
    const registered: ToolDefinition[] = [];
    const prompts: unknown[] = [];
    let turn = 0;
    const agentContext = {
      get: vi.fn((name: string) => name === 'agentPresets' ? { mount: vi.fn(async () => {}) } : undefined),
      systemPrompt: { section: vi.fn(), getSectionOrder: vi.fn(() => 1) },
      tools: { restrict: vi.fn(), get: vi.fn(), register: vi.fn((tool: ToolDefinition) => registered.push(tool)) },
    };
    const execution = { signal: new AbortController().signal } as ToolRunContext;
    const agent = {
      followup: vi.fn((message: unknown) => { prompts.push(message); turn += 1; }),
      whenIdle: vi.fn(async () => {
        if (turn === 1) {
          const ask = registered.find(tool => tool.name === 'ask_voice_question');
          if (!ask) throw new Error('Missing voice question tool');
          events.push(event('tool/call', events.length, {
            turn: 1, step: 1, callId: 'call-question', name: 'estate_valuation_property_search', arguments: '{"query":"W91 Y04D"}',
          }));
          await ask.execute({ questions: [
            { id: 'valuation_purpose', question: 'What is the valuation for?', options: [{ label: 'Probate' }, { label: 'Sale' }] },
            { id: 'inspection_scope', question: 'Should I treat this as a desktop valuation?' },
          ] }, execution);
          events.push(event('assistant/message', events.length, {
            message: { role: 'assistant', content: [{ type: 'text', text: 'What is the valuation for, and should I treat it as a desktop valuation?' }] }, interrupted: false,
          }));
        } else {
          const prepare = registered.find(tool => tool.name === 'prepare_voice_task');
          if (!prepare) throw new Error('Missing review task tool');
          await prepare.execute({ task: 'Use the property-valuation skill to prepare a probate desktop valuation for W91 Y04D.' }, execution);
          events.push(event('assistant/message', events.length, {
            message: { role: 'assistant', content: [{ type: 'text', text: 'I have prepared the valuation task for your review.' }] }, interrupted: false,
          }));
        }
      }),
      cancel: vi.fn(),
    };
    const dispose = vi.fn(async () => {});
    const ctx = {
      agents: { create: vi.fn(async (options: { setup: (value: typeof agentContext) => Promise<void> }) => {
        await options.setup(agentContext);
        return { agent, dispose };
      }) },
    } as unknown as Context;
    const persistence = {
      reserveVolatileSession: vi.fn(() => () => {}), readSavedEvents: vi.fn(async () => []),
      volatileEventCount: vi.fn(async () => events.length),
      readVolatileEvents: vi.fn(async (_id: string, offset = 0) => events.slice(offset)), isVolatileSessionFailed: vi.fn(() => false),
    } as unknown as RemotePersistence;
    const runtime = new LiveVoiceRuntime(ctx, persistence);
    await runtime.start({ voiceId });

    await expect(runtime.turn({ voiceId, turnId: 'turn-eircode', text: 'Value W91 Y04D' })).resolves.toEqual({
      text: 'What is the valuation for, and should I treat it as a desktop valuation?', handoffs: [],
      questions: [
        { id: 'valuation_purpose', question: 'What is the valuation for?', options: [{ label: 'Probate' }, { label: 'Sale' }] },
        { id: 'inspection_scope', question: 'Should I treat this as a desktop valuation?' },
      ],
    });
    await expect(runtime.turn({
      voiceId, turnId: 'turn-answer', text: 'It is for probate, and yes, use a desktop valuation.',
    })).resolves.toEqual({
      text: 'I have prepared the valuation task for your review.',
      handoffs: [{ label: 'Review task in chat', destination: '#today', taskPrompt: 'Use the property-valuation skill to prepare a probate desktop valuation for W91 Y04D.' }],
    });
    expect(JSON.stringify(prompts[1])).toContain('It is for probate');
  });

  it('reports no stage for a queued turn and only reports allowlisted observed tool stages', async () => {
    const events: SessionEvent[] = [];
    let finish: (() => void) | undefined;
    let idle = Promise.resolve();
    const agent = {
      followup: vi.fn(() => { idle = new Promise<void>(resolve => { finish = resolve; }); }),
      whenIdle: vi.fn(() => idle), cancel: vi.fn(),
    };
    const agentContext = {
      get: vi.fn((name: string) => name === 'agentPresets' ? { mount: vi.fn(async () => {}) } : undefined),
      systemPrompt: { section: vi.fn(), getSectionOrder: vi.fn(() => 1) },
      tools: { restrict: vi.fn(), get: vi.fn(), register: vi.fn() },
    };
    const ctx = { agents: { create: vi.fn(async (options: { setup: (value: typeof agentContext) => Promise<void> }) => {
      await options.setup(agentContext); return { agent, dispose: vi.fn(async () => {}) };
    }) } } as unknown as Context;
    const persistence = {
      reserveVolatileSession: vi.fn(() => () => {}), readSavedEvents: vi.fn(async () => []),
      volatileEventCount: vi.fn(async () => events.length),
      readVolatileEvents: vi.fn(async (_id: string, offset = 0) => events.slice(offset)), isVolatileSessionFailed: vi.fn(() => false),
    } as unknown as RemotePersistence;
    const runtime = new LiveVoiceRuntime(ctx, persistence);
    await runtime.start({ voiceId });
    const active = runtime.turn({ voiceId, turnId: 'turn-progress', text: 'Value W91 Y04D' });
    const queued = runtime.turn({ voiceId, turnId: 'turn-queued', text: 'And use a desktop inspection' });
    await vi.waitFor(() => expect(agent.followup).toHaveBeenCalledOnce());
    await expect(runtime.progress({ voiceId, turnId: 'turn-queued' })).resolves.toEqual({ done: false });
    await expect(runtime.progress({ voiceId, turnId: 'turn-progress' })).resolves.toEqual({ done: false });
    expect(persistence.readVolatileEvents).toHaveBeenLastCalledWith(voiceId, 0);
    events.push(event('tool/call', 0, {
      turn: 1, step: 1, callId: 'call-property', name: 'estate_valuation_property_search', arguments: '{"query":"W91 Y04D"}',
    }));
    await expect(runtime.progress({ voiceId, turnId: 'turn-progress' })).resolves.toEqual({ stage: 'checking_property', done: false });
    expect(persistence.readVolatileEvents).toHaveBeenLastCalledWith(voiceId, 0);
    events.push(event('tool/call', 1, {
      turn: 1, step: 2, callId: 'call-address', name: 'estate_valuation_search_price_register', arguments: '{"eircode":"W91 Y04D"}',
    }));
    await expect(runtime.progress({ voiceId, turnId: 'turn-progress' })).resolves.toEqual({ stage: 'looking_up_eircode', done: false });
    expect(persistence.readVolatileEvents).toHaveBeenLastCalledWith(voiceId, 1);
    events.push(event('tool/call', 2, {
      turn: 1, step: 3, callId: 'call-comparables', name: 'estate_valuation_search_price_register', arguments: '{"locality":"Clane"}',
    }));
    await expect(runtime.progress({ voiceId, turnId: 'turn-progress' })).resolves.toEqual({ stage: 'checking_comparables', done: false });
    expect(persistence.readVolatileEvents).toHaveBeenLastCalledWith(voiceId, 2);
    events.push(event('tool/call', 3, {
      turn: 1, step: 4, callId: 'call-review', name: 'prepare_voice_task', arguments: '{"task":"Prepare the draft"}',
    }));
    await expect(runtime.progress({ voiceId, turnId: 'turn-progress' })).resolves.toEqual({ stage: 'preparing_review', done: false });
    expect(persistence.readVolatileEvents).toHaveBeenLastCalledWith(voiceId, 3);
    events.push(event('assistant/message', 4, {
      message: { role: 'assistant', content: [{ type: 'text', text: 'I found the property.' }] }, interrupted: false,
    }));
    finish?.();
    await expect(active).resolves.toMatchObject({ text: 'I found the property.' });
    const readsAfterCompletion = vi.mocked(persistence.readVolatileEvents).mock.calls.length;
    await expect(runtime.progress({ voiceId, turnId: 'turn-progress' })).resolves.toEqual({ stage: 'preparing_review', done: true });
    expect(persistence.readVolatileEvents).toHaveBeenCalledTimes(readsAfterCompletion);
    await vi.waitFor(() => expect(agent.followup).toHaveBeenCalledTimes(2));
    events.push(event('assistant/message', 5, {
      message: { role: 'assistant', content: [{ type: 'text', text: 'Desktop inspection noted.' }] }, interrupted: false,
    }));
    finish?.();
    await expect(queued).resolves.toMatchObject({ text: 'Desktop inspection noted.' });
  });

  it('expires an abandoned temporary session at the native lifetime backstop', async () => {
    vi.useFakeTimers();
    const dispose = vi.fn(async () => {});
    const agent = { followup: vi.fn(), whenIdle: vi.fn(async () => {}), cancel: vi.fn() };
    const mount = vi.fn(async () => {});
    const agentContext = {
      get: vi.fn((name: string) => name === 'agentPresets' ? { mount } : undefined),
      systemPrompt: { section: vi.fn(), getSectionOrder: vi.fn(() => 1) },
      tools: { restrict: vi.fn(), get: vi.fn(), register: vi.fn() },
    };
    const ctx = {
      agents: { create: vi.fn(async (options: { setup: (value: typeof agentContext) => Promise<void> }) => {
        await options.setup(agentContext);
        return { agent, dispose };
      }) },
    } as unknown as Context;
    const persistence = {
      reserveVolatileSession: vi.fn(() => () => {}),
      readSavedEvents: vi.fn(async () => []),
    } as unknown as RemotePersistence;
    const runtime = new LiveVoiceRuntime(ctx, persistence);
    await runtime.start({ voiceId });
    expect(mount).toHaveBeenCalledExactlyOnceWith(agentContext);
    expect(agentContext.systemPrompt.section).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringContaining('Every model-invocable skill enabled in this tenant’s Workspace is available through the skill tool.'),
    }));
    expect(mount.mock.invocationCallOrder[0]).toBeLessThan(agentContext.tools.restrict.mock.invocationCallOrder[0]!);

    await vi.advanceTimersByTimeAsync(13 * 60 * 1_000);
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
    expect(agent.cancel).toHaveBeenCalledWith(expect.objectContaining({ kind: 'hook' }));
    await expect(runtime.turn({ voiceId, turnId: 'turn-expired', text: 'Are you there?' })).rejects.toMatchObject({ status: 404 });
  });

  it('lets Stop cancel an unpublished start and disposes a handle that arrives late', async () => {
    const dispose = vi.fn(async () => {});
    const agent = { followup: vi.fn(), whenIdle: vi.fn(async () => {}), cancel: vi.fn() };
    let finishCreate: ((handle: { agent: typeof agent; dispose: typeof dispose }) => void) | undefined;
    const agentContext = {
      get: vi.fn(),
      systemPrompt: { section: vi.fn(), getSectionOrder: vi.fn(() => 1) },
      tools: { restrict: vi.fn(), get: vi.fn(), register: vi.fn() },
    };
    const ctx = {
      agents: { create: vi.fn(async (options: { setup: (value: typeof agentContext) => Promise<void> }) => {
        await options.setup(agentContext);
        return new Promise<{ agent: typeof agent; dispose: typeof dispose }>(resolve => { finishCreate = resolve; });
      }) },
    } as unknown as Context;
    const persistence = {
      reserveVolatileSession: vi.fn(() => () => {}),
      readSavedEvents: vi.fn(async () => []),
    } as unknown as RemotePersistence;
    const runtime = new LiveVoiceRuntime(ctx, persistence);
    const starting = runtime.start({ voiceId });
    await vi.waitFor(() => expect(ctx.agents.create).toHaveBeenCalledOnce());

    await expect(runtime.stop({ voiceId })).resolves.toEqual({ ok: true });
    await expect(starting).rejects.toMatchObject({ status: 409 });
    finishCreate?.({ agent, dispose });
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
    await expect(runtime.turn({ voiceId, turnId: 'turn-late', text: 'Must not run' })).rejects.toMatchObject({ status: 404 });
  });

  it('fences a delayed start when Stop reaches the runtime first', async () => {
    const create = vi.fn();
    const reserve = vi.fn();
    const runtime = new LiveVoiceRuntime(
      { agents: { create } } as unknown as Context,
      { reserveVolatileSession: reserve } as unknown as RemotePersistence,
    );
    await expect(runtime.stop({ voiceId })).resolves.toEqual({ ok: true });
    await expect(runtime.start({ voiceId })).rejects.toMatchObject({ status: 409 });
    expect(reserve).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('quiesces a pending start without waiting for uncancellable agent creation', async () => {
    const dispose = vi.fn(async () => {});
    const agent = { followup: vi.fn(), whenIdle: vi.fn(async () => {}), cancel: vi.fn() };
    let finishCreate: ((handle: { agent: typeof agent; dispose: typeof dispose }) => void) | undefined;
    const agentContext = {
      get: vi.fn(),
      systemPrompt: { section: vi.fn(), getSectionOrder: vi.fn(() => 1) },
      tools: { restrict: vi.fn(), get: vi.fn(), register: vi.fn() },
    };
    const ctx = {
      agents: { create: vi.fn(async (options: { setup: (value: typeof agentContext) => Promise<void> }) => {
        await options.setup(agentContext);
        return new Promise<{ agent: typeof agent; dispose: typeof dispose }>(resolve => { finishCreate = resolve; });
      }) },
    } as unknown as Context;
    const persistence = {
      reserveVolatileSession: vi.fn(() => () => {}),
      readSavedEvents: vi.fn(async () => []),
    } as unknown as RemotePersistence;
    const runtime = new LiveVoiceRuntime(ctx, persistence);
    const starting = runtime.start({ voiceId });
    await vi.waitFor(() => expect(ctx.agents.create).toHaveBeenCalledOnce());

    await expect(runtime.dispose()).resolves.toBeUndefined();
    await expect(starting).rejects.toMatchObject({ status: 503 });
    finishCreate?.({ agent, dispose });
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
  });

  it('deduplicates matching turns, rejects conflicts and drains before idempotent end completes', async () => {
    const events: SessionEvent[] = [];
    let finish: (() => void) | undefined;
    let idle = Promise.resolve();
    const followup = vi.fn(() => {
      idle = new Promise<void>(resolve => {
        finish = () => {
          events.push(event('assistant/message', events.length, {
            message: { role: 'assistant', content: [{ type: 'text', text: 'Spoken reply' }] }, interrupted: false,
          }));
          resolve();
        };
      });
    });
    const dispose = vi.fn(async () => {});
    const agent = { followup, whenIdle: () => idle, cancel: vi.fn() };
    const agentContext = {
      get: vi.fn(),
      systemPrompt: { section: vi.fn(), getSectionOrder: vi.fn(() => 1) },
      tools: { restrict: vi.fn(), get: vi.fn(), register: vi.fn() },
    };
    const ctx = {
      agents: { create: vi.fn(async (options: { setup: (value: typeof agentContext) => Promise<void> }) => {
        await options.setup(agentContext);
        return { agent, dispose };
      }) },
    } as unknown as Context;
    const persistence = {
      reserveVolatileSession: vi.fn(() => () => {}),
      readSavedEvents: vi.fn(async () => []),
      volatileEventCount: vi.fn(async () => events.length),
      readVolatileEvents: vi.fn(async (_id: string, offset = 0) => events.slice(offset)),
      isVolatileSessionFailed: vi.fn(() => false),
    } as unknown as RemotePersistence;
    const runtime = new LiveVoiceRuntime(ctx, persistence);
    await runtime.start({ voiceId });
    const first = runtime.turn({ voiceId, turnId: 'turn-0001', text: 'Hello' });
    await vi.waitFor(() => expect(followup).toHaveBeenCalledOnce());
    const duplicate = runtime.turn({ voiceId, turnId: 'turn-0001', text: ' Hello ' });
    const second = runtime.turn({ voiceId, turnId: 'turn-0002', text: 'Already admitted' });
    await expect(runtime.turn({ voiceId, turnId: 'turn-0001', text: 'Different' })).rejects.toMatchObject({ status: 409 });
    await expect(runtime.end({ voiceId })).resolves.toEqual({ ok: true, draining: true });
    await expect(runtime.turn({ voiceId, turnId: 'turn-0003', text: 'Too late' })).rejects.toMatchObject({ status: 409 });
    finish?.();
    await expect(first).resolves.toEqual({ text: 'Spoken reply', handoffs: [] });
    await expect(duplicate).resolves.toEqual({ text: 'Spoken reply', handoffs: [] });
    await vi.waitFor(() => expect(followup).toHaveBeenCalledTimes(2));
    finish?.();
    await expect(second).resolves.toEqual({ text: 'Spoken reply', handoffs: [] });
    await expect(runtime.end({ voiceId })).resolves.toEqual({ ok: true, draining: false });
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('stops an admitted turn before followup when cancellation wins the preflight read race', async () => {
    let releaseRead: (() => void) | undefined;
    const readBlocked = new Promise<void>(resolve => { releaseRead = resolve; });
    const followup = vi.fn();
    const agent = { followup, whenIdle: vi.fn(async () => {}), cancel: vi.fn() };
    const dispose = vi.fn(async () => {});
    const agentContext = {
      get: vi.fn(),
      systemPrompt: { section: vi.fn(), getSectionOrder: vi.fn(() => 1) },
      tools: { restrict: vi.fn(), get: vi.fn(), register: vi.fn() },
    };
    const ctx = {
      agents: { create: vi.fn(async (options: { setup: (value: typeof agentContext) => Promise<void> }) => {
        await options.setup(agentContext);
        return { agent, dispose };
      }) },
    } as unknown as Context;
    const persistence = {
      reserveVolatileSession: vi.fn(() => () => {}),
      readSavedEvents: vi.fn(async () => []),
      volatileEventCount: vi.fn(async () => { await readBlocked; return 0; }),
      readVolatileEvents: vi.fn(async () => []),
      isVolatileSessionFailed: vi.fn(() => false),
    } as unknown as RemotePersistence;
    const runtime = new LiveVoiceRuntime(ctx, persistence);
    await runtime.start({ voiceId });
    const turn = runtime.turn({ voiceId, turnId: 'turn-stop', text: 'Do not run' });
    await vi.waitFor(() => expect(persistence.volatileEventCount).toHaveBeenCalledOnce());
    const stopping = runtime.stop({ voiceId });
    releaseRead?.();
    await expect(turn).rejects.toMatchObject({ status: 409 });
    await expect(stopping).resolves.toEqual({ ok: true });
    expect(followup).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('becomes terminal after memory overflow even when agent disposal reports a prior failure', async () => {
    const agentContext = {
      get: vi.fn(),
      systemPrompt: { section: vi.fn(), getSectionOrder: vi.fn(() => 1) },
      tools: { restrict: vi.fn(), get: vi.fn(), register: vi.fn() },
    };
    const agent = {
      followup: vi.fn(), whenIdle: vi.fn(async () => {}),
      cancel: vi.fn(() => { throw new VolatileSessionLimitError(); }),
    };
    const dispose = vi.fn(async () => { throw new Error('driver already failed'); });
    const ctx = {
      agents: { create: vi.fn(async (options: { setup: (value: typeof agentContext) => Promise<void> }) => {
        await options.setup(agentContext);
        return { agent, dispose };
      }) },
    } as unknown as Context;
    const persistence = {
      reserveVolatileSession: vi.fn(() => () => {}),
      readSavedEvents: vi.fn(async () => []),
      volatileEventCount: vi.fn(async () => { throw new VolatileSessionLimitError(); }),
      readVolatileEvents: vi.fn(async () => { throw new VolatileSessionLimitError(); }),
      isVolatileSessionFailed: vi.fn(() => true),
    } as unknown as RemotePersistence;
    const runtime = new LiveVoiceRuntime(ctx, persistence);
    await runtime.start({ voiceId });
    await expect(runtime.turn({ voiceId, turnId: 'turn-full', text: 'Overflow' })).rejects.toMatchObject({ status: 413 });
    await expect(runtime.end({ voiceId })).resolves.toEqual({ ok: true, draining: false });
    await expect(runtime.stop({ voiceId })).resolves.toEqual({ ok: true });
    expect(dispose).toHaveBeenCalledOnce();
  });
});

describe('temporary live voice source context', () => {
  it('includes only bounded messages through the last completed turn', () => {
    const events = [
      event('turn/start', 0, { turn: 1 }),
      event('user/message', 1, { role: 'user', content: [{ type: 'text', text: 'Saved question' }], source: { kind: 'user' } }),
      event('assistant/message', 2, { message: { role: 'assistant', content: [{ type: 'text', text: 'Saved answer' }] }, interrupted: false }),
      event('turn/end', 3, { turn: 1 }),
      event('turn/start', 4, { turn: 2 }),
      event('user/message', 5, { role: 'user', content: [{ type: 'text', text: 'unfinished secret' }], source: { kind: 'user' } }),
    ];
    expect(recentVoiceContext(events)).toBe('User: Saved question\n\nReagent: Saved answer');
  });

  it('uses tail array positions rather than global sequence numbers', () => {
    const events = [
      event('user/message', 900, { role: 'user', content: [{ type: 'text', text: 'Completed' }], source: { kind: 'user' } }),
      event('turn/end', 901, { turn: 10 }),
      event('user/message', 902, { role: 'user', content: [{ type: 'text', text: 'Unfinished' }], source: { kind: 'user' } }),
    ];
    expect(recentVoiceContext(events)).toBe('User: Completed');
  });
});
