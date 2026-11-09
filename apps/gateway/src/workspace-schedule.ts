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
