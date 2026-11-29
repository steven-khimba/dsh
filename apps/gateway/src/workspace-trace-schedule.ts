interface TraceScheduleRow { taskId: string; time?: number }

export interface WorkspaceTraceScheduleOwner {
  env: { TRACE_ARCHIVE?: unknown };
  ctx: { storage: {
    get(key: string): Promise<unknown>;
    put(key: string, value: unknown): Promise<unknown>;
    delete(key: string): Promise<unknown>;
    getAlarm?: () => Promise<number | null>;
    sql?: { exec<T>(query: string, ...bindings: unknown[]): { toArray(): T[] } };
  } };
  deleting: boolean;
  deletionCleanup: boolean;
  listSchedules(callback: string): Promise<TraceScheduleRow[]>;
  getSchedule(taskId: string): Promise<TraceScheduleRow | undefined>;
  deleteSchedules(callback: string): void;
  schedule(delaySeconds: number, callback: string): Promise<TraceScheduleRow>;
  scheduleNextAlarm(): Promise<void>;
}

interface TraceScheduleState { active: number; successor?: Promise<string>; retry?: Promise<void> }
const states = new WeakMap<object, TraceScheduleState>();
const callback = 'drainTraceArchive';

function state(owner: object): TraceScheduleState {
  const existing = states.get(owner);
  if (existing) return existing;
  const created = { active: 0 };
  states.set(owner, created);
  return created;
}

async function unavailable(owner: WorkspaceTraceScheduleOwner): Promise<boolean> {
  return !owner.env.TRACE_ARCHIVE || owner.deleting || owner.deletionCleanup
    || Boolean(await owner.ctx.storage.get('deleted')) || Boolean(await owner.ctx.storage.get('deletionPending'));
}

export async function fenceWorkspaceTraceDrain(owner: WorkspaceTraceScheduleOwner): Promise<boolean> {
  if (!await unavailable(owner)) return false;
  owner.deleteSchedules(callback);
  await owner.ctx.storage.delete('trace:v1:retry-delay');
  return true;
}

async function futureTraceDrain(owner: WorkspaceTraceScheduleOwner): Promise<TraceScheduleRow | undefined> {
  try {
    const row = owner.ctx.storage.sql?.exec<{ id: string }>(
      'SELECT id FROM container_schedules WHERE callback=? AND time>? ORDER BY time,id LIMIT 1',
      callback, Math.floor(Date.now() / 1_000),
    ).toArray()[0];
    if (row) return await owner.getSchedule(row.id);
  } catch { /* Test doubles and older local stores may not expose the SDK table. */ }
  const pending = await owner.listSchedules(callback);
  return pending.find(row => row.time !== undefined && row.time * 1_000 > Date.now() + 500);
}

export function scheduleWorkspaceTraceRetry(owner: WorkspaceTraceScheduleOwner): Promise<void> {
  const current = state(owner);
  if (current.retry) return current.retry;
  const attempt = (async () => {
    if (await unavailable(owner)) return;
    const pending = await futureTraceDrain(owner);
    if (pending) return repairAlarm(owner, [pending]);
    const previous = await owner.ctx.storage.get('trace:v1:retry-delay');
    const delay = Math.min(300, (typeof previous === 'number' ? previous : 15) * 2);
    await owner.ctx.storage.put('trace:v1:retry-delay', delay);
    await owner.schedule(delay, callback);
  })();
  current.retry = attempt;
  void attempt.finally(() => { if (current.retry === attempt) current.retry = undefined; }).catch(() => undefined);
  return attempt;
}

async function repairAlarm(owner: WorkspaceTraceScheduleOwner, pending: readonly TraceScheduleRow[]): Promise<void> {
  if (typeof owner.ctx.storage.getAlarm !== 'function') return;
  const scheduledAt = Math.min(...pending.flatMap(row => row.time === undefined ? [] : [row.time * 1_000]));
  if (!Number.isFinite(scheduledAt)) return;
  const alarm = await owner.ctx.storage.getAlarm();
  if (alarm === null || alarm > scheduledAt) await owner.scheduleNextAlarm();
}

export async function scheduleWorkspaceTraceDrain(owner: WorkspaceTraceScheduleOwner): Promise<void> {
  const current = state(owner);
  if (await unavailable(owner)) return;
  if (current.active) {
    if (!current.successor) {
      const attempt = owner.schedule(1, callback).then(row => row.taskId);
      current.successor = attempt;
      void attempt.catch(() => { if (current.successor === attempt) current.successor = undefined; });
    }
    await current.successor;
    return;
  }
  const pending = await owner.listSchedules(callback);
  if (pending.length) return repairAlarm(owner, pending);
  await owner.schedule(30, callback);
}

export async function runWorkspaceTraceDrain<T>(owner: WorkspaceTraceScheduleOwner, operation: () => Promise<T>): Promise<T> {
  const current = state(owner);
  current.active += 1;
  try { return await operation(); }
  finally {
    current.active -= 1;
    const successor = current.successor;
    if (!current.active && successor) {
      const successorId = await successor;
      if (current.successor === successor) current.successor = undefined;
      if (!await fenceWorkspaceTraceDrain(owner)) {
        const durable = await owner.getSchedule(successorId);
        if (durable) await repairAlarm(owner, [durable]);
        else {
          const future = await futureTraceDrain(owner);
          if (future) await repairAlarm(owner, [future]);
          else await owner.schedule(1, callback);
        }
      }
    }
  }
}
