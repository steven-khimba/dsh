/** Format an ISO instant for a datetime-local input in this browser's timezone. */
export function localDateTimeInputValue(
  iso: string | null | undefined,
): string {
  if (!iso) return "";
  const instant = new Date(iso);
  if (!Number.isFinite(instant.getTime())) return "";
  const local = new Date(
    instant.getTime() - instant.getTimezoneOffset() * 60_000,
  );
  return local.toISOString().slice(0, 16);
}

/** Format a calendar date in this browser's timezone. */
export function localDateInputValue(value: Date = new Date()): string {
  if (!Number.isFinite(value.getTime())) return "";
  const year = String(value.getFullYear()).padStart(4, "0");
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Convert a datetime-local value back to an instant. An unchanged display
 * keeps its exact original instant, including seconds and either side of a DST
 * overlap. Changed values must survive a browser-local round trip so a
 * non-existent wall time cannot be silently normalised.
 */
export function localDateTimeInputIso(
  value: string,
  originalIso?: string | null,
): string | null {
  if (!value) return null;
  if (originalIso && localDateTimeInputValue(originalIso) === value)
    return originalIso;
  const instant = new Date(value);
  if (
    !Number.isFinite(instant.getTime()) ||
    localDateTimeInputValue(instant.toISOString()) !== value
  )
    throw new RangeError("Choose a valid local date and time.");
  return instant.toISOString();
}

/** Display date (en-IE) for an ISO instant or Date in this browser's time zone. */
export function formatDisplayDate(value: string | Date): string {
  const instant = value instanceof Date ? value : new Date(value);
  return Number.isFinite(instant.getTime())
    ? new Intl.DateTimeFormat('en-IE', { dateStyle: 'medium' }).format(instant)
    : '';
}

/** Display date and time (en-IE) for an ISO instant or Date in this browser's time zone. */
export function formatDisplayDateTime(value: string | Date): string {
  const instant = value instanceof Date ? value : new Date(value);
  return Number.isFinite(instant.getTime())
    ? new Intl.DateTimeFormat('en-IE', { dateStyle: 'medium', timeStyle: 'short' }).format(instant)
    : '';
}

/** Display time (en-IE) for an ISO instant or Date in this browser's time zone. */
export function formatDisplayTime(value: string | Date): string {
  const instant = value instanceof Date ? value : new Date(value);
  return Number.isFinite(instant.getTime())
    ? new Intl.DateTimeFormat('en-IE', { timeStyle: 'short' }).format(instant)
    : '';
}

/** Calendar date at an instant in a workspace's configured IANA time zone. */
export function dateInTimeZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-IE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const year = parts.find(part => part.type === 'year')?.value;
  const month = parts.find(part => part.type === 'month')?.value;
  const day = parts.find(part => part.type === 'day')?.value;
  if (!year || !month || !day) throw new RangeError('Could not determine the workspace date.');
  return `${year}-${month}-${day}`;
}
