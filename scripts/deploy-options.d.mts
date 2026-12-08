export interface DeploymentArguments {
  environment: 'staging' | 'production';
  workerOnly: boolean;
  verifiedCurrentHarness?: string;
}

export function parseDeploymentArguments(arguments_: string[]): DeploymentArguments;
export function containerRolloutArguments(workerOnly: boolean): string[];
