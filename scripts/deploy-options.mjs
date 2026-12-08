const supportedEnvironments = new Set(['staging', 'production']);

/**
 * Parse the deliberately small deployment command surface. The worker-only
 * mode must follow an explicit environment so it cannot be enabled by a
 * misspelled or reordered production command.
 *
 * @param {string[]} arguments_
 * @returns {{ environment: 'staging' | 'production', workerOnly: boolean, verifiedCurrentHarness?: string }}
 */
export function parseDeploymentArguments(arguments_) {
  if (arguments_.length === 0) return { environment: 'staging', workerOnly: false };
  const [environment, ...options] = arguments_;
  if (!supportedEnvironments.has(environment)) {
    throw new Error('Deployment environment must be staging or production.');
  }
  if (options.length === 0) {
    return { environment: /** @type {'staging' | 'production'} */ (environment), workerOnly: false };
  }
  if (options.length === 1 && options[0] === '--worker-only') {
    return { environment: /** @type {'staging' | 'production'} */ (environment), workerOnly: true };
  }
  const [mode, verification, verifiedCurrentHarness] = options;
  if (options.length === 3 && mode === '--worker-only' && verification === '--verified-current-harness'
    && verifiedCurrentHarness?.trim() && !verifiedCurrentHarness.startsWith('-')) {
    return { environment: /** @type {'staging' | 'production'} */ (environment), workerOnly: true, verifiedCurrentHarness };
  }
  throw new Error('Deployment accepts --worker-only after the environment, optionally followed by --verified-current-harness <version>.');
}

/** @param {boolean} workerOnly */
export function containerRolloutArguments(workerOnly) {
  return workerOnly ? ['--containers-rollout', 'none'] : [];
}
