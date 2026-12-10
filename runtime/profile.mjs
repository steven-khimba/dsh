import { mkdir, writeFile, symlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { stringify } from 'yaml';
import { officePersona } from './persona.mjs';
import { harnessVersion } from './upstream-version.mjs';

/** @param {string} home @param {string} root @param {string} gateway */
export async function prepareProfile(home, root, gateway) {
  const profile = resolve(home, 'profiles/hosted-office'); await mkdir(profile, { recursive: true });
  const manifest = { name: 'dsh-office-profile', private: true, version: '0.1.0', type: 'module',
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
    dependencies: { '@deepseek-ai/dsh-base': harnessVersion, '@deepseek-ai/dsh-web-app': harnessVersion, '@dsh-office/hosted-office': '0.1.0', '@dsh-office/estate-agents': '0.1.0', '@khimba/dsh-crm-tools': '0.1.0' } };
  await writeFile(resolve(profile, 'package.json'), JSON.stringify(manifest, null, 2));
  await writeFile(resolve(profile, 'cordis.yml'), '[]\n');
  try { await symlink(resolve(root, 'node_modules'), resolve(profile, 'node_modules'), 'dir'); } catch (e) { if (!(e instanceof Error) || !('code' in e) || e.code !== 'EEXIST') throw e; }
  // The hosted runtime fixes its model through agent-default-model. Keep the
  // browser model picker disabled with its settings-backed catalog owner.
  const disabled = ['hmr','plugin-manager','tool-plugin-manager','config-editor','settings','settings-controller','ui-settings-general','ui-settings-models','ui-settings-plugin-inventory','ui-plugin-manager','ui-settings-plugins','ui-settings-shell','ui-settings-agent-loop','ui-settings-subagent','ui-settings-web-search','ui-settings-account','ui-account-notifications','ui-model-selection','account-controller','deepseek-account','llm-deepseek-account','llm-pi-ai','session-persistence-jsonl','storage-json','attachment-local','session-title-llm','session-telemetry-otel','desktop-product-telemetry','product-analytics','client-hmr','open-in-app','ui-open-in-app','harness-dev-context','preset-minimal','preset-ptc','preset-cordis','entry-customization','ui-cordis','cordis-client-runner','ui-schedule','ui-deliverables','tool-web','web-search-deepseek','web-deepseek-api','web-fetch-http','cordis-inspect-providers'];
  /** @type {Record<string, unknown>[]} */
  const patch = disabled.map(id => ({ id, disabled: true }));
  patch.push({ id: 'storage-domain', inject: ['storage.backend.hosted'], config: { backend: 'hosted' } });
  patch.push({ id: 'workspace-controller', config: { documentsDirectory: process.env.OFFICE_WORKSPACE_ROOT ?? '/workspace' } });
  // Bound font discovery to the families installed for this hosted runtime.
  // Unbounded host discovery can stall document rendering on large font sets.
  const fontDirectories = process.platform === 'darwin'
    ? ['/System/Library/Fonts/Supplemental']
    : ['/usr/share/fonts/truetype/liberation', '/usr/share/fonts/truetype/dejavu'];
  patch.push({ id: 'office-kit', config: { fontDirectories } });
  patch.push({ id: 'llm-deepseek', config: {
    baseURL: `${gateway}/anthropic`, apiKeyEnv: 'OFFICE_GATEWAY_PLACEHOLDER', maxTokens: 8192, defaultContextWindow: 131072,
    retryPolicy: {
      mode: 'normal', maxRetries: 2,
      retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED'],
      backoff: { initialDelayMs: 1000, maxDelayMs: 2000, jitterRatio: 0.1 },
    },
  } });
  patch.push({ id: 'agent-default-model', config: { provider: 'deepseek-official', model: process.env.OFFICE_MODEL ?? 'deepseek-flash' } });
  // Cloudflare's per-customer container and outbound policy enforce the boundary.
  patch.push({ id: 'sandbox-policy', config: { mode: 'danger-full-access', workspaceRoot: process.env.OFFICE_WORKSPACE_ROOT ?? '/workspace' } });
  patch.push({ id: 'approval', config: { policy: 'never' } });
  /** @param {string} id @param {Record<string, unknown> | undefined} [config] */
  const plugin = (id, config) => ({ id, name: `@deepseek-ai/dsh-${id}`, ...(config ? { config } : {}) });
  const plugins = [
    plugin('persona', { prefix: officePersona }),
    plugin('time-context'), plugin('tool-bash'), plugin('tool-fs', { applyPatch: true }), plugin('tool-fs-search', { sampleOverCapGlobResults: false }), plugin('tool-jobs'), plugin('tool-schedule'),
    plugin('skill-filesystem', { includeDefaultRoots: false, customSkillDirs: [resolve(root, 'runtime/skills'), resolve(root, 'packages/estate-agents/skills')], watch: false }),
    plugin('skill-office'), plugin('tool-skill'),
    // The Web bundle mounts the Office kit globally. Mount its model-facing
    // tool in this preset so an Office skill load can activate rendering.
    plugin('tool-document', { maxImages: 20 }),
    plugin('tool-workspace-dependencies', { source: process.env.DSH_PRIMARY_RUNTIME ?? '/opt/primary-runtime' }),
    // Let unanswered forms persist in the conversation and wake a new turn on reply.
    plugin('tool-ask-user', { mode: 'timed', timeout: 45 }), plugin('tool-todo', { allowParallelInProgress: true }),
    { id: 'compaction', name: 'cordis:group', group: true, isolate: { compaction: true, toolResultPruner: true }, config: [plugin('compaction-basic'), plugin('command-compact'), plugin('compaction-tool-result-pruner')] },
    ...['google', 'microsoft'].map(provider => ({ id: `office-${provider}`, name: '@deepseek-ai/dsh-mcp-client', config: { transport: 'streamable-http', serverName: provider, url: `${gateway}/mcp/${provider}`, failOnStartupError: true, toolCallTimeoutMs: 60000 } })),
  ];
  patch.push({ id: 'preset-standard', config: { id: 'standard', order: 1, plugins } });
  patch.push({ insert: [{ id: 'hosted-office', name: '@dsh-office/hosted-office' }, { id: 'estate-agents', name: '@dsh-office/estate-agents' }, { id: 'crm-tools', name: '@khimba/dsh-crm-tools' }] });
  await writeFile(resolve(profile, 'cordis.patch.yml'), stringify(patch));
  return profile;
}
