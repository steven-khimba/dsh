export function deploy(environment: 'staging' | 'production', workerOnly: boolean, runChecks?: boolean, prepareRelease?: (configPath: string) => Promise<void>, verifiedCurrentHarness?: string, confirmProduction?: boolean): Promise<void>;
export function assertDeploymentHealth(value: unknown, setupOnly: boolean, releaseId: string): void;
