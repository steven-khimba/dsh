import { describe, expect, it } from 'vitest';
import { containerRolloutArguments, parseDeploymentArguments } from '../scripts/deploy-options.mjs';

describe('deployment options', () => {
  it('retains the existing staging default and normal container behaviour', () => {
    expect(parseDeploymentArguments([])).toEqual({ environment: 'staging', workerOnly: false });
    expect(parseDeploymentArguments(['production'])).toEqual({ environment: 'production', workerOnly: false });
    expect(containerRolloutArguments(false)).toEqual([]);
  });

  it('selects Cloudflare worker-only deployment only when explicitly requested after the environment', () => {
    expect(parseDeploymentArguments(['production', '--worker-only']))
      .toEqual({ environment: 'production', workerOnly: true });
    expect(containerRolloutArguments(true)).toEqual(['--containers-rollout', 'none']);
  });

  it.each([
    ['preview'],
    ['--worker-only'],
    ['--worker-only', 'production'],
    ['production', '--worker-only', '--worker-only'],
    ['production', '--unknown'],
  ])('rejects an ambiguous or unsupported command: %j', (...arguments_) => {
    expect(() => parseDeploymentArguments(arguments_)).toThrow();
  });
});
