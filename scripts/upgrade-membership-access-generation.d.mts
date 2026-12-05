export function assertMembershipAccessGenerationUpgradeState(row: unknown): 'needed' | 'current';
export function membershipAccessGenerationSchemaUpgrade(argv?: string[]): Promise<void>;
