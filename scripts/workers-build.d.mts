export function productionSettings(source: string | undefined): Record<string, unknown>;
export function releaseImageTag(sha: string | undefined): string;
export function qualifiedImageReference(inspectOutput: string, repository: string): string;
export function runtimeBaseReferences(accountId: string, fingerprint: string): { localTag: string; repository: string; registryTag: string };
export function provisionRuntimeBase(exists: boolean, operations: { pull: () => Promise<void>; buildAndPush: () => Promise<void>; inspect: () => Promise<string> }): Promise<string>;
export function runtimeBaseListArguments(configPath: string): string[];
export function resolveRuntimeBase(configPath: string): Promise<string>;
export function pinQualifiedContainerImage(configPath: string, imageReference: string): Promise<void>;
export function executeWorkersRelease(qualificationOnly: boolean, operations: {
  verifyChecks: () => Promise<void>;
  buildArtifacts: () => Promise<void>;
  qualifyArtifacts: (configPath?: string) => Promise<void>;
  withBuildLock: <T>(operation: () => Promise<T>) => Promise<T>;
  deployRelease: (prepareRelease: (configPath: string) => Promise<void>) => Promise<void>;
}): Promise<void>;
export function workersBuild(qualificationOnly?: boolean): Promise<void>;
