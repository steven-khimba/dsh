export function resolveUpgradeEnvironment(argv: string[]): 'staging' | 'production';
export function describeUpgradeTarget(environment: 'staging' | 'production', settings: { cloudflareAccountId: string; databaseName: string; databaseId: string }): string;
export function removeConfigOnExit(path: string): void;
export function upgradeWranglerText(args: string[], options?: object): string | Buffer;
export function parseOneRow(output: unknown, label: string): Record<string, unknown>;
