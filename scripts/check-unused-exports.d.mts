export const BASELINE_UNUSED_EXPORTS: number;
export function exportedNames(text: string): string[];
export function collectUnusedExports(files: Map<string, string>, exportPaths: string[]): Map<string, string[]>;
export function ratchetHolds(count: number, baseline: number): boolean;
