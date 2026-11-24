export const secretNames: readonly string[];

export interface DeploymentSettings {
  environment: 'staging' | 'production';
  setupOnly: boolean;
  workspaceRoutingEnabled: boolean;
  workspaceRouting?: 'subdomain' | 'shared';
  preserveRemoteSecrets: boolean;
  modelProvider: 'deepseek' | 'openrouter';
  deepseekModel: string;
  openrouterModel: string;
  traceBucketName: string;
  traceBucketJurisdiction: 'eu' | 'fedramp';
  googleClientId: string;
  googleLoginClientId: string;
  websiteEditorAreas?: Record<string, Array<'news' | 'pages' | 'settings'>>;
  websiteEditorPaused: boolean;
  microsoftClientId: string;
  appOrigin: string;
  databaseName: string;
  liveVoiceOrganisations?: string[];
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
export function requiredSecretNames(settings: Pick<DeploymentSettings, 'setupOnly' | 'modelProvider' | 'googleLoginClientId' | 'googleClientId' | 'microsoftClientId' | 'websiteEditorAreas' | 'liveVoiceOrganisations'>): string[];
export function parseRemoteSecretNames(output: string): Set<string>;
export function remoteSecretNames(path: string): Set<string>;
export function validateSecrets(
  values: Record<string, unknown>,
  settings: Pick<DeploymentSettings, 'setupOnly' | 'modelProvider' | 'googleLoginClientId' | 'googleClientId' | 'microsoftClientId' | 'websiteEditorAreas' | 'liveVoiceOrganisations'>,
  preserveRemoteSecrets?: boolean,
  remoteNames?: Set<string>
): Record<string, string>;
export function secrets(
  environment: string,
  settings: Pick<DeploymentSettings, 'setupOnly' | 'modelProvider' | 'googleLoginClientId' | 'googleClientId' | 'microsoftClientId' | 'websiteEditorAreas' | 'liveVoiceOrganisations'>,
  preserveRemoteSecrets?: boolean,
  remoteNames?: Set<string>
): Promise<{ path: string; values: Record<string, string> }>;
