import { harnessVersion } from './upstream-version.mjs';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const originalDigest = 'fa65a0f03b83a7b02e4a070b396acc32f095688d077d0a13499b6c315130425e';
const patchedDigest = 'bfa2590023e625bc472f24d8cafb91cfe776f99c8a0c74ce263fe330f350647f';
const require = createRequire(import.meta.url);

/** Adapt the pinned Harness archive reader from tar 7 to tar 8. @param {string} source */
export function patchUpstreamSkillArchiveSource(source) {
  const digest = createHash('sha256').update(source).digest('hex');
  if (digest === patchedDigest) return source;
  if (digest !== originalDigest) {
    throw new Error(`dsh-upstream-skills changed from ${harnessVersion}. Review the tar compatibility patch.`);
  }

  const start = source.indexOf('\tlet failure;');
  const checksStart = source.indexOf('\t\t\tconst segments =', start);
  const checksEnd = source.indexOf('\t\t\tconst chunks =', checksStart);
  const end = source.indexOf('\tif (!files.has(selection.license))', checksEnd);
  const checks = source.slice(checksStart, checksEnd)
    .replaceAll(/^\t\t\t\tfail\((.*)\);\n\t\t\t\treturn;/gmu, '\t\t\t\tthrow $1;');
  const patched = source.slice(0, start).replace('import { pipeline } from "node:stream/promises";\n', '')
    + '\tconst { list } = await import("tar");\n'
    + '\tawait list({\n'
    + '\t\tinput: archive,\n'
    + '\t\tstrict: true,\n'
    + '\t\tplatform: process.platform === "win32" ? "win32" : "posix",\n'
    + '\t\tonEntry: async (entry) => {\n'
    + checks
    + '\t\t\tfiles.set(path, Buffer.from(await entry.bytes()));\n'
    + '\t\t}\n'
    + '\t});\n'
    + source.slice(end);
  if (createHash('sha256').update(patched).digest('hex') !== patchedDigest) {
    throw new Error('dsh-upstream-skills archive conversion produced unexpected output.');
  }
  return patched;
}

export async function patchUpstreamSkillArchives() {
  const file = require.resolve('@deepseek-ai/dsh-upstream-skills');
  const source = await readFile(file, 'utf8');
  const patched = patchUpstreamSkillArchiveSource(source);
  if (source !== patched) await writeFile(file, patched);
}
