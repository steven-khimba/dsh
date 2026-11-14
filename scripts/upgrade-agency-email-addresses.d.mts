export type AgencyEmailAddressUpgradeState = 'needed' | 'current';
export function assertAgencyEmailAddressUpgradeState(row: Record<string, unknown>): AgencyEmailAddressUpgradeState;
export function agencyEmailAddressSchemaUpgrade(argv?: string[]): Promise<void>;
