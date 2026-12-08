import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('../apps/ios/', import.meta.url));
const targets = ['DSHOffice', 'DSHOfficeWidgets', 'DSHOfficeTests', 'DSHOfficeUITests'];
const requiredVersion = '0.65.1';
const version = spawnSync('swiftlint', ['version'], { encoding: 'utf8' });
if (version.error || version.status !== 0 || version.stdout.trim() !== requiredVersion) {
  process.stderr.write(`SwiftLint ${requiredVersion} is required. See apps/ios/README.md.\n`);
  process.exit(1);
}

// SwiftLint honours inline directives, including disables for custom rules.
// Check these separately so a source file cannot suppress its own lint errors.
const sources = targets.flatMap(target => readdirSync(join(directory, target), { recursive: true, withFileTypes: true }))
  .filter(entry => entry.name.endsWith('.swift') && (entry.isFile() || entry.isSymbolicLink()))
  .map(entry => join(entry.parentPath, entry.name))
  .sort();
for (const source of sources) {
  const lines = readFileSync(source, 'utf8').split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    if (!/swiftlint\s*:\s*(?:disable|enable)\b/u.test(line)) continue;
    process.stderr.write(`apps/ios/${relative(directory, source)}:${index + 1}: error: Inline SwiftLint directives are prohibited.\n`);
    process.exitCode = 1;
  }
}

const result = spawnSync(
  'swiftlint',
  ['lint', '--config', '.swiftlint.yml', '--strict', '--quiet', '--no-cache', ...targets],
  { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'inherit', 'pipe'] },
);
if (result.error) throw result.error;
// SwiftLint can report a malformed rule ID on stderr while exiting successfully.
if (result.stderr) {
  process.stderr.write(result.stderr);
  process.exitCode = 1;
}
if (result.status !== 0) process.exitCode = result.status ?? 1;
