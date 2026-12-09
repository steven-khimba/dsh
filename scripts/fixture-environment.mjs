import { withoutDeploymentSecrets } from './config.mjs';

// Harness adapters can discover these credentials outside the Worker secret store.
const providerCredentials = new Set([
  'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_IDENTITY_TOKEN_FILE',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE',
  'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN', 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE', 'GOOGLE_APPLICATION_CREDENTIALS',
  'COPILOT_GITHUB_TOKEN', 'HF_TOKEN',
]);

/** @param {NodeJS.ProcessEnv} env @returns {NodeJS.ProcessEnv} */
export function fixtureEnvironment(env = process.env) {
  // Defence in depth beyond the deployment secret names: any *_KEY/_TOKEN/
  // _SECRET/_PASSWORD/_PRIVATE_KEY shaped variable is treated as a credential
  // (covers CRM_BRIDGE_SECRET, AUTH0_CLIENT_SECRET, GITHUB_TOKEN, …) because
  // fixture children must never receive provider or deployment credentials.
  return Object.fromEntries(Object.entries(withoutDeploymentSecrets(env))
    .filter(([name]) => !/(?:_API_KEY|_API_TOKEN|_TOKEN|_SECRET|_PASSWORD|_PRIVATE_KEY)$/u.test(name) && !providerCredentials.has(name)));
}
