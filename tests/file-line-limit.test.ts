import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('enforces the 1,000-line limit on tracked and new files', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-file-lines-'));
  try {
    const git = (args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    expect(git(['init', '--quiet']).status).toBe(0);
    const script = join(root, 'scripts', 'file-line-limit.mjs');
    mkdirSync(join(root, 'scripts'));
    copyFileSync(fileURLToPath(import.meta.resolve('../scripts/file-line-limit.mjs')), script);

    const run = () => spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
    const source = join(root, 'source.ts');
    const oversized = '// source\r\n'.repeat(1000) + '// final line';
    writeFileSync(join(root, '.gitignore'), 'ignored.ts\n');
    writeFileSync(join(root, 'ignored.ts'), oversized);
    writeFileSync(join(root, 'package-lock.json'), oversized);
    const generatedProject = join(root, 'apps/ios/DSHOffice.xcodeproj');
    mkdirSync(generatedProject, { recursive: true });
    writeFileSync(join(generatedProject, 'project.pbxproj'), oversized);
    writeFileSync(join(root, 'binary.asset'), Buffer.from('\0\n'.repeat(1001)));
    writeFileSync(source, '// source\r\n'.repeat(999) + '// final line');
    expect(run()).toMatchObject({ status: 0, stderr: '' });

    writeFileSync(source, oversized);
    expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining('"source.ts" has 1001 lines') });
    expect(git(['add', 'source.ts']).status).toBe(0);
    expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining('"source.ts" has 1001 lines') });

    unlinkSync(source);
    expect(run()).toMatchObject({ status: 0, stderr: '' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
