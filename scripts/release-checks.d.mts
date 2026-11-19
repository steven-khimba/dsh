export function verifyReleaseChecks(sha: string, token: string | undefined, request?: typeof fetch): Promise<void>;
export function verifyWorkersBuildSource(sha: string, environment?: NodeJS.ProcessEnv): void;
export function verifyCurrentReleaseChecks(): Promise<void>;
