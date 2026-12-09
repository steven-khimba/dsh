const supportedEnvironments = new Set(['staging', 'production']);

/**
 * Parse the deliberately small deployment command surface. The worker-only
 * mode must follow an explicit environment so it cannot be enabled by a
 * misspelled or reordered production command. `--confirm-production` may be
 * appended to any form to skip the interactive production confirmation.
 *
 * @param {string[]} arguments_
 * @returns {{ environment: 'staging' | 'production', workerOnly: boolean, verifiedCurrentHarness?: string, confirmProduction: boolean }}
 */
export function parseDeploymentArguments(arguments_) {
  const confirmProduction = arguments_.at(-1) === '--confirm-production';
  const effective = confirmProduction ? arguments_.slice(0, -1) : arguments_;
  if (effective.length === 0 && confirmProduction) {
    throw new Error('Deployment environment must be staging or production.');
  }
  if (effective.length === 0) return { environment: 'staging', workerOnly: false, confirmProduction };
  const [environment, ...options] = effective;
  if (!supportedEnvironments.has(environment)) {
    throw new Error('Deployment environment must be staging or production.');
  }
  if (options.length === 0) {
    return { environment: /** @type {'staging' | 'production'} */ (environment), workerOnly: false, confirmProduction };
  }
  if (options.length === 1 && options[0] === '--worker-only') {
    return { environment: /** @type {'staging' | 'production'} */ (environment), workerOnly: true, confirmProduction };
  }
  const [mode, verification, verifiedCurrentHarness] = options;
  if (options.length === 3 && mode === '--worker-only' && verification === '--verified-current-harness'
    && verifiedCurrentHarness?.trim() && !verifiedCurrentHarness.startsWith('-')) {
    return { environment: /** @type {'staging' | 'production'} */ (environment), workerOnly: true, verifiedCurrentHarness, confirmProduction };
  }
  throw new Error('Deployment accepts --worker-only after the environment, optionally followed by --verified-current-harness <version>, and an optional trailing --confirm-production.');
}

/** @param {boolean} workerOnly */
export function containerRolloutArguments(workerOnly) {
  return workerOnly ? ['--containers-rollout', 'none'] : [];
}
