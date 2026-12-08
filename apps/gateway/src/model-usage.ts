import { z } from 'zod';
import type { Env } from './types.js';

/** Reserved actor for automation that runs without an acting member. */
export const SYSTEM_USAGE_USER = 'system';

export type ModelRequestTerminal = 'model_request_completed' | 'model_request_transport_finished' | 'model_request_incomplete' | 'model_request_malformed_tool_input' | 'model_request_cancelled' | 'model_request_provider_failed' | 'model_request_stream_failed';

/** Calendar-period selector for the administrator Usage report. */
export const usagePeriodSchema = z.enum(['day', 'week', 'month']);
export type UsagePeriod = z.infer<typeof usagePeriodSchema>;

/**
 * Provider-reported token buckets, using the same names as the Harness
 * token-usage projection: `inputTokens` is uncached input, while cache traffic
 * is counted separately.
 */
export interface TokenUsageSample {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
}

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

export interface DailyUsagePoint extends UsageCounts {
  readonly day: string;
}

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

/** UTC calendar day in the same form as `model_usage.day`. */
export function utcDay(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/** Inclusive UTC range for the current day, ISO week (Monday start) or month. */
export function usagePeriodRange(period: UsagePeriod, today = utcDay()): { startDay: string; endDay: string } {
  const date = new Date(`${today}T00:00:00.000Z`);
  if (period === 'day') return { startDay: today, endDay: today };
  if (period === 'week') {
    date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
    return { startDay: utcDay(date), endDay: today };
  }
  date.setUTCDate(1);
  return { startDay: utcDay(date), endDay: today };
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * Merge one provider usage payload into the running sample. Anthropic splits
 * usage across `message_start` and `message_delta`, so absent fields keep the
 * previous value instead of resetting it.
 */
export function mergeProviderUsage(previous: TokenUsageSample | undefined, raw: unknown): TokenUsageSample | undefined {
  const usage = object(raw);
  if (Object.keys(usage).length === 0) return previous;
  const promptDetails = object(usage.prompt_tokens_details);
  const completionDetails = object(usage.completion_tokens_details);
  const recognised = ['input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens', 'total_tokens',
    'cache_read_input_tokens', 'cache_creation_input_tokens'].some(key => typeof usage[key] === 'number')
    || typeof promptDetails.cached_tokens === 'number' || typeof completionDetails.reasoning_tokens === 'number';
  if (!recognised) return previous;
  const prompt = typeof usage.prompt_tokens === 'number' ? count(usage.prompt_tokens) : undefined;
  const cached = typeof promptDetails.cached_tokens === 'number' ? count(promptDetails.cached_tokens) : undefined;
  const input = typeof usage.input_tokens === 'number'
    ? count(usage.input_tokens)
    : prompt !== undefined ? Math.max(0, prompt - (cached ?? 0)) : undefined;
  const cacheRead = typeof usage.cache_read_input_tokens === 'number'
    ? count(usage.cache_read_input_tokens)
    : prompt !== undefined ? cached ?? 0 : undefined;
  const output = typeof usage.output_tokens === 'number' ? usage.output_tokens
    : typeof usage.completion_tokens === 'number' ? usage.completion_tokens : undefined;
  const reasoning = completionDetails.reasoning_tokens;
  return {
    inputTokens: input ?? previous?.inputTokens ?? 0,
    outputTokens: output !== undefined ? count(output) : previous?.outputTokens ?? 0,
    cacheReadTokens: cacheRead ?? previous?.cacheReadTokens ?? 0,
    cacheWriteTokens: typeof usage.cache_creation_input_tokens === 'number'
      ? count(usage.cache_creation_input_tokens) : previous?.cacheWriteTokens ?? 0,
    reasoningTokens: typeof reasoning === 'number' ? count(reasoning) : previous?.reasoningTokens ?? 0,
  };
}

export function usageCounts(requests: number, usage?: TokenUsageSample): UsageCounts {
  const inputTokens = usage?.inputTokens ?? 0;
  const outputTokens = usage?.outputTokens ?? 0;
  const cacheReadTokens = usage?.cacheReadTokens ?? 0;
  const cacheWriteTokens = usage?.cacheWriteTokens ?? 0;
  return {
    requests, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
    reasoningTokens: usage?.reasoningTokens ?? 0,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
  };
}

export interface UsageRecordInput {
  readonly organisationId: string;
  readonly userId: string;
  readonly day: string;
  readonly requests?: number;
  readonly usage?: TokenUsageSample;
}

/**
 * Accumulate one request or its token sample into the per-member daily row.
 * Usage accounting is best effort: a failed write never fails the model call.
 */
export async function recordUserModelUsage(env: Pick<Env, 'DB'>, input: UsageRecordInput): Promise<void> {
  const requests = Math.max(0, Math.floor(input.requests ?? 0));
  const usage = input.usage;
  if (requests === 0 && usage === undefined) return;
  try {
    await env.DB.prepare(`INSERT INTO model_usage_user_daily(
      organisation_id,user_id,day,requests,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(organisation_id,user_id,day) DO UPDATE SET
        requests=requests+excluded.requests,
        input_tokens=input_tokens+excluded.input_tokens,
        output_tokens=output_tokens+excluded.output_tokens,
        cache_read_tokens=cache_read_tokens+excluded.cache_read_tokens,
        cache_write_tokens=cache_write_tokens+excluded.cache_write_tokens,
        reasoning_tokens=reasoning_tokens+excluded.reasoning_tokens`)
      .bind(input.organisationId, input.userId, input.day, requests,
        usage?.inputTokens ?? 0, usage?.outputTokens ?? 0, usage?.cacheReadTokens ?? 0,
        usage?.cacheWriteTokens ?? 0, usage?.reasoningTokens ?? 0).run();
  } catch (error) {
    console.warn(JSON.stringify({ event: 'model_usage_record_failed', category: error instanceof Error ? error.name : 'Unknown' }));
  }
}

/** Accumulates one admitted request's observed provider usage for a single terminal log. */
export class RequestUsageRecorder {
  private observed: TokenUsageSample | undefined;
  private recorded = false;

  observe(usage: TokenUsageSample): void { this.observed = usage; }

  record(env: Pick<Env, 'DB'>, organisationId: string, userId: string, day: string, waitUntil: (promise: Promise<unknown>) => void): void {
    if (this.recorded) return;
    this.recorded = true;
    waitUntil(recordUserModelUsage(env, { organisationId, userId, day, requests: 1, usage: this.observed }));
  }
}

/** Delete aggregates older than the 400-day reporting retention window. */
export async function pruneModelUserUsage(db: Pick<Env['DB'], 'prepare'>, today = utcDay()): Promise<number> {
  const cutoff = new Date(`${today}T00:00:00.000Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - 400);
  const result = await db.prepare('DELETE FROM model_usage_user_daily WHERE day<?')
    .bind(utcDay(cutoff)).run();
  return Number(result.meta.changes ?? 0);
}

interface UsageAggregateRow {
  user_id: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
}

interface DailyAggregateRow extends UsageAggregateRow { day: string }

interface MemberRow { id: string; name: string; email: string; role: 'owner' | 'admin' | 'member'; status: 'active' | 'inactive' }

const aggregateColumns = `SUM(requests) AS requests,SUM(input_tokens) AS input_tokens,SUM(output_tokens) AS output_tokens,
  SUM(cache_read_tokens) AS cache_read_tokens,SUM(cache_write_tokens) AS cache_write_tokens,SUM(reasoning_tokens) AS reasoning_tokens`;

function countsFrom(row: Omit<UsageAggregateRow, 'user_id'>): UsageCounts {
  return usageCounts(Number(row.requests ?? 0), {
    inputTokens: Number(row.input_tokens ?? 0),
    outputTokens: Number(row.output_tokens ?? 0),
    cacheReadTokens: Number(row.cache_read_tokens ?? 0),
    cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
    reasoningTokens: Number(row.reasoning_tokens ?? 0),
  });
}

function sumCounts(rows: readonly UsageCounts[]): UsageCounts {
  const total = rows.reduce((sum, row) => ({
    requests: sum.requests + row.requests,
    inputTokens: sum.inputTokens + row.inputTokens,
    outputTokens: sum.outputTokens + row.outputTokens,
    cacheReadTokens: sum.cacheReadTokens + row.cacheReadTokens,
    cacheWriteTokens: sum.cacheWriteTokens + row.cacheWriteTokens,
    reasoningTokens: sum.reasoningTokens + row.reasoningTokens,
    totalTokens: sum.totalTokens + row.totalTokens,
  }), usageCounts(0));
  return total;
}

/** Read the organisation-scoped Usage report for the current calendar period. */
export async function organisationUsage(
  env: Pick<Env, 'DB'>, organisationId: string, period: UsagePeriod, today = utcDay(),
): Promise<OrganisationUsage> {
  const { startDay, endDay } = usagePeriodRange(period, today);
  const [perUser, daily, members, settings] = await Promise.all([
    env.DB.prepare(`SELECT user_id,${aggregateColumns} FROM model_usage_user_daily
      WHERE organisation_id=? AND day>=? AND day<=? GROUP BY user_id`)
      .bind(organisationId, startDay, endDay).all<UsageAggregateRow>(),
    env.DB.prepare(`SELECT day,${aggregateColumns} FROM model_usage_user_daily
      WHERE organisation_id=? AND day>=? AND day<=? GROUP BY day ORDER BY day`)
      .bind(organisationId, startDay, endDay).all<DailyAggregateRow>(),
    env.DB.prepare(`SELECT u.id,u.name,u.email,m.role,m.status FROM memberships m
      JOIN users u ON u.id=m.user_id WHERE m.organisation_id=? ORDER BY u.email`)
      .bind(organisationId).all<MemberRow>(),
    env.DB.prepare(`SELECT o.daily_model_requests,
      (SELECT requests FROM model_usage WHERE organisation_id=o.id AND day=?) AS today_requests
      FROM organisations o WHERE o.id=?`).bind(today, organisationId)
      .first<{ daily_model_requests: number; today_requests: number | null }>(),
  ]);
  const memberById = new Map(members.results.map(member => [member.id, member]));
  const users = [...perUser.results]
    .map((row): UserUsageRow => {
      const member = memberById.get(row.user_id);
      const counts = countsFrom(row);
      if (row.user_id === SYSTEM_USAGE_USER) {
        return { userId: row.user_id, name: 'Automation', email: null, role: 'system', status: 'system', ...counts };
      }
      return {
        userId: row.user_id, name: member?.name ?? null, email: member?.email ?? null,
        role: member?.role ?? 'removed', status: member?.status ?? 'removed', ...counts,
      };
    })
    .sort((left, right) => right.totalTokens - left.totalTokens || right.requests - left.requests
      || (left.email ?? left.name ?? left.userId).localeCompare(right.email ?? right.name ?? right.userId));
  // An active member with no usage in the period is still part of the team
  // report. Inactive and removed members only appear where they have usage.
  const seen = new Set(users.map(row => row.userId));
  for (const member of members.results) {
    if (member.status !== 'active' || seen.has(member.id)) continue;
    users.push({ userId: member.id, name: member.name, email: member.email, role: member.role, status: member.status, ...usageCounts(0) });
  }
  return {
    organisationId, period, startDay, endDay,
    dailyRequestLimit: Number(settings?.daily_model_requests ?? 0),
    todayRequests: Number(settings?.today_requests ?? 0),
    totals: sumCounts(users.map(row => row)),
    users,
    dailySeries: daily.results.map(row => ({ day: row.day, ...countsFrom(row) })),
  };
}
