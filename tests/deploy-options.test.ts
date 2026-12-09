import { describe, expect, it } from 'vitest';
import { containerRolloutArguments, parseDeploymentArguments } from '../scripts/deploy-options.mjs';

describe('deployment options', () => {
  it('retains the existing staging default and normal container behaviour', () => {
    expect(parseDeploymentArguments([])).toEqual({ environment: 'staging', workerOnly: false, confirmProduction: false });
    expect(parseDeploymentArguments(['production'])).toEqual({ environment: 'production', workerOnly: false, confirmProduction: false });
    expect(containerRolloutArguments(false)).toEqual([]);
  });

  it('selects Cloudflare worker-only deployment only when explicitly requested after the environment', () => {
    expect(parseDeploymentArguments(['production', '--worker-only']))
      .toEqual({ environment: 'production', workerOnly: true, confirmProduction: false });
    expect(containerRolloutArguments(true)).toEqual(['--containers-rollout', 'none']);
  });

  it('accepts a verified container pin for a single Worker-only repair', () => {
    expect(parseDeploymentArguments(['production', '--worker-only', '--verified-current-harness', '0.2.3-alpha.3']))
      .toEqual({ environment: 'production', workerOnly: true, verifiedCurrentHarness: '0.2.3-alpha.3', confirmProduction: false });
  });

  it('accepts an explicit production confirmation in every supported form', () => {
    expect(parseDeploymentArguments(['production', '--confirm-production']))
      .toEqual({ environment: 'production', workerOnly: false, confirmProduction: true });
    expect(parseDeploymentArguments(['production', '--worker-only', '--confirm-production']))
      .toEqual({ environment: 'production', workerOnly: true, confirmProduction: true });
    expect(parseDeploymentArguments(['production', '--worker-only', '--verified-current-harness', '0.2.3-alpha.3', '--confirm-production']))
      .toEqual({ environment: 'production', workerOnly: true, verifiedCurrentHarness: '0.2.3-alpha.3', confirmProduction: true });
  });

  it.each([
    ['preview'],
    ['--worker-only'],
    ['--worker-only', 'production'],
    ['production', '--worker-only', '--worker-only'],
    ['production', '--verified-current-harness', '0.2.3-alpha.3'],
    ['production', '--worker-only', '--verified-current-harness'],
    ['production', '--worker-only', '--verified-current-harness', '--worker-only'],
    ['production', '--unknown'],
    ['production', '--confirm-production', '--worker-only'],
    ['--confirm-production'],
  ])('rejects an ambiguous or unsupported command: %j', (...arguments_) => {
    expect(() => parseDeploymentArguments(arguments_)).toThrow();
  });
});
