type VoicePrivacyPackage = '@deepseek-ai/dsh-session-query' | '@deepseek-ai/dsh-session-query-sqlite' | '@deepseek-ai/dsh-session-projection-cache' | '@deepseek-ai/dsh-api-session-controller';
export function patchLiveVoicePrivacySource(source: string, packageName: VoicePrivacyPackage): string;
export function patchLiveVoicePrivacy(): Promise<void>;
