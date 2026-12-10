import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// These pins are the CI gate's own supply chain. They drifted once already
// (SwiftLint 0.65.1 required locally, 0.63.1 installed by the workflow),
// leaving the required `check` job unable to pass while unit tests stayed
// green. Assert the workflow, the lint script and package.json agree.

const workflow = readFileSync(fileURLToPath(import.meta.resolve('../.github/workflows/check.yml')), 'utf8');
const lintSwift = readFileSync(fileURLToPath(import.meta.resolve('../scripts/lint-swift.mjs')), 'utf8');
const packageJson = JSON.parse(readFileSync(fileURLToPath(import.meta.resolve('../package.json')), 'utf8')) as {
  scripts: Record<string, string>;
};

describe('CI pins', () => {
  it('installs the SwiftLint version the lint gate requires', () => {
    const required = /requiredVersion = '([^']+)'/u.exec(lintSwift)?.[1];
    expect(required, 'lint-swift.mjs must declare requiredVersion').toBeTruthy();
    expect(workflow).toContain(`releases/download/${required}/portable_swiftlint.zip`);
  });

  it('checksum-verifies the SwiftLint archive', () => {
    expect(workflow).toMatch(/shasum -a 256 --check/u);
    expect(workflow).toMatch(/'[0-9a-f]{64}'/u);
  });

  it('verifies the pinned picomatch patch inside npm run check', () => {
    expect(packageJson.scripts.check).toContain('npm run check:picomatch');
  });

  it('runs the iOS test suite in CI', () => {
    expect(workflow).toContain('xcodebuild test');
    expect(workflow).toContain('-scheme DSHOffice');
  });

  it('runs the CRM browser acceptance suite in CI', () => {
    expect(workflow).toContain('npm run test:frontend:crm');
    expect(workflow).toMatch(/repository: steven-khimba\/crm\s+ref: [0-9a-f]{40}/u);
    expect(workflow).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(workflow).toContain('CRM_QUALIFICATION_SSH_KEY');
  });

  it('does not float on ubuntu-latest', () => {
    expect(workflow).not.toContain('ubuntu-latest');
  });
});
