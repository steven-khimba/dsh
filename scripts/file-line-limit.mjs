import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_LINES = 1000;
const GENERATED_FILES = new Set([
  'package-lock.json',
  'apps/ios/DSHOffice.xcodeproj/project.pbxproj', // Generated from the line-limited apps/ios/project.yml.
]);
const root = fileURLToPath(new URL('..', import.meta.url));
const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
  cwd: root,
  encoding: 'utf8',
});

for (const name of [...new Set(files.split('\0'))].sort()) {
  if (!name || GENERATED_FILES.has(name)) continue;
  const path = join(root, name);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile()) continue;

  const bytes = readFileSync(path);
  if (!isUtf8(bytes) || bytes.includes(0)) continue;
  const contents = bytes.toString('utf8');
  const breaks = contents.match(/\r\n|[\n\r]/gu)?.length ?? 0;
  const lines = breaks + Number(contents.length > 0 && !/[\n\r]$/u.test(contents));
  if (lines > MAX_LINES) {
    process.stderr.write(`${JSON.stringify(name)} has ${lines} lines (limit ${MAX_LINES}). Split it by responsibility.\n`);
    process.exitCode = 1;
  }
}
