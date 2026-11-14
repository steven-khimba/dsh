export type TestMusicMood = 'calm' | 'contemporary' | 'upbeat';

export interface TestMusicDefinition {
  id: string;
  name: string;
  mood: TestMusicMood;
  frequencies: number[];
}

export interface TestMusicTrack {
  id: string;
  name: string;
  mood: TestMusicMood;
  durationSeconds: number;
  bytes: number;
  sha256: string;
  storageKey: string;
  excerpts: { '30': { offsetSeconds: number }; '60': { offsetSeconds: number } };
  licence: { reference: string };
}

export interface TestMusicCatalogue {
  schemaVersion: 1;
  tracks: TestMusicTrack[];
}

export const testOnlyLicenceReference: string;
export const testMusicDefinitions: TestMusicDefinition[];

export function buildTestMusicCatalogue(
  generated: Array<{ definition: TestMusicDefinition; bytes: Buffer }>,
): TestMusicCatalogue;

export function generateSocialVideoTestMusic(outputDirectory?: string): Promise<{
  directory: string;
  cataloguePath: string;
  deploymentFragmentPath: string;
  catalogue: TestMusicCatalogue;
}>;
