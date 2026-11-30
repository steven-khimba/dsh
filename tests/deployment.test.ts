import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseRemoteSecretNames, requiredSecretNames, secretNames, validateSecrets, withoutDeploymentSecrets, workerRoutes } from '../scripts/config.mjs';
import type { DeploymentSettings } from '../scripts/config.mjs';
import { parseKeys } from '../apps/gateway/src/security.js';

const keyRing = JSON.stringify({ v1: Buffer.alloc(32, 7).toString('base64url') });

it('builds every deployable runtime image with browser enforcement', () => {
  const directory = mkdtempSync(join(tmpdir(), 'office-image-policy-'));
  try {
    writeFileSync(join(directory, 'wrangler.jsonc'), readFileSync('wrangler.jsonc'));
    const publicSettings = {
      cloudflareAccountId: 'a'.repeat(32), zoneName: 'fixture.test',
      appOrigin: 'https://office.fixture.test', workspaceDomain: 'workspaces.fixture.test',
      databaseId: '11111111-1111-4111-8111-111111111111', databaseName: 'office-fixture', bucketName: 'office-fixture',
      traceBucketName: 'office-fixture-traces', traceBucketJurisdiction: 'eu',
      googleLoginClientId: 'fixture-login',
    };
    for (const environment of ['staging', 'production']) writeFileSync(join(directory, `deployment.${environment}.json`), JSON.stringify({
      ...publicSettings,
      environment,
      ...(environment === 'production' ? {
        websitePublicOrigins: { 'site-a': 'https://agency.fixture.test' },
        websiteMediaMaxStorageBytes: 10 * 1024 * 1024,
        estateSocialVideoOrganisations: ['pilot-agency'],
        estateSocialVideoDailyGenerations: 12,
        estateSocialVideoDailyNarrationCharacters: 60_000,
      } : {}),
    }));
    const moduleUrl = new URL('../scripts/config.mjs', import.meta.url).href;
    const script = `process.chdir(${JSON.stringify(directory)}); const {configuration}=await import(${JSON.stringify(moduleUrl)}); for(const environment of ['staging','production']) {const {config}=await configuration(environment,undefined,'release-'+environment); console.log(JSON.stringify({environment,releaseId:config.vars.RELEASE_ID,values:config.containers.map(container=>container.image_vars?.DSH_ENABLE_BROWSER_PRODUCT_POLICY??null),trace:config.r2_buckets.find(bucket=>bucket.binding==='TRACE_ARCHIVE'),websitePublicOrigins:config.vars.WEBSITE_PUBLIC_ORIGINS,websiteMediaMaxStorageBytes:config.vars.WEBSITE_MEDIA_MAX_STORAGE_BYTES??null,socialVideo:{organisations:config.vars.ESTATE_SOCIAL_VIDEO_ORGS,music:config.vars.ESTATE_SOCIAL_VIDEO_MUSIC,dailyGenerations:config.vars.ESTATE_SOCIAL_VIDEO_DAILY_GENERATIONS,dailyNarrationCharacters:config.vars.ESTATE_SOCIAL_VIDEO_DAILY_NARRATION_CHARACTERS}}));}`;
    const results = execFileSync(resolve('node_modules/node/bin/node'), ['--input-type=module', '-e', script], { encoding: 'utf8' }).trim().split('\n').map(line => JSON.parse(line) as { environment: string; releaseId: string; values: (string | null)[]; trace: { binding: string; bucket_name: string; jurisdiction: string }; websitePublicOrigins: string; websiteMediaMaxStorageBytes: string | null; socialVideo: Record<string, string> });
    const socialVideo = { organisations: '', music: '{"schemaVersion":1,"tracks":[]}', dailyGenerations: '10', dailyNarrationCharacters: '50000' };
    expect(results).toEqual([
      { environment: 'staging', releaseId: 'release-staging', values: ['1', '1'], trace: { binding: 'TRACE_ARCHIVE', bucket_name: 'office-fixture-traces', jurisdiction: 'eu' }, websitePublicOrigins: '{}', websiteMediaMaxStorageBytes: null, socialVideo },
      { environment: 'production', releaseId: 'release-production', values: ['1', '1'], trace: { binding: 'TRACE_ARCHIVE', bucket_name: 'office-fixture-traces', jurisdiction: 'eu' }, websitePublicOrigins: '{"site-a":"https://agency.fixture.test"}', websiteMediaMaxStorageBytes: '10485760', socialVideo: { ...socialVideo, organisations: 'pilot-agency', dailyGenerations: '12', dailyNarrationCharacters: '60000' } },
    ]);
    expect(readFileSync('runtime/Dockerfile', 'utf8')).toMatch(/RUN DSH_ENABLE_BROWSER_PRODUCT_POLICY=\$\{DSH_ENABLE_BROWSER_PRODUCT_POLICY\} node runtime\/prepare\.mjs/u);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it('emits only an explicitly configured, valid OpenRouter reasoning effort', () => {
  const directory = mkdtempSync(join(tmpdir(), 'office-model-effort-'));
  try {
    writeFileSync(join(directory, 'wrangler.jsonc'), readFileSync('wrangler.jsonc'));
    const deploymentSettings = {
      environment: 'production', cloudflareAccountId: 'a'.repeat(32), zoneName: 'fixture.test',
      appOrigin: 'https://office.fixture.test', workspaceDomain: 'workspaces.fixture.test',
      databaseId: '11111111-1111-4111-8111-111111111111', databaseName: 'office-fixture',
      bucketName: 'office-fixture', googleLoginClientId: 'fixture-login',
      modelProvider: 'openrouter', openrouterModel: 'openai/gpt-6.2-sol',
    };
    const moduleUrl = new URL('../scripts/config.mjs', import.meta.url).href;
    const script = `
      import { writeFileSync } from 'node:fs';
      process.chdir(${JSON.stringify(directory)});
      const { configuration } = await import(${JSON.stringify(moduleUrl)});
      const base = ${JSON.stringify(deploymentSettings)};
      async function configuredEffort(openrouterReasoningEffort) {
        writeFileSync('deployment.production.json', JSON.stringify({ ...base, openrouterReasoningEffort }));
        const { config } = await configuration('production');
        return config.vars.OPENROUTER_REASONING_EFFORT ?? null;
      }
      const unset = await configuredEffort();
      const configured = await configuredEffort('medium');
      let rejected;
      try { await configuredEffort('invalid'); }
      catch (error) { rejected = error.issues?.[0]?.path; }
      console.log(JSON.stringify({ unset, configured, rejected }));
    `;
    const result = execFileSync(resolve('node_modules/node/bin/node'), ['--input-type=module', '-e', script], { encoding: 'utf8' });
    expect(JSON.parse(result)).toEqual({ unset: null, configured: 'medium', rejected: ['openrouterReasoningEffort'] });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it('rejects untrusted or malformed website origin mappings during deployment configuration', () => {
  const directory = mkdtempSync(join(tmpdir(), 'office-website-origin-'));
  try {
    writeFileSync(join(directory, 'wrangler.jsonc'), readFileSync('wrangler.jsonc'));
    const settings = { environment: 'production', cloudflareAccountId: 'a'.repeat(32), zoneName: 'fixture.test',
      appOrigin: 'https://office.fixture.test', workspaceDomain: 'workspaces.fixture.test',
      databaseId: '11111111-1111-4111-8111-111111111111', databaseName: 'office-fixture',
      bucketName: 'office-fixture', googleLoginClientId: 'fixture-login' };
    const moduleUrl = new URL('../scripts/config.mjs', import.meta.url).href;
    const script = `process.chdir(${JSON.stringify(directory)}); const {configuration}=await import(${JSON.stringify(moduleUrl)}); try { await configuration('production'); process.exit(1); } catch { process.exit(0); }`;
    for (const websitePublicOrigins of [
      { 'bad/site': 'https://agency.fixture.test' },
      { site: 'http://agency.fixture.test' },
      { site: 'https://user:password@agency.fixture.test' },
      { site: 'https://agency.fixture.test/path' },
    ]) {
      writeFileSync(join(directory, 'deployment.production.json'), JSON.stringify({ ...settings, websitePublicOrigins }));
      execFileSync(resolve('node_modules/node/bin/node'), ['--input-type=module', '-e', script]);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
const allNames = new Set([
  'TOKEN_ENCRYPTION_KEYS',
  'GOOGLE_LOGIN_CLIENT_SECRET',
  'GOOGLE_CLIENT_SECRET',
  'MICROSOFT_CLIENT_SECRET',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
  'ELEVENLABS_API_KEY',
  'WEBSITE_EDITOR_CLIENTS',
  'APPLE_PUSH_PRIVATE_KEY',
]);
type SecretSettings = Pick<DeploymentSettings,
  'setupOnly' | 'modelProvider' | 'googleLoginClientId' | 'googleClientId' | 'microsoftClientId'
  | 'websiteEditorAreas' | 'liveVoiceOrganisations' | 'nativeIOS'>;
const settings = (overrides: Partial<SecretSettings> = {}): SecretSettings => ({
  setupOnly: false,
  modelProvider: 'deepseek',
  googleLoginClientId: 'google-login-client',
  googleClientId: '',
  microsoftClientId: '',
  nativeIOS: undefined,
  ...overrides,
});

it('does not pass deployment credentials to fixture runtimes', () => {
  const env = { ...Object.fromEntries(secretNames.map(name => [name, 'fixture-secret'])), PATH: '/fixture/bin' };
  expect(withoutDeploymentSecrets(env)).toEqual({ PATH: '/fixture/bin' });
  expect(env).toHaveProperty('OPENROUTER_API_KEY', 'fixture-secret');
});

describe('deployment secret recovery', () => {
  it('accepts a partial local update only after all other required names are verified remotely', () => {
    const supplied = validateSecrets({ GOOGLE_LOGIN_CLIENT_SECRET: 'replacement' }, settings(), true, allNames);
    expect(supplied).toEqual({ GOOGLE_LOGIN_CLIENT_SECRET: 'replacement' });
  });

  it('fails closed when a required remote secret name cannot be verified', () => {
    const incomplete = new Set([...allNames].filter(name => name !== 'DEEPSEEK_API_KEY'));
    expect(() => validateSecrets({ GOOGLE_LOGIN_CLIENT_SECRET: 'replacement' }, settings(), true, incomplete))
      .toThrow('Missing secret values: DEEPSEEK_API_KEY');
    expect(() => parseRemoteSecretNames('authentication failed')).toThrow('unreadable response');
    expect(() => parseRemoteSecretNames('[{"name":"TOKEN_ENCRYPTION_KEYS","type":"plain_text"}]'))
      .toThrow('unexpected response');
  });

  it('still validates an encryption key ring supplied during recovery', () => {
    expect(() => validateSecrets({ TOKEN_ENCRYPTION_KEYS: 'not-json' }, settings({ setupOnly: true }), true, allNames))
      .toThrow('valid JSON key ring');
    expect(validateSecrets({ TOKEN_ENCRYPTION_KEYS: keyRing }, settings({ setupOnly: true }), true, new Set()))
      .toEqual({ TOKEN_ENCRYPTION_KEYS: keyRing });
  });

  it('uses the runtime key-ring format during preflight validation', () => {
    const key = Buffer.alloc(32, 7);
    const invalid = [
      JSON.stringify({ 'v.1': key.toString('base64url') }),
      JSON.stringify({ v1: key.toString('base64') }),
    ];
    for (const value of invalid) {
      expect(() => parseKeys(value)).toThrow();
      expect(() => validateSecrets({ TOKEN_ENCRYPTION_KEYS: value }, settings({ setupOnly: true }))).toThrow();
    }
  });

  it('does not treat remote names as available without the explicit recovery setting', () => {
    expect(() => validateSecrets({}, settings({ setupOnly: true }), false, allNames)).toThrow('Missing secret values: TOKEN_ENCRYPTION_KEYS');
    expect(() => validateSecrets({ TOKEN_ENCRYPTION_KEYS: null }, settings({ setupOnly: true }), true, allNames))
      .toThrow('Every supplied secret value must be a string');
  });

  it('requires only the selected model provider secret', () => {
    const openrouter = settings({ modelProvider: 'openrouter' });
    expect(requiredSecretNames(openrouter)).toEqual(['TOKEN_ENCRYPTION_KEYS', 'GOOGLE_LOGIN_CLIENT_SECRET', 'OPENROUTER_API_KEY']);
    const remote = new Set(['TOKEN_ENCRYPTION_KEYS', 'GOOGLE_LOGIN_CLIENT_SECRET', 'DEEPSEEK_API_KEY']);
    expect(() => validateSecrets({}, openrouter, true, remote)).toThrow('Missing secret values: OPENROUTER_API_KEY');
    expect(validateSecrets({ OPENROUTER_API_KEY: 'openrouter-key' }, openrouter, true, remote))
      .toEqual({ OPENROUTER_API_KEY: 'openrouter-key' });
  });

  it('requires production Google login credentials for every active deployment', () => {
    expect(requiredSecretNames(settings())).toEqual(['TOKEN_ENCRYPTION_KEYS', 'GOOGLE_LOGIN_CLIENT_SECRET', 'DEEPSEEK_API_KEY']);
    expect(() => requiredSecretNames(settings({ googleLoginClientId: '' })))
      .toThrow('Configure Google sign-in before activation');
    expect(() => validateSecrets({}, settings(), true, new Set(['TOKEN_ENCRYPTION_KEYS', 'DEEPSEEK_API_KEY'])))
      .toThrow('Missing secret values: GOOGLE_LOGIN_CLIENT_SECRET');
    expect(requiredSecretNames(settings({ setupOnly: true, googleLoginClientId: '' }))).toEqual(['TOKEN_ENCRYPTION_KEYS']);
  });

  it('requires one bounded Worker credential for every configured website editor', () => {
    const editor = settings({ websiteEditorAreas: { 'site-a': ['news', 'pages', 'settings'] } });
    expect(requiredSecretNames(editor)).toContain('WEBSITE_EDITOR_CLIENTS');
    const base = new Set(['TOKEN_ENCRYPTION_KEYS', 'GOOGLE_LOGIN_CLIENT_SECRET', 'DEEPSEEK_API_KEY']);
    expect(() => validateSecrets({}, editor, true, base)).toThrow('Missing secret values: WEBSITE_EDITOR_CLIENTS');
    expect(() => validateSecrets({ WEBSITE_EDITOR_CLIENTS: JSON.stringify({ 'site-b': 'b'.repeat(43) }) }, editor, true, base))
      .toThrow('one valid credential for every configured editor site');
    expect(validateSecrets({ WEBSITE_EDITOR_CLIENTS: JSON.stringify({ 'site-a': 'a'.repeat(43) }) }, editor, true, base))
      .toEqual({ WEBSITE_EDITOR_CLIENTS: JSON.stringify({ 'site-a': 'a'.repeat(43) }) });
  });

  it('keeps office connectors optional but requires a matching secret for each configured client', () => {
    const openrouterNames = new Set(['TOKEN_ENCRYPTION_KEYS', 'GOOGLE_LOGIN_CLIENT_SECRET', 'OPENROUTER_API_KEY']);
    expect(validateSecrets({}, settings({ modelProvider: 'openrouter' }), true, openrouterNames)).toEqual({});
    const google = settings({ modelProvider: 'openrouter', googleClientId: 'google-client' });
    expect(() => validateSecrets({}, google, true, openrouterNames)).toThrow('Missing secret values: GOOGLE_CLIENT_SECRET');
    expect(validateSecrets({ GOOGLE_CLIENT_SECRET: 'google-secret' }, google, true, openrouterNames))
      .toEqual({ GOOGLE_CLIENT_SECRET: 'google-secret' });
  });

  it('accepts ElevenLabs as an optional deployment secret', () => {
    expect(requiredSecretNames(settings())).not.toContain('ELEVENLABS_API_KEY');
    expect(validateSecrets({ ELEVENLABS_API_KEY: 'elevenlabs-key' }, settings(), true, allNames))
      .toEqual({ ELEVENLABS_API_KEY: 'elevenlabs-key' });
  });

  it('requires a voice project key only when the pilot has organisations', () => {
    expect(requiredSecretNames(settings({ liveVoiceOrganisations: [] }))).not.toContain('LIVE_VOICE_OPENAI_API_KEY');
    expect(requiredSecretNames(settings({ liveVoiceOrganisations: ['pilot-agency'] }))).toContain('LIVE_VOICE_OPENAI_API_KEY');
    expect(requiredSecretNames(settings({ setupOnly: true, liveVoiceOrganisations: ['pilot-agency'] })))
      .not.toContain('LIVE_VOICE_OPENAI_API_KEY');
  });

  it('requires an APNs signing key only for an enabled native push configuration', () => {
    const nativeIOS = {
      appIdentifier: 'Q7B779J9VA.ai.khimba.reagent', organisations: ['pilot-agency'],
      pushKeyId: 'ABCDEFGHIJ', pushEnvironment: 'production' as const,
    };
    expect(requiredSecretNames(settings({ nativeIOS }))).toContain('APPLE_PUSH_PRIVATE_KEY');
    expect(requiredSecretNames(settings({ nativeIOS: { ...nativeIOS, organisations: [] } })))
      .not.toContain('APPLE_PUSH_PRIVATE_KEY');
  });
});

describe('deployment workspace routing', () => {
  const settings = { workspaceDomain: 'dsh-workspaces.khimba.ai', zoneName: 'khimba.ai' };
  const workspaceDomain = { pattern: 'dsh-workspaces.khimba.ai', custom_domain: true };
  const wildcard = { pattern: '*.dsh-workspaces.khimba.ai/*', zone_name: 'khimba.ai' };
  it('uses only the application hostname for new shared workspace installations', () => {
    expect(workerRoutes('agency.khimba.ai', { ...settings, setupOnly: false, workspaceRoutingEnabled: false, workspaceRouting: 'shared' }))
      .toEqual([{ pattern: 'agency.khimba.ai', custom_domain: true }]);
  });
  it('can retain legacy workspace hosts as redirects after switching to shared routing', () => {
    expect(workerRoutes('agency.khimba.ai', { ...settings, setupOnly: false, workspaceRoutingEnabled: true, workspaceRouting: 'shared' }))
      .toEqual([{ pattern: 'agency.khimba.ai', custom_domain: true }, workspaceDomain, wildcard]);
  });
  it('keeps the setup-only default limited to the account domain', () => {
    expect(workerRoutes('dsh.khimba.ai', { ...settings, setupOnly: true, workspaceRoutingEnabled: false }))
      .toEqual([{ pattern: 'dsh.khimba.ai', custom_domain: true }]);
  });

  it('can attach the wildcard route for DNS and TLS qualification while setup-only remains enabled', () => {
    expect(workerRoutes('dsh.khimba.ai', { ...settings, setupOnly: true, workspaceRoutingEnabled: true }))
      .toEqual([{ pattern: 'dsh.khimba.ai', custom_domain: true }, workspaceDomain, wildcard]);
  });

  it('always attaches the wildcard route in full mode', () => {
    for (const workspaceRoutingEnabled of [false, true]) {
      expect(workerRoutes('dsh.khimba.ai', { ...settings, setupOnly: false, workspaceRoutingEnabled }))
        .toEqual([{ pattern: 'dsh.khimba.ai', custom_domain: true }, workspaceDomain, wildcard]);
    }
  });


});

describe('deployment identity configuration', () => {
  it('exposes Google login separately from the optional office connectors and contains no Auth0 configuration', () => {
    const wranglerSource = readFileSync('wrangler.jsonc', 'utf8');
    const exampleSource = readFileSync('deployment.example.json', 'utf8');
    const wrangler = JSON.parse(wranglerSource) as { vars: Record<string, unknown> };
    const example = JSON.parse(exampleSource) as Record<string, unknown>;

    expect(wrangler.vars).toMatchObject({
      GOOGLE_LOGIN_CLIENT_ID: '',
      GOOGLE_CLIENT_ID: '',
      MICROSOFT_CLIENT_ID: '',
    });
    expect(example).toMatchObject({
      googleLoginClientId: '',
      googleClientId: '',
      microsoftClientId: '',
    });
    expect(`${wranglerSource}\n${exampleSource}`).not.toMatch(/auth0/i);
  });
});

describe('deployment social-video configuration', () => {
  it('keeps the feature disabled by default and exposes bounded operating limits', () => {
    const example = JSON.parse(readFileSync('deployment.example.json', 'utf8')) as Record<string, unknown>;
    expect(example).toMatchObject({
      estateSocialVideoOrganisations: [],
      estateSocialVideoMusic: { schemaVersion: 1, tracks: [] },
      estateSocialVideoDailyGenerations: 10,
      estateSocialVideoDailyNarrationCharacters: 50_000,
    });
  });
});
