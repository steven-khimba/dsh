import type { Container } from '@cloudflare/containers';

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;

/**
 * Read the earliest active Harness Schedule occurrence from its durable unit.
 *
 * The native Schedule service owns validation and recurrence calculation. This
 * helper reads the current persisted record shape to arrange a Durable Object
 * wake-up after the workspace Container has gone idle.
 */
export function nextScheduleWakeAt(unit: unknown): number | undefined {
  const tasks = object(object(object(unit)?.tables)?.tasks);
  if (!tasks) return undefined;
  let earliest: number | undefined;
  for (const value of Object.values(tasks)) {
    const task = object(value);
    if (!task) continue;
    if (task.status !== 'active') continue;
    const scheduledAt = object(task.record)?.scheduledAt;
    if (typeof scheduledAt !== 'string') continue;
    const timestamp = Date.parse(scheduledAt);
    if (!Number.isFinite(timestamp)) continue;
    earliest = earliest === undefined ? timestamp : Math.min(earliest, timestamp);
  }
  return earliest;
}

export async function reconcileWorkspaceScheduleWake(
  container: Pick<Container, 'listSchedules' | 'deleteSchedules' | 'schedule' | 'scheduleNextAlarm'>,
  storage: Pick<DurableObjectStorage, 'getAlarm'>,
  readScheduledAt: () => number | undefined,
  armedId: string | undefined,
  overdueRetrySeconds: number,
): Promise<string | undefined> {
  const callback = 'wakeScheduledTask';
  const [pending, alarm] = await Promise.all([
    container.listSchedules<{ scheduledAt: string }>(callback),
    armedId === undefined ? null : storage.getAlarm(),
  ]);
  const scheduledAt = readScheduledAt();
  const now = Date.now();
  const wake = pending[0];
  const occurrence = scheduledAt === undefined ? undefined : new Date(scheduledAt).toISOString();
  // The SDK lists at most one row. Only this reconciler inserts this callback,
  // and it clears all older rows before arming a new one. An unknown ID is repaired.
  if (scheduledAt !== undefined && pending.length === 1 && wake
    && wake.taskId === armedId && wake.payload?.scheduledAt === occurrence) {
    const wakeAt = wake.time * 1000;
    const matchesTiming = scheduledAt > now ? Math.abs(wakeAt - scheduledAt) < 1000
      : overdueRetrySeconds === 1 || (wake.type === 'delayed' && wake.delayInSeconds === overdueRetrySeconds);
    if (matchesTiming) {
      // The SDK can leave a row without a timely platform alarm. Repair the
      // alarm itself and leave the wake's original deadline intact.
      if (alarm === null || alarm > Math.max(wakeAt, now + 1000)) await container.scheduleNextAlarm();
      return armedId;
    }
  }

  if (pending.length) container.deleteSchedules(callback);
  if (scheduledAt === undefined) return undefined;
  const delaySeconds = scheduledAt <= now ? overdueRetrySeconds : Math.max(1, Math.ceil((scheduledAt - now) / 1000));
  return (await container.schedule(delaySeconds, callback, { scheduledAt: occurrence })).taskId;
}

const weekMs = 7 * 24 * 60 * 60 * 1000;
const instant = (value: unknown): string | undefined => typeof value === 'string' && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString() : undefined;

function displayZone(value: unknown): string {
  if (typeof value !== 'string') return 'UTC';
  try { return new Intl.DateTimeFormat('en-IE', { timeZone: value }).resolvedOptions().timeZone; }
  catch { return 'UTC'; }
}

/** Read the native scheduler's next occurrence and acknowledged delivery directly from its durable task table. */
export function todayScheduleItems(tasks: unknown, nowMs: number) {
  const items = Object.values(object(tasks) ?? {}).flatMap(value => {
    const task = object(value);
    const record = object(task?.record);
    const status = task?.status ?? 'active';
    if (!record || typeof record.id !== 'string' || typeof record.title !== 'string') return [];
    if (!['active', 'paused', 'ended', 'inactive'].includes(String(status))) return [];
    const scheduledAt = status === 'active' ? instant(record.scheduledAt) : undefined;
    const delivery = object(task?.lastDelivery);
    const deliveredAt = instant(delivery?.deliveredAt);
    const lastDelivery = deliveredAt ? {
      deliveredAt,
      targetSessionId: typeof delivery?.targetSessionId === 'string' ? delivery.targetSessionId : undefined,
    } : undefined;
    const running = status === 'active' && typeof object(task?.pendingDelivery)?.targetSessionId === 'string';
    return [{
      id: record.id, title: record.title, scheduledAt, timezone: displayZone(record.timeZone), running, lastDelivery,
    }];
  });
  const pending = items.filter(item => item.running || (item.scheduledAt && Date.parse(item.scheduledAt) < nowMs));
  const upcoming = items.filter(item => !pending.includes(item) && item.scheduledAt && Date.parse(item.scheduledAt) <= nowMs + weekMs);
  const latest = items.filter(item => !pending.includes(item) && !upcoming.includes(item)
    && item.lastDelivery && Date.parse(item.lastDelivery.deliveredAt) >= nowMs - weekMs);
  const byOccurrence = (a: typeof items[number], b: typeof items[number]) => (a.scheduledAt ?? '').localeCompare(b.scheduledAt ?? '')
    || a.id.localeCompare(b.id);
  return [
    ...pending.sort((a, b) => Number(b.running) - Number(a.running) || byOccurrence(a, b)).slice(0, 5),
    ...upcoming.sort(byOccurrence).slice(0, 5),
    ...latest.sort((a, b) => (b.lastDelivery?.deliveredAt ?? '').localeCompare(a.lastDelivery?.deliveredAt ?? '')).slice(0, 3),
  ];
}
