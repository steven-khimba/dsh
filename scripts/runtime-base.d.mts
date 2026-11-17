export const runtimeBaseFiles: string[];
export function runtimeBaseFingerprint(root?: string): Promise<string>;
export function runtimeBaseTag(fingerprint: string): string;
export function registryHasImage(source: string, repository: string, tag: string): boolean;
export function registryCredentials(source: string): { username: string; password: string };
export function ensureLocalRuntimeBase(imageTag?: string, options?: { networkHost?: boolean }): void;
