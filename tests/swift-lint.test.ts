import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('requires clean SwiftLint output and rejects inline directives throughout its targets', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'dsh-swift-lint-'));
  try {
    const scripts = join(fixture, 'scripts');
    const binaries = join(fixture, 'bin');
    const ios = join(fixture, 'apps', 'ios');
    const sourceDir = join(ios, 'DSHOffice');
    const widgets = join(ios, 'DSHOfficeWidgets');
    const hiddenDir = join(ios, 'DSHOfficeTests', '.fixtures');
    const uiTests = join(ios, 'DSHOfficeUITests');
    const build = join(ios, 'build');
    for (const directory of [scripts, binaries, sourceDir, widgets, hiddenDir, uiTests, build]) {
      mkdirSync(directory, { recursive: true });
    }
    const script = join(scripts, 'lint-swift.mjs');
    copyFileSync(fileURLToPath(import.meta.resolve('../scripts/lint-swift.mjs')), script);
    writeFileSync(join(binaries, 'swiftlint'), `#!/bin/sh
if [ "$1" = version ]; then
  echo 0.63.1
  exit 0
fi
if [ -n "$SWIFT_LINT_FIXTURE_DIAGNOSTIC" ]; then
  printf '%s\\n' "$SWIFT_LINT_FIXTURE_DIAGNOSTIC" >&2
fi
exit "$SWIFT_LINT_FIXTURE_STATUS"
`, { mode: 0o700 });
    const run = (status: string, diagnostic = '') => spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: [binaries, process.env.PATH].join(delimiter),
        SWIFT_LINT_FIXTURE_STATUS: status,
        SWIFT_LINT_FIXTURE_DIAGNOSTIC: diagnostic,
      },
    });
    const directive = 'let example = 1\n// swiftlint:disable:next all\n';
    const generatedSource = join(build, 'Generated.swift');
    writeFileSync(generatedSource, directive);
    writeFileSync(join(sourceDir, 'Example.swift'), 'let example = 1\n');
    expect(run('0')).toMatchObject({ status: 0, stderr: '' });
    expect(run('2')).toMatchObject({ status: 2, stderr: '' });
    const badRule = "warning: 'force_trys' is not a valid rule identifier";
    expect(run('0', badRule)).toMatchObject({ status: 1, stderr: `${badRule}\n` });

    writeFileSync(join(sourceDir, '.Hidden.swift'), directive);
    writeFileSync(join(widgets, 'Widget.swift'), directive);
    writeFileSync(join(hiddenDir, 'Fixture.swift'), directive);
    symlinkSync(generatedSource, join(uiTests, 'Linked.swift'));
    const result = run('0');
    expect(result.status).toBe(1);
    for (const file of [
      'DSHOffice/.Hidden.swift', 'DSHOfficeWidgets/Widget.swift',
      'DSHOfficeTests/.fixtures/Fixture.swift', 'DSHOfficeUITests/Linked.swift',
    ]) {
      expect(result.stderr).toContain(`apps/ios/${file}:2: error: Inline SwiftLint directives are prohibited.`);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
