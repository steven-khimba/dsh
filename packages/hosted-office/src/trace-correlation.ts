import { AsyncLocalStorage } from 'node:async_hooks';
import type { Context } from '@deepseek-ai/cordis';
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm';

export interface ModelTracePosition {
  sessionId: string;
  turn: number;
  step: number;
}

interface ActiveModelTrace extends ModelTracePosition {
  nextAttempt(): number;
}

const activeTrace = new AsyncLocalStorage<ActiveModelTrace>();

function modelMessagesRequest(input: RequestInfo | URL, gateway: URL): boolean {
  let url: URL;
  try {
    url = new URL(input instanceof Request ? input.url : String(input));
  } catch {
    return false;
  }
  if (url.origin !== gateway.origin) return false;
  const root = gateway.pathname.replace(/\/$/, '');
  return url.pathname === `${root}/anthropic/messages` || url.pathname === `${root}/anthropic/v1/messages`;
}

/** Add model-hidden trace identity only to the private Office model gateway. */
export function createCorrelatedModelFetch(
  fetchImpl: typeof globalThis.fetch,
  gateway: URL,
  current: () => ActiveModelTrace | undefined = () => activeTrace.getStore(),
): typeof globalThis.fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const trace = current();
    if (!trace || !modelMessagesRequest(input, gateway)) return fetchImpl(input, init);
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers !== undefined) new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    headers.set('x-office-trace-turn', String(trace.turn));
    headers.set('x-office-trace-step', String(trace.step));
    headers.set('x-office-trace-attempt', String(trace.nextAttempt()));
    return fetchImpl(input, { ...init, headers });
  };
}

async function* correlatedStream<T>(trace: ActiveModelTrace, source: () => AsyncIterable<T>): AsyncGenerator<T> {
  const iterator = activeTrace.run(trace, () => source()[Symbol.asyncIterator]());
  let complete = false;
  try {
    while (true) {
      const item = await activeTrace.run(trace, () => iterator.next());
      if (item.done) { complete = true; return; }
      yield item.value;
    }
  } finally {
    if (!complete && iterator.return) await activeTrace.run(trace, () => iterator.return!());
  }
}

/** Correlate provider HTTP attempts with the durable session turn and step. */
export class TraceCorrelation {
  private positions = new Map<string, Omit<ModelTracePosition, 'sessionId'>>();
  private attempts = new Map<string, number>();

  constructor(ctx: Context) {
    const gateway = new URL(process.env.OFFICE_GATEWAY ?? 'http://office.internal');
    const originalFetch = globalThis.fetch;
    const tracedFetch = createCorrelatedModelFetch(originalFetch.bind(globalThis), gateway);
    globalThis.fetch = tracedFetch;

    ctx.on('session/event', (session, event) => {
      if (event.type === 'step/start') {
        this.positions.set(session.id, { turn: event.data.turn, step: event.data.step });
      } else if (event.type === 'step/end') {
        this.positions.delete(session.id);
        this.attempts.delete(`${session.id}:${event.data.turn}:${event.data.step}`);
      }
    });
    ctx.on('session/disposed', session => {
      this.positions.delete(session.id);
      for (const key of this.attempts.keys()) if (key.startsWith(`${session.id}:`)) this.attempts.delete(key);
    });
    ctx.on('llm/stream', (options, next) => {
      if (options.sessionId === undefined || !isAgentLoopRequest(options)) return next();
      const sessionId = String(options.sessionId);
      const position = this.positions.get(sessionId);
      if (!position) return next();
      const key = `${sessionId}:${position.turn}:${position.step}`;
      const trace: ActiveModelTrace = {
        sessionId,
        ...position,
        nextAttempt: () => {
          const attempt = (this.attempts.get(key) ?? 0) + 1;
          this.attempts.set(key, attempt);
          return attempt;
        },
      };
      return correlatedStream(trace, next);
    }, { global: true, prepend: true });
    ctx.effect(() => () => {
      if (globalThis.fetch === tracedFetch) globalThis.fetch = originalFetch;
      this.positions.clear();
      this.attempts.clear();
    });
  }
}
