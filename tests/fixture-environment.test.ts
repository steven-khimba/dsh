import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const credentials = {
  OPENAI_API_KEY: 'sentinel-openai',
  OPENROUTER_API_KEY: 'sentinel-openrouter',
  DEEPSEEK_API_KEY: 'sentinel-deepseek',
  LIVE_VOICE_OPENAI_API_KEY: 'sentinel-live-voice',
  DEEPGRAM_API_KEY: 'sentinel-speech',
  ELEVENLABS_API_KEY: 'sentinel-narration',
  ANTHROPIC_OAUTH_TOKEN: 'sentinel-anthropic',
  AWS_SHARED_CREDENTIALS_FILE: '/fixtures/credentials',
  GOOGLE_APPLICATION_CREDENTIALS: '/fixtures/google.json',
  GOOGLE_LOGIN_CLIENT_SECRET: 'sentinel-login',
  TOKEN_ENCRYPTION_KEYS: 'sentinel-encryption',
  CLOUDFLARE_API_TOKEN: 'sentinel-cloudflare',
  CRM_BRIDGE_SECRET: 'sentinel-bridge',
  AUTH0_CLIENT_SECRET: 'sentinel-auth0',
  GITHUB_TOKEN: 'sentinel-github',
  EXAMPLE_PASSWORD: 'sentinel-password',
};
const preserved = { HOME: '/fixtures/home', OFFICE_SMOKE_RECOVERY: '1', DSH_FIXTURE_LABEL: 'offline-fixture' };
const keys = [...Object.keys(credentials), ...Object.keys(preserved), 'PATH'];
const envProbe = `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(keys)}.map(name => [name, process.env[name]]))));`;
const runner = resolve('scripts/run.mjs');

describe('fixture launcher credentials', () => {
  it('keeps fixture controls and the executable search path without passing provider credentials to the child', () => {
    const output = execFileSync(process.execPath, [runner, 'fixture', process.execPath, '--eval', envProbe], {
      env: { ...credentials, ...preserved, PATH: '/fixtures/bin' }, encoding: 'utf8',
    });
    expect(JSON.parse(output)).toEqual({ ...preserved, PATH: `${resolve('node_modules/node/bin')}:/fixtures/bin` });
  });

  it('isolates Vitest while preserving Wrangler deployment credentials', () => {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-fixture-credentials-'));
    try {
      const nodeDirectory = join(cwd, 'node_modules/node/bin');
      mkdirSync(nodeDirectory, { recursive: true });
      symlinkSync(process.execPath, join(nodeDirectory, 'node'));
      mkdirSync(join(cwd, 'node_modules/vitest'), { recursive: true });
      mkdirSync(join(cwd, 'node_modules/wrangler/bin'), { recursive: true });
      writeFileSync(join(cwd, 'node_modules/vitest/vitest.mjs'), envProbe);
      writeFileSync(join(cwd, 'node_modules/wrangler/bin/wrangler.js'), envProbe);
      const options = { cwd, env: { ...credentials, ...preserved, PATH: '/fixtures/bin' }, encoding: 'utf8' as const };
      const expected = { ...preserved, PATH: `${nodeDirectory}:/fixtures/bin` };

      expect(JSON.parse(execFileSync(process.execPath, [runner, 'vitest'], options))).toEqual(expected);
      expect(JSON.parse(execFileSync(process.execPath, [runner, 'wrangler'], options))).toEqual({ ...credentials, ...expected });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
