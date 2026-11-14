import type { ZodType } from 'zod';

export const brandSpecSchema: ZodType<unknown>;
export const campaignCopySchema: ZodType<unknown>;

export function budgetSourceText(
  sources: readonly Record<string, unknown>[],
  characterBudget: number,
): {
  readonly sources: readonly Record<string, unknown>[];
  readonly disclosure: Record<string, unknown>;
};

export function runJob(input: unknown, signal: AbortSignal): Promise<unknown>;

export function suggestionHasSubstantiveEvidence(
  item: { readonly field: string; readonly value: string | number | boolean },
  quote: string,
): boolean;
