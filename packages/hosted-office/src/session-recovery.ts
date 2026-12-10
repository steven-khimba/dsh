import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage, type ContextFormed } from '@deepseek-ai/dsh-llm';
import '@deepseek-ai/dsh-agent-loop';
import '@deepseek-ai/dsh-llm-retry';

// dsh-agent-loop owns this source at runtime, but its package entry point does
// not re-export the declaration from lib/types/runtime-context.d.ts.
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'runtime-context': { kind: 'runtime-context' } & ContextFormed;
  }
}

interface PendingRetry { turn: number; step: number; }

const RECOVERY_CONTEXT = 'A model connection retry was cancelled because newer user instructions arrived. The newest user-authored message is the current request and supersedes incompatible earlier work. Do not resume or repeat actions from the cancelled request unless the user asks.';

/**
 * Prevent a retried, now-stale model response from starting tools after the
 * user has steered the active turn. The original steering message stays in the
 * durable inbox; a hidden context item wakes it after cancellation completes.
 */
export class SessionRecoveryGuard {
  static inject = ['agents'];
  private pending = new WeakMap<Agent, PendingRetry>();
  private malformedRetry = new WeakMap<Agent, PendingRetry>();

  constructor(private ctx: Context) {
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id);
      if (!agent) return;
      if (event.type === 'step/end' || event.type === 'turn/end') this.malformedRetry.delete(agent);
      // The retry plugin only emits this event after selecting a retry policy.
      if (event.type === 'llm/retry') {
        this.pending.set(agent, { turn: event.data.turn, step: event.data.step });
        this.cancelIfSteered(agent);
        return;
      }
      const retry = this.pending.get(agent);
      if (!retry) return;
      if ((event.type === 'step/end' && event.data.turn === retry.turn && event.data.step === retry.step)
        || (event.type === 'turn/end' && event.data.turn === retry.turn)) this.pending.delete(agent);
    });

    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      if (message.source.kind === 'user') this.cancelIfSteered(agent);
    });

    // A malformed provider response cannot execute tools because the agent loop
    // validates and settles the whole assistant attempt before tool dispatch.
    // The harness surface for an unparseable assistant attempt is either
    // MALFORMED_RESPONSE (provider-level) or INVALID_TOOL_ARGUMENTS
    // (unterminated tool-call JSON). Retry the same step once for both so
    // previously completed steps remain durable and are not replayed. Keep
    // this separate from transport recovery, whose two-retry policy must
    // remain unchanged.
    ctx.on('agent/request-error', async ({ agent, turn, step, failure, signal }, next) => {
      if (failure.code !== 'MALFORMED_RESPONSE' && failure.code !== 'INVALID_TOOL_ARGUMENTS') return next();
      const retried = this.malformedRetry.get(agent);
      if (signal.aborted || (retried?.turn === turn && retried.step === step)) return next();
      this.malformedRetry.set(agent, { turn, step });
      return { kind: 'retry' };
    });
  }

  private cancelIfSteered(agent: Agent): void {
    if (agent.status !== 'running' || !this.pending.has(agent)
      || !agent.inbox.nextStep.some(message => message.source.kind === 'user')) return;
    this.pending.delete(agent);
    agent.cancel({ kind: 'hook', reason: 'New user instructions superseded a pending model retry.' }, { keepInbox: true });
    queueMicrotask(() => {
      if (this.ctx.agents.get(agent.id) !== agent) return;
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: RECOVERY_CONTEXT }],
        // The loop substitutes its authoritative runtime-context projection
        // for this wake item; it does not publish RECOVERY_CONTEXT as user text.
        source: { kind: 'runtime-context' },
      }));
    });
  }
}
