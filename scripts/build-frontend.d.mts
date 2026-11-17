export function buildFrontend(): Promise<void>;
export function frontendBuildTime(environment?: NodeJS.ProcessEnv, providers?: { commitTime?: (sha: string) => string; now?: () => Date }): string;
