declare module '*javascript-typecheck-coverage.mjs' {
  export function discoverJavaScriptSources(root: string): Promise<string[]>;
  export function auditJavaScriptCoverage(root: string, sources: Iterable<string>, covered: ReadonlySet<string>): string[];
  export function auditRepositoryJavaScriptCoverage(root: string): Promise<string[]>;
  export function assertJavaScriptTypecheckConfig(project: string, options: unknown): void;
}
