import { readFile } from 'node:fs/promises';
import { URL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { patchLiveVoicePrivacySource } from '../runtime/patch-live-voice-privacy.mjs';

const packages = [
  '@deepseek-ai/dsh-session-query',
  '@deepseek-ai/dsh-session-query-sqlite',
  '@deepseek-ai/dsh-session-projection-cache',
  '@deepseek-ai/dsh-api-session-controller',
] as const;

describe('pinned Harness temporary voice isolation', () => {
  it.each(packages)('applies and verifies the privacy gates for %s', async packageName => {
    const source = await readFile(new URL(import.meta.resolve(packageName)), 'utf8');
    const patched = patchLiveVoicePrivacySource(source, packageName);
    expect(patchLiveVoicePrivacySource(patched, packageName)).toBe(patched);
    expect(patched).toContain('Reagent temporary voice privacy');
    expect(() => patchLiveVoicePrivacySource(patched.replace('const officeVoiceId', 'const unverifiedVoiceId'), packageName))
      .toThrow(/incomplete/);
  });
});
