export interface FrontendStyleSource {
  source: string;
  text: string;
}

export function auditFrontendStylePolicy(sources: FrontendStyleSource[]): string[];
export function readFrontendStyles(root: string): Promise<FrontendStyleSource[]>;
export function auditRepositoryFrontendStyles(root: string): Promise<string[]>;
