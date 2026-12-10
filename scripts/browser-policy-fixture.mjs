import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const redirects = new Map([
  ['@deepseek-ai/dsh-api-gateway', process.env.DSH_BROWSER_POLICY_GATEWAY_PATH],
  ['@deepseek-ai/dsh-client-connection', process.env.DSH_BROWSER_POLICY_CONNECTION_PATH],
  ['@deepseek-ai/dsh-host-authentication-token', process.env.DSH_BROWSER_POLICY_AUTHENTICATION_PATH],
]);

for (const [specifier, path] of redirects) {
  if (!path) throw new Error(`Missing isolated browser-policy bundle for ${specifier}`);
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const path = redirects.get(specifier);
    return path
      ? { shortCircuit: true, url: pathToFileURL(path).href }
      : nextResolve(specifier, context);
  },
});
