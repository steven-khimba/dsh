export function productionSettings(source: string | undefined): Record<string, unknown>;
export function releaseImageTag(sha: string | undefined): string;
export function qualifiedImageReference(inspectOutput: string, repository: string): string;
export function pinQualifiedContainerImage(configPath: string, imageReference: string): Promise<void>;
export function executeWorkersRelease(qualificationOnly: boolean, operations: {
  verifyChecks: () => Promise<void>;
  buildArtifacts: () => Promise<void>;
  qualifyArtifacts: (configPath?: string) => Promise<void>;
  withBuildLock: <T>(operation: () => Promise<T>) => Promise<T>;
  deployRelease: (prepareRelease: (configPath: string) => Promise<void>) => Promise<void>;
}): Promise<void>;
export function workersBuild(qualificationOnly?: boolean): Promise<void>;
