export type TableRole = 'service' | 'child' | 'snapshot';

export interface TableDeclaration {
  name: string;
  source: string;
  masterLike: boolean;
  propertyRelated: boolean;
}

export interface LegacyWriter {
  source: string;
  operation: string;
  hash: string;
}

export interface DynamicWriter {
  source: string;
  operation: string;
}

export interface PropertyInventory {
  tables: TableDeclaration[];
  writers: LegacyWriter[];
  dynamicWriters: DynamicWriter[];
  retiredReferences: string[];
}

export interface OwnershipPolicy {
  tables: Record<string, { role: TableRole; sources: string[] }>;
  retiredMaster: { table: string; historicalWriters: LegacyWriter[] };
  crmAuthority: {
    gatewaySource: string;
    clientSource: string;
    remoteOperationPrefix: string;
    humanMutationOperations: string[];
    readOperations: string[];
  };
}

export function extractTables(source: string, sourcePath?: string): TableDeclaration[];
export function extractLegacyWriters(source: string, sourcePath?: string): LegacyWriter[];
export function extractDynamicWriters(source: string, sourcePath?: string): DynamicWriter[];
export function buildPropertyInventory(root: string): Promise<PropertyInventory>;
export function auditOwnershipInventory(inventory: PropertyInventory, policy: OwnershipPolicy): string[];
export function auditPropertyOwnership(root: string, policy: OwnershipPolicy): Promise<string[]>;
