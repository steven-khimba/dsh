import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
// @ts-expect-error The container preparation patch is a native JavaScript module.
import { patchUpstreamSkillArchiveSource } from '../runtime/patch-upstream-skill-archives.mjs';

const require = createRequire(import.meta.url);

it('reads selected files from a gzip skill archive with tar 8 and retains the size limit', async () => {
  const upstream = require.resolve('@deepseek-ai/dsh-upstream-skills');
  const source = patchUpstreamSkillArchiveSource(await readFile(upstream, 'utf8'));
  expect(patchUpstreamSkillArchiveSource(source)).toBe(source);
  expect(() => patchUpstreamSkillArchiveSource(source + '\n')).toThrow('changed from 0.2.3-alpha.3');

  const fixture = await mkdtemp(join(tmpdir(), 'dsh-skill-archive-'));
  const moduleDir = await mkdtemp(join(dirname(upstream), '.archive-test-'));
  try {
    await mkdir(join(fixture, 'repo', 'skills'), { recursive: true });
    await writeFile(join(fixture, 'repo', 'LICENSE'), 'Sample license');
    await writeFile(join(fixture, 'repo', 'skills', 'SKILL.md'), 'Sample skill');
    await writeFile(join(fixture, 'repo', 'skills', 'notes.txt'), 'Excluded notes');
    const archive = join(fixture, 'skills.tar.gz');
    execFileSync('tar', ['-czf', archive, '-C', fixture, 'repo'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    const module = join(moduleDir, 'reader.mjs');
    await writeFile(module, source + '\nexport { readArchive };\n');

    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { createReadStream } from 'node:fs';
      const { readArchive } = await import(process.argv[1]);
      const open = () => createReadStream(process.argv[2]);
      const selection = { directory: 'skills', license: 'LICENSE', exclude: ['skills/notes.txt'] };
      const files = await readArchive(open(), selection, 64);
      assert.deepEqual(Object.fromEntries(files), {
        LICENSE: Buffer.from('Sample license'),
        'skills/SKILL.md': Buffer.from('Sample skill'),
      });
      await assert.rejects(readArchive(open(), selection, 24), /exceed 24 bytes/);
    `, pathToFileURL(module).href, archive]);
  } finally {
    await rm(moduleDir, { recursive: true, force: true });
    await rm(fixture, { recursive: true, force: true });
  }
});
