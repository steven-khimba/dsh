export type BrochureSchemaUpgradeState = 'needed' | 'current';

export interface BrochureUpgradeCounts {
  reservations: number;
  source_assets: number;
  files: number;
  styles: number;
}

export function assertBrochureSchemaUpgradeState(metadata: unknown): BrochureSchemaUpgradeState;
export function brochureRowCounts(row: Record<string, unknown>): BrochureUpgradeCounts;
export function assertBrochureUpgradeQuiesced(row: Record<string, unknown>): BrochureUpgradeCounts;
export function assertBrochureSchemaUpgradeVerified(
  results: unknown[],
  before: BrochureUpgradeCounts,
): BrochureUpgradeCounts;
export function assertBrochureConsistency(results: unknown[]): void;
export function brochureSchemaUpgrade(argv?: string[]): Promise<void>;
