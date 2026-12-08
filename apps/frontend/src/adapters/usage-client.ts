/** Calendar period for the administrator Usage report. */
export type UsagePeriod = 'day' | 'week' | 'month';

export interface UsageCounts {
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
}

export interface UserUsageRow extends UsageCounts {
  readonly userId: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly role: 'owner' | 'admin' | 'member' | 'removed' | 'system';
  readonly status: 'active' | 'inactive' | 'removed' | 'system';
}

export interface DailyUsagePoint extends UsageCounts { readonly day: string }

/** The gateway's organisation-scoped Usage report response. */
export interface OrganisationUsage {
  readonly organisationId: string;
  readonly period: UsagePeriod;
  readonly startDay: string;
  readonly endDay: string;
  readonly dailyRequestLimit: number;
  readonly todayRequests: number;
  readonly totals: UsageCounts;
  readonly users: readonly UserUsageRow[];
  readonly dailySeries: readonly DailyUsagePoint[];
}

type UnknownRecord = Record<string, unknown>;

const record = (value: unknown): UnknownRecord | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as UnknownRecord : undefined;

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : -1;
}

function parseCounts(value: unknown): UsageCounts {
  const raw = record(value);
  if (!raw) throw new Error('The usage response was not valid.');
  const counts = {
    requests: count(raw['requests']), inputTokens: count(raw['inputTokens']),
    outputTokens: count(raw['outputTokens']), cacheReadTokens: count(raw['cacheReadTokens']),
    cacheWriteTokens: count(raw['cacheWriteTokens']), reasoningTokens: count(raw['reasoningTokens']),
    totalTokens: count(raw['totalTokens']),
  };
  if (Object.values(counts).some(value => value < 0)) throw new Error('The usage response was not valid.');
  return counts;
}

function parseUser(value: unknown): UserUsageRow {
  const raw = record(value);
  if (!raw || typeof raw['userId'] !== 'string' || !['owner', 'admin', 'member', 'removed', 'system'].includes(String(raw['role']))
    || !['active', 'inactive', 'removed', 'system'].includes(String(raw['status']))) throw new Error('The usage response was not valid.');
  const field = (key: string): string | undefined => typeof raw[key] === 'string' && raw[key] !== '' ? raw[key] : undefined;
  const text = (key: string): string | null => field(key) ?? null;
  return {
    userId: field('userId') ?? raw['userId'], name: text('name'), email: text('email'), role: raw['role'] as UserUsageRow['role'], status: raw['status'] as UserUsageRow['status'],
    ...parseCounts(raw),
  };
}

const dayPattern = /^\d{4}-\d{2}-\d{2}$/u;

/** Validate and bind a Usage response to the organisation the user selected. */
export function parseOrganisationUsage(value: unknown, expectedOrganisationId: string): OrganisationUsage {
  const raw = record(value);
  if (!raw || raw['organisationId'] !== expectedOrganisationId
    || !['day', 'week', 'month'].includes(String(raw['period']))
    || typeof raw['startDay'] !== 'string' || !dayPattern.test(raw['startDay'])
    || typeof raw['endDay'] !== 'string' || !dayPattern.test(raw['endDay'])
    || !Array.isArray(raw['users']) || !Array.isArray(raw['dailySeries'])) {
    throw new Error('The usage response belongs to a different organisation or is invalid.');
  }
  const field = (key: string): string | undefined => typeof raw[key] === 'string' && raw[key] !== '' ? raw[key] : undefined;
  const dailyRequestLimit = count(raw['dailyRequestLimit']);
  const todayRequests = count(raw['todayRequests']);
  if (dailyRequestLimit < 0 || todayRequests < 0) throw new Error('The usage response was not valid.');
  return {
    organisationId: expectedOrganisationId,
    period: field('period') as UsagePeriod,
    startDay: field('startDay') ?? '',
    endDay: field('endDay') ?? '',
    dailyRequestLimit,
    todayRequests,
    totals: parseCounts(raw['totals']),
    users: raw['users'].map(parseUser),
    dailySeries: raw['dailySeries'].map(value => {
      const row = record(value);
      if (!row || typeof row['day'] !== 'string' || !dayPattern.test(row['day'])) throw new Error('The usage response was not valid.');
      return { day: row['day'], ...parseCounts(row) };
    }),
  };
}

/** Compact token display, matching the chat usage pill's readable notation. */
export function compactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}K`;
  return String(value);
}

/** Cache-hit percentage using the same buckets as the Harness token meter. */
export function cacheHitPercent(value: UsageCounts): number | null {
  const input = value.inputTokens + value.cacheReadTokens + value.cacheWriteTokens;
  return input > 0 ? Math.round(value.cacheReadTokens / input * 100) : null;
}

/** Format a UTC YYYY-MM-DD range for display without timezone shifts. */
export function usageDateRange(startDay: string, endDay: string): string {
  const format = (day: string) => {
    const [year, month, date] = day.split('-');
    return `${date ?? ''}/${month ?? ''}/${year ?? ''}`;
  };
  return startDay === endDay ? format(startDay) : `${format(startDay)} – ${format(endDay)}`;
}
