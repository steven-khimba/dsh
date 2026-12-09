export const secretNames: readonly string[];
export function withoutDeploymentSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;

export interface DeploymentSettings {
  environment: 'staging' | 'production';
  setupOnly: boolean;
  workspaceRoutingEnabled: boolean;
  workspaceRouting?: 'subdomain' | 'shared';
  preserveRemoteSecrets: boolean;
  modelProvider: 'deepseek' | 'openrouter';
  deepseekModel: string;
  openrouterModel: string;
  openrouterReasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  traceBucketName: string;
  traceBucketJurisdiction: 'eu' | 'fedramp';
  googleClientId: string;
  googleLoginClientId: string;
  websiteEditorAreas?: Record<string, Array<'news' | 'pages' | 'settings'>>;
  websiteEditorPaused: boolean;
  microsoftClientId: string;
  appOrigin: string;
  cloudflareAccountId: string;
  databaseId: string;
  databaseName: string;
  liveVoiceOrganisations?: string[];
  liveVoiceSavedWork?: boolean;
  nativeIOS?: {
    appIdentifier: string;
    organisations: string[];
    appleKeyId?: string;
    appleTeamId?: string;
    pushKeyId?: string;
    pushTeamId?: string;
    pushEnvironment: 'development' | 'production';
    invitationEmailFrom?: string;
  };
  estateSocialVideoOrganisations: string[];
  estateSocialVideoMusic: { schemaVersion: 1; tracks: Array<Record<string, unknown>> };
  estateSocialVideoDailyGenerations: number;
  estateSocialVideoDailyNarrationCharacters: number;
  [key: string]: unknown;
}

export function configuration(environment?: string, outputPath?: string, releaseId?: string): Promise<{
  settings: DeploymentSettings;
  config: Record<string, unknown>;
  path: string;
}>;
export function command(args: string[], options?: Record<string, unknown>): unknown;
export function workerRoutes(originHostname: string, settings: Pick<DeploymentSettings, 'setupOnly' | 'workspaceRoutingEnabled' | 'workspaceRouting'> & { workspaceDomain: string; zoneName: string }): Array<Record<string, unknown>>;
type SecretSettings = Pick<DeploymentSettings, 'setupOnly' | 'modelProvider' | 'googleLoginClientId' | 'googleClientId'
  | 'microsoftClientId' | 'websiteEditorAreas' | 'liveVoiceOrganisations' | 'nativeIOS'>;
export function requiredSecretNames(settings: SecretSettings): string[];
export function parseRemoteSecretNames(output: string): Set<string>;
export function remoteSecretNames(path: string): Set<string>;
export function validateSecrets(
  values: Record<string, unknown>,
  settings: SecretSettings,
  preserveRemoteSecrets?: boolean,
  remoteNames?: Set<string>
): Record<string, string>;
export function secrets(
  environment: string,
  settings: SecretSettings,
  preserveRemoteSecrets?: boolean,
  remoteNames?: Set<string>
): Promise<{ path: string; values: Record<string, string> }>;
