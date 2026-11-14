import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildTestMusicCatalogue,
  testMusicDefinitions,
  testOnlyLicenceReference,
} from '../scripts/generate-social-video-test-music.mjs';

describe('social-video test music fixtures', () => {
  it('builds three conspicuously test-only manifest entries without enabling an organisation', () => {
    const generated = testMusicDefinitions.map((definition, index) => ({ definition, bytes: Buffer.from(`fixture-${String(index)}`) }));
    const catalogue = buildTestMusicCatalogue(generated);

    expect(catalogue.schemaVersion).toBe(1);
    expect(catalogue.tracks.map(track => track.mood)).toEqual(['calm', 'contemporary', 'upbeat']);
    expect(catalogue.tracks).toHaveLength(3);
    for (const [index, track] of catalogue.tracks.entries()) {
      const bytes = generated[index]?.bytes;
      expect(bytes).toBeDefined();
      expect(track.name).toMatch(/^TEST ONLY —/u);
      expect(track.licence.reference).toBe(testOnlyLicenceReference);
      expect(track.storageKey).toMatch(/^estate\/social-video\/music\/test-only-/u);
      expect(track.sha256).toBe(createHash('sha256').update(bytes!).digest('hex'));
      expect(track.excerpts['60'].offsetSeconds + 60).toBeLessThanOrEqual(track.durationSeconds);
    }
  });
});
