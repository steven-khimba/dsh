import type { Context } from '@deepseek-ai/cordis';
import '@deepseek-ai/dsh-agent';
import '@deepseek-ai/dsh-subagent';
import '@deepseek-ai/dsh-tools';
import '@deepseek-ai/dsh-host-webserver';
import '@deepseek-ai/dsh-workspace';
import type {} from '@deepseek-ai/dsh-tool-present/types';
import type {} from '@deepseek-ai/dsh-session-log-deepseek';
import type { JobView } from '@deepseek-ai/dsh-jobs';
import { isReservedVolatileIdentity, RemotePersistence } from './persistence.js';
import { DurableAttachments } from './attachments.js';
import { installStorage } from './storage.js';
import { hydrateFiles, syncFiles } from './files.js';
import { rpc } from './client.js';
import { ReadOnlySettingsController } from './read-only-settings.js';
import { renderAccountFooter } from './account-footer.js';
import * as nativeDeliverables from '@deepseek-ai/dsh-client-ui-deliverables';
import { SessionRecoveryGuard } from './session-recovery.js';
import { RunLeaseCheckpoint, armRunTaskTimer, clearRunTaskTimer, runLeaseRetryDelay, shouldEndRunLease, shouldRecheckRunLeaseAfterTreeWork, shouldRetryRunLeaseCheckpoint } from './lifecycle.js';
import { installHostedEmail } from './hosted-email.js';
import { installExactPresent } from './present.js';
import { TraceCorrelation } from './trace-correlation.js';
import { installMockCalendar } from './mock-calendar.js';
import { installTodoTools } from './todo-tools.js';
import { installHelpTool } from './help-tool.js';
import { installSignudocTools } from './signudoc-tools.js';
import { apply as applyVisualize } from '@nagi-ovo/dsh-visualize';
import { installDocumentPreviewRuntime } from './document-preview-runtime.js';
import { installLiveVoiceRuntime } from './live-voice-runtime.js';
import { voiceWorkToolAllowed } from './live-voice-tools.js';
import { installNativeSessionRename } from './native-session-rename.js';
import { installNativeSessionCreate } from './native-session-create.js';
import { installNativeSessionFork } from './native-session-fork.js';
import { installNativeSessionCancel } from './native-session-cancel.js';
import { installNativeSessionQueue } from './native-session-queue.js';
export const name = 'hosted-office';
export const inject = ['storage'];
const SHUTDOWN_TIMEOUT_MS = 50_000;
const JOB_STOP_TIMEOUT_MS = 15_000;
function withinDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    work.then(
      value => { signal.removeEventListener('abort', aborted); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', aborted); reject(error); },
    );
  });
}
export async function apply(ctx: Context) {
  await hydrateFiles();
  installStorage(ctx);
  await ctx.plugin(ReadOnlySettingsController);
  await installHostedEmail(ctx);
  // The native row is disabled so its client can be wrapped. Preserve its
  // authenticated server routes through a node-only plugin registration.
  await ctx.plugin({ name: 'office-deliverable-routes', inject: nativeDeliverables.inject, apply: nativeDeliverables.apply });
  await ctx.plugin(SessionRecoveryGuard);
  await ctx.plugin(TraceCorrelation);
  await ctx.inject(['sessionLogDeepSeek'], ctx => {
    ctx.effect(() => ctx.sessionLogDeepSeek.registerExclusion(({ sessionId }) => isReservedVolatileIdentity(sessionId)));
  });
  await ctx.inject(['tools', 'skills', 'fs'], visualizeContext => {
    applyVisualize(visualizeContext, { maxFragmentBytes: 750000, style: 'whale', selfRepair: true });
  });
  await ctx.plugin(RemotePersistence);
  await ctx.plugin(DurableAttachments, { dshHome: process.env.DSH_HOME, maxMessageImageBytes: 52428800 });
  await ctx.inject(['workspaceRegistry'], async ctx => {
    if (!ctx.workspaceRegistry.list().length) await ctx.workspaceRegistry.create(process.env.OFFICE_WORKSPACE_ROOT ?? '/workspace', 'My workspace');
  });
  await ctx.inject(['sessionPersistence', 'webServer', 'agents', 'subagents', 'tools', 'jobs'], async ctx => {
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const runGenerations = new Map<string, number>();
    const runOperations = new Map<string, Promise<void>>();
    const runCheckpoints = new Map<string, RunLeaseCheckpoint>();
    const runRetryAttempts = new Map<string, number>();
    const runRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
    let runtimeOperations = new AbortController();
    let quiescing = false;
    const flushPersistence = (signal?: AbortSignal) => {
      const persistence = ctx.sessionPersistence;
      if (!(persistence instanceof RemotePersistence)) throw new Error('Hosted persistence service is unavailable.');
      return persistence.flush({ signal });
    };
    installExactPresent(ctx, flushPersistence);
    installMockCalendar(ctx);
    installTodoTools(ctx, flushPersistence);
    installHelpTool(ctx);
    await ctx.inject(['userQuestions'], questionsContext => {
      installSignudocTools(questionsContext, questionsContext.userQuestions);
    });
    ctx.effect(() => installDocumentPreviewRuntime(ctx));
    const persistence = ctx.sessionPersistence;
    if (!(persistence instanceof RemotePersistence)) throw new Error('Hosted persistence service is unavailable.');
    const liveVoice = installLiveVoiceRuntime(ctx, persistence);
    ctx.effect(() => liveVoice.dispose);
    ctx.on('tools/pre-execute', (execution, next) => {
      if (execution.agent) {
        const session = execution.agent.session;
        // Walk delegation ancestry: a subagent child of a saved voice-work
        // session carries a different id but inherits the restriction.
        const parentOf = (id: string) => id === session.id
          ? session.header.parentSession
          : ctx.sessions.get(id as typeof session.id)?.header.parentSession;
        if (!voiceWorkToolAllowed(session.id, execution.name, parentOf)) {
          return Promise.resolve({ kind: 'deny', reason: 'This voice task can research and prepare private drafts. Use the owning workflow to send, publish or change records.' });
        }
      }
      return next();
    });
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/__office/voice-draft-policy', handler: (_req, res) => {
      res.writeHead(204); res.end();
    } }));
    const queueRunOperation = (sessionId: string, operation: (signal: AbortSignal) => Promise<void>) => {
      const signal = runtimeOperations.signal;
      const current = (runOperations.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(() => operation(signal));
      runOperations.set(sessionId, current);
      void current.finally(() => { if (runOperations.get(sessionId) === current) runOperations.delete(sessionId); }).catch(() => {});
      return current;
    };
    const clearRunRetry = (sessionId: string) => {
      clearTimeout(runRetryTimers.get(sessionId));
      runRetryTimers.delete(sessionId);
      runRetryAttempts.delete(sessionId);
    };
    const clearRunRetries = () => {
      for (const timer of runRetryTimers.values()) clearTimeout(timer);
      runRetryTimers.clear();
      runRetryAttempts.clear();
    };
    ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      // A settled background job can wake its owner. Once stop begins, reject
      // those wakes before another model step can launch more detached work.
      if (quiescing) return { kind: 'reject' };
      if (persistence.isVolatileSession(agent.session.id)) return next();
      clearRunRetry(agent.session.id);
      const checkpoint = runCheckpoints.get(agent.session.id);
      if (checkpoint) {
        checkpoint.supersede();
        runCheckpoints.delete(agent.session.id);
      }
      runGenerations.set(agent.session.id, (runGenerations.get(agent.session.id) ?? 0) + 1);
      // Schedule deliveries use a typed source, set by the scheduler rather than
      // the model. Once a scheduled message enters a run, the gateway keeps the
      // whole run ineligible for proactive To-Do changes.
      const scheduled = messages.some(message => (message.source as { kind: string }).kind === 'schedule');
      await queueRunOperation(agent.session.id, signal => rpc('/run/start', { sessionId: agent.session.id, scheduled }, signal));
      armRunTaskTimer(timers, agent.session.id, () => {
        agent.cancel({ kind: 'hook', reason: 'The 15 minute task limit was reached.' });
        for (const job of liveJobs()) {
          if (job.owner !== agent.id || job.status !== 'running') continue;
          try { ctx.jobs.kill(job.id, job.owner, 'The 15 minute task limit was reached.'); }
          catch { ctx.logger.warn(`Could not stop expired background job ${job.id}.`); }
        }
      });
      await hydrateFiles(runtimeOperations.signal); await syncFiles(runtimeOperations.signal);
      return next();
    });
    ctx.on('tools/execute', async (execution, next) => {
      if (execution.agent && persistence.isVolatileSession(execution.agent.id)) return next();
      await hydrateFiles(runtimeOperations.signal);
      try { return await next(); }
      finally {
        // A checkpoint failure must not mask an already-committed tool result
        // (possibly non-idempotent) with an error that invites a bad retry.
        // The idle checkpoint retries the sync; surface a warning only.
        try { await syncFiles(runtimeOperations.signal); }
        catch { ctx.logger.warn('Office checkpoint after a tool execution failed; the idle checkpoint will retry.'); }
      }
    });
    ctx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle' || persistence.isVolatileSession(agent.session.id)) return;
      const generation = runGenerations.get(agent.session.id) ?? 0;
      checkpointIdleRun(agent.session.id, generation);
    });
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/__office/flush', handler: async (_req, res) => {
      try { await flushPersistence(runtimeOperations.signal); await syncFiles(runtimeOperations.signal); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); }
      catch { res.writeHead(503); res.end('Save incomplete'); }
    } }));
    let stopping: Promise<void> | undefined;
    const jobIsLive = (job: JobView) => job.status === 'running' || job.status === 'stopping';
    const observedJobs = new Map<string, JobView>();
    const refreshVisibleJobs = () => {
      const include = (job: JobView) => observedJobs.set(job.id, job);
      // Seed jobs that predate the subscription and refresh projections. The
      // event stream remains authoritative for owners that unpublish while
      // their asynchronous scope cleanup is still cancelling their jobs.
      for (const job of ctx.jobs.list()) include(job);
      for (const agent of ctx.agents.list()) {
        for (const job of ctx.jobs.list(agent.session.id)) include(job);
      }
    };
    refreshVisibleJobs();
    const liveJobs = () => {
      refreshVisibleJobs();
      return [...observedJobs.values()].filter(jobIsLive);
    };
    const checkpointIdleRun = (sessionId: string, generation: number) => {
      const owner = ctx.agents.list().find(agent => agent.id === sessionId);
      if (!shouldRetryRunLeaseCheckpoint(quiescing, owner?.status, generation, runGenerations.get(sessionId) ?? 0)) return;
      if (runCheckpoints.has(sessionId)) return;
      const checkpoint = new RunLeaseCheckpoint();
      runCheckpoints.set(sessionId, checkpoint);
      void queueRunOperation(sessionId, async runtimeSignal => {
        // A newer turn can cut short the local tree wait. Let any admitted
        // durability writes finish and keep lease RPCs ordered across turns.
        await flushPersistence(runtimeSignal); await syncFiles(runtimeSignal);
        if (checkpoint.superseded) return;
        const treeSignal = AbortSignal.any([runtimeSignal, checkpoint.controller.signal]);
        let current = ctx.agents.list().find(agent => agent.id === sessionId);
        // Delegation tools return before their background children finish. Join
        // the exact root's progressing tree and repeat until it is stably idle.
        // A child can settle without waking its caller, while a delivered child
        // result can race this checkpoint and advance the parent's sequence.
        while (current) {
          const observedSequence = current.session.seq;
          let joined: boolean;
          try { joined = await withinDeadline(ctx.subagents.waitForTreeWork(current), treeSignal); }
          catch (error) {
            if (checkpoint.superseded && !runtimeSignal.aborted) return;
            throw error;
          }
          const latest = ctx.agents.list().find(agent => agent.id === sessionId);
          if (!latest) { current = undefined; break; }
          const currentGeneration = runGenerations.get(sessionId) ?? 0;
          if (shouldRecheckRunLeaseAfterTreeWork(joined, latest.status, generation,
            currentGeneration, observedSequence, latest.session.seq)) {
            current = latest;
            continue;
          }
          if (latest.status !== 'idle' || generation !== currentGeneration) {
            clearRunRetry(sessionId);
            return;
          }
          current = latest;
          break;
        }
        if (shouldEndRunLease(current?.status ?? 'idle', generation, runGenerations.get(sessionId) ?? 0,
          liveJobs(), sessionId)) {
          clearRunTaskTimer(timers, sessionId);
          await rpc('/run/end', { sessionId }, runtimeSignal);
        }
        clearRunRetry(sessionId);
      }).catch(() => {
        ctx.logger.error('Office save is incomplete. Retrying the durability checkpoint.');
        const current = ctx.agents.list().find(agent => agent.id === sessionId);
        const currentGeneration = runGenerations.get(sessionId) ?? 0;
        if (!shouldRetryRunLeaseCheckpoint(quiescing, current?.status, generation, currentGeneration)
          || runRetryTimers.has(sessionId)) return;
        const attempt = runRetryAttempts.get(sessionId) ?? 0;
        runRetryAttempts.set(sessionId, attempt + 1);
        const timer = setTimeout(() => {
          runRetryTimers.delete(sessionId);
          const latest = ctx.agents.list().find(agent => agent.id === sessionId);
          if (shouldRetryRunLeaseCheckpoint(quiescing, latest?.status, generation, runGenerations.get(sessionId) ?? 0)) {
            checkpointIdleRun(sessionId, generation);
          } else clearRunRetry(sessionId);
        }, runLeaseRetryDelay(attempt));
        runRetryTimers.set(sessionId, timer);
      }).finally(() => {
        if (runCheckpoints.get(sessionId) === checkpoint) runCheckpoints.delete(sessionId);
      });
    };
    ctx.jobs.events.subscribe({ owners: 'all' }, event => {
      if (event.type === 'output') return;
      if (event.type === 'removed') observedJobs.delete(event.job.id);
      else observedJobs.set(event.job.id, event.job);
      if (event.type === 'settled' && event.job.owner) {
        checkpointIdleRun(event.job.owner, runGenerations.get(event.job.owner) ?? 0);
      }
    });
    const waitForJobsToStop = async (deadline: number, signal: AbortSignal) => {
      const jobs = liveJobs();
      for (const job of jobs) {
        if (job.status === 'running') ctx.jobs.kill(job.id, job.owner, 'workspace stopping');
      }
      if (!jobs.length) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Background work did not stop before the save deadline.');
      await Promise.all(jobs.map(job => ctx.jobs.wait(job.id, remaining, job.owner, signal)));
      if (liveJobs().length && Date.now() >= deadline) {
        throw new Error('Background work did not stop before the save deadline.');
      }
    };
    const quiesceAndSave = () => {
      if (stopping) return stopping;
      let safeToResume = false;
      stopping = (async () => {
        quiescing = true;
        clearRunRetries();
        runtimeOperations.abort(new Error('Workspace is stopping.'));
        const signal = AbortSignal.timeout(SHUTDOWN_TIMEOUT_MS);
        await withinDeadline(liveVoice.runtime.quiesce(), signal);
        const jobDeadline = Date.now() + JOB_STOP_TIMEOUT_MS;
        // Cancelling is synchronous, while whenIdle follows the entire driver,
        // including tool finally hooks and any replacement work already admitted.
        // Repeat the snapshot because job settlement can wake an owner and an
        // agent can be published while the first group is converging. The bridge
        // blocks new browser traffic first, and the pre-step gate above prevents
        // a completion wake from launching another detached job.
        while (true) {
          const agents = ctx.agents.list();
          for (const agent of agents) if (agent.status === 'running') agent.cancel({ kind: 'user' });
          await withinDeadline(Promise.all(agents.map(agent => agent.whenIdle())), signal);
          await waitForJobsToStop(jobDeadline, signal);
          // Let registry settlement listeners publish any completion wake before
          // deciding that both registries have converged.
          await new Promise<void>(resolve => { setImmediate(resolve); });
          signal.throwIfAborted();
          if (!ctx.agents.list().some(agent => agent.status === 'running') && !liveJobs().length) break;
        }
        await withinDeadline(Promise.allSettled([...runOperations.values()]), signal);
        safeToResume = true;
        await flushPersistence(signal);
        await syncFiles(signal);
      })().catch((error: unknown) => {
        if (safeToResume) {
          runtimeOperations = new AbortController();
          quiescing = false;
          liveVoice.runtime.resume();
          for (const agent of ctx.agents.list()) {
            if (agent.status === 'idle') checkpointIdleRun(agent.session.id, runGenerations.get(agent.session.id) ?? 0);
          }
        }
        stopping = undefined;
        throw error;
      });
      return stopping;
    };
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/__office/stop', handler: async (_req, res) => {
      try {
        await quiesceAndSave();
        const remainingJobs = liveJobs().length;
        if (remainingJobs) throw new Error('Background work started after the final save.');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, liveJobs: remainingJobs }));
      }
      catch { res.writeHead(quiescing ? 504 : 503); res.end('Save incomplete'); }
    } }));
    const accountURL = new URL(process.env.OFFICE_ACCOUNT_URL ?? 'http://localhost:8787');
    const href = accountURL.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
    ctx.effect(() => ctx.webServer.tapIndex(html => renderAccountFooter(html, href)));
    ctx.effect(() => () => {
      quiescing = true;
      runtimeOperations.abort(new Error('Workspace runtime disposed.'));
      for (const timer of timers.values()) clearTimeout(timer);
      clearRunRetries();
      runGenerations.clear();
      runOperations.clear();
      runCheckpoints.clear();
      observedJobs.clear();
    });
    await ctx.inject(['sessionController', 'sessionTitle', 'sessionQuery', 'workspaceRegistry'], renameContext => {
      renameContext.effect(() => installNativeSessionRename(renameContext, persistence, () => quiescing));
      renameContext.effect(() => installNativeSessionCreate(renameContext, persistence, () => quiescing));
      renameContext.effect(() => installNativeSessionFork(renameContext, persistence, () => quiescing));
      renameContext.effect(() => installNativeSessionCancel(renameContext, () => quiescing));
      renameContext.effect(() => installNativeSessionQueue(renameContext, persistence, () => quiescing));
    });
  });
}
