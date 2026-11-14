export interface CampaignUpgradeCounts {
  campaigns: number;
  files: number;
  approvals: number;
}

export function assertReadyForCampaignSchemaUpgrade(row: Record<string, unknown>): CampaignUpgradeCounts;
export function assertCampaignSchemaUpgradeVerified(results: unknown[], before: CampaignUpgradeCounts): void;
export function decodeWranglerOutput(output: string, parseJson?: boolean): unknown;
export function campaignSchemaUpgrade(argv?: string[]): Promise<void>;
