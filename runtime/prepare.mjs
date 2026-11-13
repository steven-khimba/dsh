import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { patchClientLayout } from './patch-client-layout.mjs';
import { patchPanelPrefetch } from './patch-panel-prefetch.mjs';
import { patchPresentedResults } from './patch-presented-results.mjs';
import { assertBrowserPolicyUnpatched, patchBrowserPolicy } from './patch-browser-policy.mjs';

await patchClientLayout();
await patchPanelPrefetch();
await patchPresentedResults();
// The product policy remains a staging proof gate until a signed-in native chat
// and event-recovery run has validated the reviewed operation inventory.
if (process.env.DSH_ENABLE_BROWSER_PRODUCT_POLICY === '1') await patchBrowserPolicy();
else await assertBrowserPolicyUnpatched();
const root = '/opt/primary-runtime';
await mkdir(root, { recursive: true });
const metadata = JSON.parse(execFileSync(`${root}/dependencies/python/bin/python3`, ['-c', 'import json,sys,importlib.metadata; print(json.dumps({"python":".".join(map(str,sys.version_info[:3])), "pythonPackages":{d.metadata["Name"]:d.version for d in importlib.metadata.distributions()}}))'], { encoding: 'utf8' }));
await writeFile(`${root}/runtime.json`, JSON.stringify({ desktopVersion: 'dsh-office-0.1.0', platform: process.platform, arch: process.arch, ...metadata }, null, 2));
await mkdir('/workspace', { recursive: true });
