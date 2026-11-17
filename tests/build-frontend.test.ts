import { describe, expect, it } from 'vitest';
import { frontendBuildTime } from '../scripts/build-frontend.mjs';

describe('frontend build provenance', () => {
  it('uses the release source epoch when supplied', () => {
    expect(frontendBuildTime({ SOURCE_DATE_EPOCH: '1' }, { now: () => new Date('2030-01-01T00:00:00Z') }))
      .toBe('1970-01-01T00:00:01.000Z');
  });

  it('uses exact Workers Builds commit time for reproducible release assets', () => {
    const sha = 'a'.repeat(40);
    expect(frontendBuildTime({ WORKERS_CI_COMMIT_SHA: sha }, {
      commitTime: value => value === sha ? '2026-11-17T12:34:56+00:00' : 'invalid',
    })).toBe('2026-11-17T12:34:56.000Z');
  });

  it('retains actual local build time and rejects malformed provenance', () => {
    expect(frontendBuildTime({}, { now: () => new Date('2026-11-17T13:00:00Z') })).toBe('2026-11-17T13:00:00.000Z');
    expect(() => frontendBuildTime({ SOURCE_DATE_EPOCH: '-1' })).toThrow('SOURCE_DATE_EPOCH');
    expect(() => frontendBuildTime({ WORKERS_CI_COMMIT_SHA: 'main' })).toThrow('exact Git commit');
  });
});
