import { describe, expect, it, vi } from 'vitest';
import { createCorrelatedModelFetch } from '../packages/hosted-office/src/trace-correlation.js';

describe('model trace correlation', () => {
  it('adds ordered turn, step and attempt headers to model gateway requests', async () => {
    const requests: Request[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      requests.push(new Request(input, init));
      return new Response(null, { status: 200 });
    });
    let attempt = 0;
    const fetch = createCorrelatedModelFetch(fetchImpl, new URL('http://office.internal'), () => ({
      sessionId: 'session-one', turn: 4, step: 2, nextAttempt: () => ++attempt,
    }));

    await fetch('http://office.internal/anthropic/v1/messages', { method: 'POST', headers: { accept: 'text/event-stream' } });
    await fetch(new Request('http://office.internal/anthropic/messages', { method: 'POST' }));

    expect(requests.map(request => ({
      turn: request.headers.get('x-office-trace-turn'),
      step: request.headers.get('x-office-trace-step'),
      attempt: request.headers.get('x-office-trace-attempt'),
    }))).toEqual([
      { turn: '4', step: '2', attempt: '1' },
      { turn: '4', step: '2', attempt: '2' },
    ]);
    expect(requests[0]?.headers.get('accept')).toBe('text/event-stream');
  });

  it('does not expose trace headers to another origin or non-model route', async () => {
    const requests: Request[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      requests.push(new Request(input, init));
      return new Response(null, { status: 200 });
    });
    const fetch = createCorrelatedModelFetch(fetchImpl, new URL('http://office.internal'), () => ({
      sessionId: 'session-one', turn: 1, step: 1, nextAttempt: () => 1,
    }));

    await fetch('https://provider.example/anthropic/v1/messages');
    await fetch('http://office.internal/files');

    for (const request of requests) expect(request.headers.get('x-office-trace-turn')).toBeNull();
  });
});
