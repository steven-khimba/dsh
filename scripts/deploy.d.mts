export function deploy(environment: 'staging' | 'production', workerOnly: boolean, runChecks?: boolean, prepareRelease?: (configPath: string) => Promise<void>): Promise<void>;
