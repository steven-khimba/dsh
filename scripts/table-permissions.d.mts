export interface LiteralTableDeclaration {
  name: string;
  source: string;
  temporary: boolean;
}

export interface DynamicTableDeclaration {
  dynamicTarget: string;
  source: string;
  temporary: boolean;
}

export type TableDeclaration = LiteralTableDeclaration | DynamicTableDeclaration;
export interface TableApproval { name: string; purpose: string; approvedAt: string; userApproval: string; source?: string }
export interface TablePermissionRegister {
  version: number;
  baselineCommit: string;
  baselineTables: string[];
  retiredTables: string[];
  baselineDynamicDeclarations: string[];
  approvals: TableApproval[];
}

export function extractTableDeclarations(source: string, sourcePath?: string): TableDeclaration[];
export function buildTableDeclarationInventory(root: string): Promise<TableDeclaration[]>;
export function auditTablePermissions(declarations: TableDeclaration[], register: TablePermissionRegister): string[];
export function auditRepositoryTablePermissions(root: string, register: TablePermissionRegister): Promise<string[]>;
export function executedSchemaTables(sql: string): Promise<string[]>;
export function auditCanonicalSchema(sql: string, register: TablePermissionRegister): Promise<string[]>;
