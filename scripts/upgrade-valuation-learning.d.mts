export const valuationLearningColumns: { name: string; type: string; defaultValue: string }[];
export function missingValuationLearningColumns(rows: Record<string, unknown>[]): string[];
export function valuationLearningSchemaUpgrade(argv?: string[]): Promise<void>;
