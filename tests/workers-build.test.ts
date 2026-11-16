import { describe, expect, it } from 'vitest';
import { productionSettings } from '../scripts/workers-build.mjs';

describe('Workers Builds production settings', () => {
  it('rejects missing, malformed and non-production configuration', () => {
    for (const value of [undefined, '{', 'null', '[]', '{"environment":"staging","preserveRemoteSecrets":true}', '{"environment":"production"}']) {
      expect(() => productionSettings(value)).toThrow();
    }
  });

  it('requires preservation of existing Worker secrets', () => {
    expect(productionSettings('{"environment":"production","preserveRemoteSecrets":true}')).toEqual({
      environment: 'production', preserveRemoteSecrets: true,
    });
  });
});
