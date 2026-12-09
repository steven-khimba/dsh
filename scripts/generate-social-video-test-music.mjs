import { createHash } from 'node:crypto';
import { isDirectExecution } from './guard-filesystem.mjs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

export const testOnlyLicenceReference = 'TEST ONLY — synthetic local fixture; not approved or licensed for production or customer use.';

export const testMusicDefinitions = [
  { id: 'test-only-calm', name: 'TEST ONLY — Calm synthetic tone', mood: 'calm', frequencies: [196, 247, 294] },
  { id: 'test-only-contemporary', name: 'TEST ONLY — Contemporary synthetic tone', mood: 'contemporary', frequencies: [220, 277, 330] },
  { id: 'test-only-upbeat', name: 'TEST ONLY — Upbeat synthetic tone', mood: 'upbeat', frequencies: [262, 330, 392] },
];

/** @param {Buffer} bytes */
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/**
 * @param {Array<{ definition: typeof testMusicDefinitions[number], bytes: Buffer }>} generated
 */
export function buildTestMusicCatalogue(generated) {
  return {
    schemaVersion: 1,
    tracks: generated.map(({ definition, bytes }) => ({
      id: definition.id,
      name: definition.name,
      mood: definition.mood,
      durationSeconds: 65,
      bytes: bytes.length,
      sha256: sha256(bytes),
      storageKey: `estate/social-video/music/${definition.id}.mp3`,
      excerpts: { '30': { offsetSeconds: 0 }, '60': { offsetSeconds: 0 } },
      licence: { reference: testOnlyLicenceReference },
    })),
  };
}

/** @param {typeof testMusicDefinitions[number]} definition @param {string} outputPath */
function synthesiseTrack(definition, outputPath) {
  const inputs = definition.frequencies.flatMap(frequency => ['-f', 'lavfi', '-i', `sine=frequency=${String(frequency)}:sample_rate=48000:duration=65`]);
  const filters = definition.frequencies.map((_frequency, index) => `[${String(index)}:a]volume=0.035[a${String(index)}]`).join(';');
  const sources = definition.frequencies.map((_frequency, index) => `[a${String(index)}]`).join('');
  const result = spawnSync('ffmpeg', [
    '-y', '-hide_banner', '-v', 'error', ...inputs,
    '-filter_complex', `${filters};${sources}amix=inputs=${String(definition.frequencies.length)}:normalize=0,afade=t=in:st=0:d=2,afade=t=out:st=63:d=2[out]`,
    '-map', '[out]', '-codec:a', 'libmp3lame', '-b:a', '128k', outputPath,
  ], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`FFmpeg could not create ${definition.id}: ${result.stderr.trim()}`);
}

/** @param {string} [outputDirectory] */
export async function generateSocialVideoTestMusic(outputDirectory = '.data/social-video-test-music') {
  const directory = resolve(outputDirectory);
  await mkdir(directory, { recursive: true });
  const generated = [];
  for (const definition of testMusicDefinitions) {
    const outputPath = resolve(directory, `${definition.id}.mp3`);
    synthesiseTrack(definition, outputPath);
    generated.push({ definition, bytes: await readFile(outputPath) });
  }
  const catalogue = buildTestMusicCatalogue(generated);
  const cataloguePath = resolve(directory, 'music-catalogue.test-only.json');
  const deploymentFragmentPath = resolve(directory, 'deployment-fragment.test-only.json');
  await writeFile(cataloguePath, `${JSON.stringify(catalogue, null, 2)}\n`);
  await writeFile(deploymentFragmentPath, `${JSON.stringify({
    estateSocialVideoOrganisations: [],
    estateSocialVideoMusic: catalogue,
    estateSocialVideoDailyGenerations: 10,
    estateSocialVideoDailyNarrationCharacters: 50_000,
  }, null, 2)}\n`);
  return { directory, cataloguePath, deploymentFragmentPath, catalogue };
}

if (isDirectExecution(import.meta.url)) {
  const result = await generateSocialVideoTestMusic(process.argv[2]);
  console.log(`Created test-only social-video music in ${result.directory}`);
  console.log(`Catalogue: ${result.cataloguePath}`);
  console.log(`Disabled deployment fragment: ${result.deploymentFragmentPath}`);
}
