import { useRef, useState, type ChangeEvent, type SubmitEvent } from 'react';
import type { OfficeClient } from '../../adapters/office-client.js';
import { applyCatalogueManifest, inspectCatalogueReplacementUsage, reviewCatalogueManifest,
  type CatalogueManifestReceipt, type CatalogueManifestReview, type CatalogueReplacementUsageInspection,
  type CatalogueReplacementUsageReason } from '../../adapters/catalogue-admin-client.js';
import { errorMessage } from './internal.js';

const usageReasonLabels: Record<CatalogueReplacementUsageReason, string> = {
  linked_record: 'linked CRM record',
  photo_preferences: 'photo preferences',
  brochure: 'generated brochure',
  document: 'property document',
};
const usageDispositionLabels: Record<CatalogueReplacementUsageInspection['conflicts'][number]['disposition'], string> = {
  retained: 'retained property',
  removed: 'property being removed',
  adopted_recent: 'recent source property being adopted',
};

export function CatalogueUsageInspection({ inspection }: {
  readonly inspection: CatalogueReplacementUsageInspection;
}) {
  return <section aria-labelledby="catalogue-usage-title">
    <h4 id="catalogue-usage-title">Agency-use inspection</h4>
    {inspection.conflicts.length ? <>
      <p role="alert">The CRM found agency records linked to {inspection.conflicts.length} {inspection.conflicts.length === 1 ? 'property' : 'properties'}. The existing safety guard will reject this replacement; nothing was changed.</p>
      <ul>{inspection.conflicts.map(conflict => <li key={`${conflict.disposition}:${conflict.propertyId}`}>
        Source <code>{conflict.sourceId}</code> · {usageDispositionLabels[conflict.disposition]} <code>{conflict.propertyId}</code> · {conflict.reasons.map(reason => usageReasonLabels[reason]).join(', ')}
      </li>)}</ul>
    </> : <p>No agency-use conflict was found. The CRM will still run all catalogue integrity checks when the manifest is applied.</p>}
  </section>;
}

export function CatalogueAdminPanel({ client, scope, onApplied }: {
  readonly client: OfficeClient;
  readonly scope: 'full' | 'catalogue_demo';
  readonly onApplied: () => void;
}) {
  const [review, setReview] = useState<CatalogueManifestReview>();
  const [usageInspection, setUsageInspection] = useState<CatalogueReplacementUsageInspection>();
  const [receipt, setReceipt] = useState<CatalogueManifestReceipt>();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const reviewVersion = useRef(0);
  const choose = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    const version = ++reviewVersion.current;
    setReview(undefined); setUsageInspection(undefined); setReceipt(undefined); setConfirmed(false); setFailure(undefined);
    if (!file) { setBusy(false); return; }
    setBusy(true);
    reviewCatalogueManifest(file)
      .then(async value => {
        if (reviewVersion.current !== version) return;
        setReview(value);
        if (value.action === 'replace' && scope === 'catalogue_demo') {
          const inspection = await inspectCatalogueReplacementUsage(client, value);
          if (reviewVersion.current === version) setUsageInspection(inspection);
        }
      })
      .catch((error: unknown) => { if (reviewVersion.current === version) setFailure(errorMessage(error)); })
      .finally(() => { if (reviewVersion.current === version) setBusy(false); });
  };
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const selected = review;
    if (!selected || !confirmed || busy) return;
    setBusy(true); setFailure(undefined); setReceipt(undefined);
    applyCatalogueManifest(client, selected)
      .then(value => { setReceipt(value); setConfirmed(false); onApplied(); })
      .catch((error: unknown) => { setFailure(errorMessage(error)); })
      .finally(() => { setBusy(false); });
  };
  const replacementUnavailable = review?.action === 'replace' && scope !== 'catalogue_demo';
  const replacementInspectionFailed = review?.action === 'replace' && scope === 'catalogue_demo' && !usageInspection;
  const replacementConflicts = usageInspection?.conflicts ?? [];
  const replacementBlocked = replacementConflicts.length > 0;
  return <details className="property-catalogue-admin">
    <summary>Manage source catalogue</summary>
    <form onSubmit={submit}>
      <p>Review a locally prepared Coonan manifest. DSH sends it directly to this organisation’s CRM only after your confirmation; it does not retain the file.</p>
      <label>Catalogue manifest
        <input type="file" accept="application/json,.json" disabled={busy} onChange={choose} />
      </label>
      {busy && !review ? <p role="status">Reviewing manifest…</p> : null}
      {failure ? <p className="property-error" role="alert">{failure}</p> : null}
      {review ? <section className="property-catalogue-admin__review" aria-labelledby="catalogue-review-title">
        <h3 id="catalogue-review-title">Review before applying</h3>
        <dl>
          <div><dt>Action</dt><dd>{review.action === 'sync' ? 'Synchronise recent transactions' : 'Replace active demo catalogue'}</dd></div>
          <div><dt>File</dt><dd>{review.filename}</dd></div>
          <div><dt>Captured</dt><dd>{new Date(review.capturedAt).toLocaleString('en-IE')}</dd></div>
          <div><dt>Properties</dt><dd>{review.properties}</dd></div>
          {review.recentProfile ? <div><dt>Recent transaction content</dt><dd>{review.recentProfile === 'details'
            ? `${String(review.detailedProperties ?? 0)} detail pages · ${String(review.properties - (review.detailedProperties ?? 0))} source gaps`
            : 'Published cards only'}</dd></div> : null}
          <div><dt>Snapshot</dt><dd><code>{review.snapshotSha256}</code></dd></div>
          {review.action === 'replace' ? <>
            <div><dt>Expected current catalogue</dt><dd>{review.expectedPreviousProperties} properties · <code>{review.expectedPreviousSnapshotSha256}</code></dd></div>
            <div><dt>Maximum removals</dt><dd>{review.maximumRemovedProperties}</dd></div>
          </> : null}
        </dl>
        {usageInspection ? <CatalogueUsageInspection inspection={usageInspection} /> : null}
        <p>{review.action === 'sync'
          ? 'This exact-matches source IDs and URLs, preserves CRM property IDs and may retire recent cards missing from the source. CRM rejects conflicting reviewed or linked records.'
          : 'This atomically replaces the untouched active demo catalogue. The CRM checks the expected snapshot, record count and removal limit before changing anything.'}</p>
        {replacementUnavailable ? <p className="property-error" role="alert">Active catalogue replacement is limited to catalogue demo workspaces.</p> : null}
        <label className="property-catalogue-admin__confirmation">
          <input type="checkbox" checked={confirmed}
            disabled={busy || replacementUnavailable || replacementInspectionFailed || replacementBlocked}
            onChange={event => { setConfirmed(event.currentTarget.checked); }} />
          I checked the action, snapshot and property count and want to apply this manifest to this organisation
        </label>
        <button type="submit"
          disabled={busy || !confirmed || replacementUnavailable || replacementInspectionFailed || replacementBlocked}>
          {busy ? 'Applying…' : review.action === 'sync' ? 'Confirm synchronisation' : 'Confirm replacement'}
        </button>
      </section> : null}
      {receipt ? <p className="property-catalogue-admin__receipt" role="status">
        {receipt.reused ? 'The snapshot had already been applied.' : 'Catalogue updated.'} {receipt.properties} properties, {receipt.ber} BER records. Snapshot <code>{receipt.snapshotSha256}</code>.
      </p> : null}
    </form>
  </details>;
}
