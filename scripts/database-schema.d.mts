export const schemaMetadataQuery: string;
export function assertDatabaseSchema(schema: string, actual: unknown): void;
export function assertDatabaseIsEmpty(actual: unknown): void;
export type DatabaseCommand = (args: string[], options?: Record<string, unknown>) => unknown;
export function verifyDatabaseIsEmpty(configPath: string, run?: DatabaseCommand): Promise<void>;
export function verifyDatabaseSchema(configPath: string, run?: DatabaseCommand): Promise<void>;
