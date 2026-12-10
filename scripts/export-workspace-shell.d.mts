export interface WorkspaceBootGraph {
  rev: string;
  release: { version: string; commit: string };
  entries: Array<{ id: string; url: string; inject?: string[]; external?: string[]; immediately?: boolean }>;
  batches: Array<{ phase: string; url: string; entries: string[] }>;
}

export interface WorkspaceShellResource {
  kind: 'plugin' | 'chunk' | 'package-asset';
  source: string;
  asset: string;
  sha256: string;
  bytes: number;
}

export interface WorkspaceShellManifest {
  version: number;
  shell: string;
  shellSha256: string;
  assetPrefix: string;
  release: WorkspaceBootGraph['release'];
  profileHash: string;
  graphRev: string;
  graphHash: string;
  entries: string[];
  resources: WorkspaceShellResource[];
}

export function parseWorkspaceBootGraph(html: string): WorkspaceBootGraph;
export function rewriteWorkspaceShellResources(html: string, resources: ReadonlyMap<string, string>): string;
export function referencedClientChunks(source: string): string[];
export function registeredClientChunks(source: string): string[];
export function validateWorkspaceShellDocument(html: string, graph: WorkspaceBootGraph, expectedVersion: string): string[];
export function exportWorkspaceShell(options?: { root?: string }): Promise<WorkspaceShellManifest>;
