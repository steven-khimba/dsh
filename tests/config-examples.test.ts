import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { requiredSecretNames, secretNames } from '../scripts/config.mjs';

// The example templates drifted silently before (missing nativeIOS/live-voice
// settings; legacy AUTH0 secret listed, required names omitted). Pin them to
// the deployment schema surface so drift fails the unit gate.

const example = JSON.parse(readFileSync(fileURLToPath(import.meta.resolve('../deployment.example.json')), 'utf8')) as Record<string, unknown>;
const devVars = readFileSync(fileURLToPath(import.meta.resolve('../.dev.vars.example')), 'utf8');
const devVarNames = devVars.split('\n')
  .map(line => line.trim())
  .filter(line => line && !line.startsWith('#'))
  .map(line => line.split('=')[0]!.trim());

describe('example configuration templates', () => {
  it('covers every deployment setting an operator must discover', () => {
    for (const key of [
      'legacyAppOrigin', 'workspaceRouting', 'openrouterReasoningEffort',
      'websiteMediaMaxStorageBytes', 'liveVoiceOrganisations', 'liveVoiceSavedWork', 'nativeIOS',
    ]) {
      expect(example, `deployment.example.json must document ${key}`).toHaveProperty(key);
    }
  });

  it('lists only recognised secret names in .dev.vars.example', () => {
    const recognised = new Set([...secretNames, 'CRM_BRIDGE_SECRET', 'DEEPGRAM_API_KEY', 'ELEVENLABS_API_KEY']);
    for (const name of devVarNames) expect(recognised.has(name), `${name} is not a recognised secret`).toBe(true);
    expect(devVarNames).not.toContain('AUTH0_CLIENT_SECRET');
    expect(devVarNames).not.toContain('LIVE_VOICE_ORGANISATIONS');
  });

  it('documents every secret required by a minimal activated deployment', () => {
    const required = requiredSecretNames({
      setupOnly: false,
      googleLoginClientId: 'client',
      modelProvider: 'deepseek',
      openrouterModel: 'model',
      deepseekModel: 'model',
      googleClientId: '',
      microsoftClientId: '',
      websiteEditorAreas: {},
      liveVoiceOrganisations: [],
      nativeIOS: undefined,
      oidcClientId: '',
    } as never);
    for (const name of required) expect(devVarNames, `${name} must be documented`).toContain(name);
  });
});
