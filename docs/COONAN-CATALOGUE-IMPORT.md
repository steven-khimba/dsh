# Coonan source catalogue imports

The Properties interface no longer exposes the source catalogue importer. An authorised operator can still submit a locally prepared Coonan JSON manifest through the DSH gateway. This is an administrative operation that changes CRM data; it is not a general property import.

## Before uploading

- Sign in to DSH as an owner or administrator and select the intended organisation. Check that the selected organisation is the target, particularly when working with more than one agency.
- Prepare the manifest using the Coonan capture/import tooling in the CRM repository (`scripts/coonan/`). Use a recent-transactions manifest for a `sync`, or a guarded active-catalogue manifest for `replace`. Do not use an arbitrary JSON export. The gateway accepts a request body up to 8 MiB, including the JSON envelope.
- Sync can retire recent source cards that are no longer present. Replacement is available only in a `catalogue_demo` workspace and is subject to snapshot, count, removal and agency-use checks. CRM remains the source of truth and rejects conflicting records.
- Review the manifest's source, capture time, snapshot, entry count and intended action. For replacement also review the expected previous snapshot and count, maximum removals and the agency-use inspection below. Do not proceed if these are unexpected or the inspection reports conflicts.

## Review and submit

Run these steps in a desktop browser's developer console on the signed-in DSH account page, on the same origin as DSH. The file stays local until the inspection or upload request is made. Avoid sharing the browser session or its authentication cookies.

1. Select the file and inspect its summary. This does not send it to the server. Confirm the displayed organisation is the intended one.

```js
const profileResponse = await fetch('/api/me', { credentials: 'same-origin' });
if (!profileResponse.ok) throw new Error(`Profile request failed: ${profileResponse.status}`);
const profile = await profileResponse.json();
const picker = document.createElement('input');
picker.type = 'file';
picker.accept = '.json,application/json';
const file = await new Promise(resolve => {
  picker.onchange = () => resolve(picker.files?.[0]);
  picker.click();
});
if (!file) throw new Error('No file selected');
const manifest = JSON.parse(await file.text());
const action = manifest.profile === 'recent_transactions_card_v1' || manifest.profile === 'recent_transactions_detail_v1'
  ? 'sync' : 'replace';
const organisation = profile.organisations.find(item => item.id === profile.organisationId);
if (!organisation || !['owner', 'admin'].includes(organisation.role)) throw new Error('Select an organisation where you are an owner or administrator');
window.coonanImport = { manifest, action, organisationId: profile.organisationId };
console.log({ organisation: organisation.name, organisationId: profile.organisationId, role: organisation.role,
  crmScope: profile.crmScope, action, file: file.name, source: manifest.source, capturedAt: manifest.capturedAt,
  snapshot: manifest.snapshotSha256, properties: manifest.entries?.length,
  previousSnapshot: manifest.expectedPreviousSnapshotSha256, previousProperties: manifest.expectedPreviousProperties,
  maximumRemovals: manifest.maximumRemovedProperties });
```

2. For **replacement only**, run the read-only agency-use inspection. Review the counts and conflicts; stop if the request fails, the snapshot differs or any conflicts are listed. This check is not a guarantee of success: CRM repeats its integrity checks at application time.

```js
var draft = window.coonanImport;
if (!draft || draft.action !== 'replace') throw new Error('Select a replacement manifest first');
const inspectionResponse = await fetch('/api/crm/catalogue-manifests/replace/usage', {
  method: 'POST', credentials: 'same-origin',
  headers: { 'content-type': 'application/json', 'x-office-organisation': draft.organisationId },
  body: JSON.stringify({ input: draft.manifest }),
});
const inspection = await inspectionResponse.json();
if (!inspectionResponse.ok) throw new Error(JSON.stringify(inspection));
if (inspection.result?.snapshotSha256 !== draft.manifest.snapshotSha256) throw new Error('Inspection snapshot mismatch');
console.log(inspection.result);
```

3. After reviewing the summary and, for replacement, a conflict-free inspection, deliberately run the following to apply the selected manifest. The request uses the organisation captured in step 1; the gateway checks the current authenticated membership and CRM scope. The CRM validates the manifest and applies its own safety checks. DSH forwards the file and does not retain a copy.

```js
var draft = window.coonanImport;
if (!draft) throw new Error('Select and review a manifest first');
const response = await fetch(`/api/crm/catalogue-manifests/${draft.action}`, {
  method: 'POST', credentials: 'same-origin',
  headers: { 'content-type': 'application/json', 'x-office-organisation': draft.organisationId },
  body: JSON.stringify({ input: draft.manifest }),
});
const receipt = await response.json();
if (!response.ok) throw new Error(JSON.stringify(receipt));
if (receipt.result?.snapshotSha256 !== draft.manifest.snapshotSha256) throw new Error('Receipt snapshot mismatch');
console.log(receipt.result);
```

The receipt reports the snapshot, property and BER counts, and whether the snapshot had already been applied (`reused`). Verify these against the reviewed manifest, then reload Properties. If the request fails, investigate the response rather than bypassing CRM checks. The gateway uses a snapshot-based idempotency key for repeat submissions.
