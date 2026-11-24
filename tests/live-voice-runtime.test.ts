import { Context } from '@deepseek-ai/cordis';
import { readFileSync } from 'node:fs';
import { SessionId, SessionLogOffset, SessionSeq, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  it('expires an abandoned temporary session at the native lifetime backstop', async () => {
    vi.useFakeTimers();
    const dispose = vi.fn(async () => {});
    const agent = { followup: vi.fn(), whenIdle: vi.fn(async () => {}), cancel: vi.fn() };
    const agentContext = {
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

  it('quiesces a pending start without waiting for uncancellable agent creation', async () => {
    const dispose = vi.fn(async () => {});
    const agent = { followup: vi.fn(), whenIdle: vi.fn(async () => {}), cancel: vi.fn() };
    let finishCreate: ((handle: { agent: typeof agent; dispose: typeof dispose }) => void) | undefined;
    const agentContext = {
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
      readVolatileEvents: vi.fn(async () => events),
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
      readVolatileEvents: vi.fn(async () => { await readBlocked; return []; }),
      isVolatileSessionFailed: vi.fn(() => false),
    } as unknown as RemotePersistence;
    const runtime = new LiveVoiceRuntime(ctx, persistence);
    await runtime.start({ voiceId });
    const turn = runtime.turn({ voiceId, turnId: 'turn-stop', text: 'Do not run' });
    await vi.waitFor(() => expect(persistence.readVolatileEvents).toHaveBeenCalledOnce());
    const stopping = runtime.stop({ voiceId });
    releaseRead?.();
    await expect(turn).rejects.toMatchObject({ status: 409 });
    await expect(stopping).resolves.toEqual({ ok: true });
    expect(followup).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('becomes terminal after memory overflow even when agent disposal reports a prior failure', async () => {
    const agentContext = {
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
