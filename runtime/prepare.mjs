import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { patchClientLayout } from './patch-client-layout.mjs';
import { patchChatMessageNavigation } from './patch-chat-message-navigation.mjs';
import { patchPanelPrefetch } from './patch-panel-prefetch.mjs';
import { patchOfficeComposer } from './patch-office-composer.mjs';
import { patchPresentedResults } from './patch-presented-results.mjs';
import { patchHostedEmailUi } from './patch-hosted-email-ui.mjs';
import { patchUpstreamSkillArchives } from './patch-upstream-skill-archives.mjs';
import { assertBrowserPolicyUnpatched, patchBrowserPolicy } from './patch-browser-policy.mjs';
import { patchLiveVoicePrivacy } from './patch-live-voice-privacy.mjs';

await patchClientLayout();
await patchChatMessageNavigation();
await patchPanelPrefetch();
await patchOfficeComposer();
await patchPresentedResults();
await patchHostedEmailUi();
await patchUpstreamSkillArchives();
await patchLiveVoicePrivacy();
// Deployable images enable this reviewed product policy. The environment flag
// remains explicit so local unpatched-package checks can exercise both modes;
// staging qualification still gates production deployment.
if (process.env.DSH_ENABLE_BROWSER_PRODUCT_POLICY === '1') await patchBrowserPolicy();
else await assertBrowserPolicyUnpatched();
const root = '/opt/primary-runtime';
await mkdir(root, { recursive: true });
const metadata = JSON.parse(execFileSync(`${root}/dependencies/python/bin/python3`, ['-c', 'import json,sys,importlib.metadata; print(json.dumps({"python":".".join(map(str,sys.version_info[:3])), "pythonPackages":{d.metadata["Name"]:d.version for d in importlib.metadata.distributions()}}))'], { encoding: 'utf8' }));
await writeFile(`${root}/runtime.json`, JSON.stringify({ desktopVersion: 'dsh-office-0.1.0', platform: process.platform, arch: process.arch, ...metadata }, null, 2));
await mkdir('/workspace', { recursive: true });
