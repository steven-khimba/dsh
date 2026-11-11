export interface CrmPropertyImportReceiptEntry {
  organisationId: string;
  legacyId: string;
  crmId: string;
  sourceDigest: string;
}

export interface CrmPropertyImportReceipt {
  properties: CrmPropertyImportReceiptEntry[];
}

export interface GenerateCrmPropertyCutoverInput {
  snapshotSql: string;
  targetSchemaSql: string;
  receipt: CrmPropertyImportReceipt;
}

export const SOURCE_TABLES: string[];
export const RETAINED_TABLES: string[];
export function extractCreateObject(sql: string, type: 'TABLE' | 'INDEX' | 'TRIGGER', name: string): string;
export function stableJson(value: unknown): string;
export function propertySourceDigest(row: Record<string, unknown>): string;
export function generateCrmPropertyCutover(input: GenerateCrmPropertyCutoverInput): string;
