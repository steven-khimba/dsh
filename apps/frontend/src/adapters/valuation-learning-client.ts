import type { OfficeClient } from './office-client.js';

export type ValuationPolicyChange =
  | { readonly action: 'start_trial' | 'activate_rule' | 'disable_rule'; readonly ruleId: string }
  | { readonly action: 'pause' | 'resume' | 'erase' }
  | { readonly action: 'rollback'; readonly version: number };

export interface ValuationReviewRule {
  readonly id: string;
  readonly category: string;
  readonly propertyType: string;
  readonly section: string;
  readonly instruction: string;
  readonly status: 'pending' | 'trial' | 'active';
  readonly positiveReports: number;
  readonly adverseReports: number;
}

interface ValuationReview {
  readonly revision: number;
  readonly learningEnabled: boolean;
  readonly rules: readonly ValuationReviewRule[];
  readonly history: readonly { readonly version: number; readonly createdAt: number }[];
}

const route = '/api/estate-agents/valuations/learning';
const invalidResponse = 'The valuation rules response could not be verified.';
const maximumReviewEntries = 250; // 50 saved rules and up to 200 proposals from feedback.

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function boundedCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 200;
}

function rule(value: unknown): ValuationReviewRule {
  const item = record(value);
  if (!item) throw new Error(invalidResponse);
  const { id, category, propertyType, section, instruction, status, positiveReports, adverseReports } = item;
  if (typeof id !== 'string' || !id || typeof category !== 'string' || typeof propertyType !== 'string' || typeof section !== 'string'
    || typeof instruction !== 'string' || !instruction || instruction.length > 400
    || (status !== 'pending' && status !== 'trial' && status !== 'active')
    || !boundedCount(positiveReports) || !boundedCount(adverseReports)) throw new Error(invalidResponse);
  return { id, category, propertyType, section, instruction, status, positiveReports, adverseReports };
}

function policyVersion(value: unknown): ValuationReview['history'][number] {
  const item = record(value);
  if (!item) throw new Error(invalidResponse);
  const { version, createdAt } = item;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1
    || typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0 || createdAt > 8_640_000_000_000) throw new Error(invalidResponse);
  return { version, createdAt };
}

export function createValuationLearningClient(client: OfficeClient) {
  return {
    async load(signal: AbortSignal): Promise<ValuationReview> {
      const value = record(await client.request<unknown>(`${route}/review`, { signal }));
      if (!value) throw new Error(invalidResponse);
      const { revision, learningEnabled, rules: submitted, history: saved } = value;
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1
        || typeof learningEnabled !== 'boolean' || !Array.isArray(submitted) || submitted.length > maximumReviewEntries
        || !Array.isArray(saved) || saved.length > 20) throw new Error(invalidResponse);
      const rules = submitted.map(rule);
      const history = saved.map(policyVersion).sort((left, right) => right.version - left.version);
      if (new Set(rules.map(item => item.id)).size !== rules.length
        || new Set(history.map(item => item.version)).size !== history.length) throw new Error(invalidResponse);
      return { revision, learningEnabled, rules, history };
    },
    async change(change: ValuationPolicyChange, expectedRevision: number, signal: AbortSignal): Promise<void> {
      await client.request<unknown>(`${route}/control`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal,
        body: JSON.stringify({ operationId: crypto.randomUUID(), expectedRevision, ...change }),
      });
    },
  };
}
