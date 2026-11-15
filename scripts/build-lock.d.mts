export function withFrontendBuildLock<T>(operation: () => Promise<T>, lockPath?: string): Promise<T>;
