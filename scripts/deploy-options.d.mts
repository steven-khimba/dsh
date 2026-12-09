export interface DeploymentArguments {
  environment: 'staging' | 'production';
  workerOnly: boolean;
  verifiedCurrentHarness?: string;
  confirmProduction: boolean;
}

export function parseDeploymentArguments(arguments_: string[]): DeploymentArguments;
export function containerRolloutArguments(workerOnly: boolean): string[];
