import { describe, expect, it } from 'vitest';
// @ts-expect-error The package build script is a native JavaScript module.
import { assertSuccessfulCompile } from '../scripts/build-packages.mjs';

describe('package compiler process handling', () => {
  it('accepts only a clean compiler exit', () => {
    expect(() => { assertSuccessfulCompile({ status: 0, signal: null }, 'Hosted office'); }).not.toThrow();
  });

  it.each([
    [{ status: 2, signal: null }, 'Estate agents compiler exited with status 2.'],
    [{ status: null, signal: 'SIGTERM' }, 'CRM tools compiler was terminated by SIGTERM.'],
    [{ status: null, signal: null }, 'Hosted office compiler exited with status unknown.'],
  ])('rejects a non-successful compiler result', (result, message) => {
    expect(() => { assertSuccessfulCompile(result, message.split(' compiler')[0]); }).toThrow(message);
  });

  it('reports a compiler spawn error as a failed start', () => {
    expect(() => {
      assertSuccessfulCompile({ status: null, signal: null, error: new Error('ENOENT') }, 'CRM tools');
    }).toThrow('CRM tools compiler failed to start.');
  });
});
