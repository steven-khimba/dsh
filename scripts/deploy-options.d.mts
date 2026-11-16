export interface DeploymentArguments {
  environment: 'staging' | 'production';
  workerOnly: boolean;
}

export function parseDeploymentArguments(arguments_: string[]): DeploymentArguments;
export function containerRolloutArguments(workerOnly: boolean): string[];
