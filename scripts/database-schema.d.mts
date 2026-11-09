export const schemaMetadataQuery: string;
export function assertDatabaseSchema(schema: string, actual: unknown): void;
export function verifyDatabaseSchema(configPath: string): Promise<void>;
