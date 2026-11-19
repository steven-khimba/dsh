import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode, type SubmitEvent } from 'react';
import type { FeatureProps } from '../../contracts/application.js';
import { createMarketingClient, createMarketingOperationId, safeMarketingUrl, type BrandAssetKind, type BrandDetail, type BrandVersion, type EstateJob } from '../../adapters/marketing-client.js';
import { ConfirmDialog } from '../../shared/Dialog.js';
import { StatusNotice } from '../../shared/Status.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
import { PageHeader } from '../../shared/PageHeader.js';
import { isPreviewableDocument, openDocumentPreview } from '../../shared/document-preview.js';
import { isActiveJob } from './model.js';
import './marketing.css';

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : 'The agency brand action failed.';
const itemText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const row = value as Record<string, unknown>;
    if (typeof row['message'] === 'string') return row['message'];
    if (typeof row['detail'] === 'string') return row['detail'];
  }
  return JSON.stringify(value);
};

function Notice({ children, error = false }: { readonly children?: ReactNode; readonly error?: boolean }) {
  return <StatusNotice error={error} className={`mk-status${error ? ' mk-status--error' : ''}`}>{children}</StatusNotice>;
}

function BrandJob({ job, retry }: { readonly job: EstateJob | undefined; readonly retry: (id: string) => Promise<void> }) {
  if (!job) return null;
  return <div className={`mk-job mk-job--${job.status}`} aria-live="polite"><span className="mk-job__dot" aria-hidden="true"/><div><strong>Brand analysis</strong><p>{job.status === 'failed' ? job.error ?? 'Analysis failed.' : isActiveJob(job.status) ? 'Analysis and sample generation are in progress.' : job.status === 'succeeded' ? 'Analysis complete.' : 'Analysis cancelled.'}</p></div>{job.status === 'failed' ? <GhostIconButton icon="refresh" label="Retry brand analysis" onClick={() => { retry(job.id).catch(() => undefined); }}/> : null}</div>;
}

function VersionReview({ version, active, administrator, busy, onSave, onActivate }: { readonly version: BrandVersion; readonly active: boolean; readonly administrator: boolean; readonly busy: boolean; readonly onSave: (human: string, specification: Readonly<Record<string, unknown>>) => Promise<void>; readonly onActivate: () => void }) {
  const [human, setHuman] = useState(version.humanSpecification), [schema, setSchema] = useState(() => JSON.stringify(version.specification, null, 2)), [failure, setFailure] = useState<string>();
  const previewOptions = version.previews.filter(preview => safeMarketingUrl(preview.previewUrl));
  const [selectedPreviewId, setSelectedPreviewId] = useState(previewOptions[0]?.id);
  const selectedPreview = previewOptions.find(preview => preview.id === selectedPreviewId) ?? previewOptions[0];
  const save = async (event: SubmitEvent<HTMLFormElement>) => { event.preventDefault(); setFailure(undefined); try { const parsed: unknown = JSON.parse(schema); if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('The structured specification must be a JSON object.'); await onSave(human, parsed as Record<string, unknown>); } catch (error) { setFailure(errorMessage(error)); } };
  return <section className="mk-panel mk-brand-version"><div className="mk-panel-heading"><div><p className="mk-eyebrow">Current proposal</p><h2>Brand specification v{version.version}</h2><p>Review the source-backed rules and every sample before activation.</p></div><span className={`mk-badge mk-badge--${active ? 'good' : 'neutral'}`}>{active ? 'active' : version.status}</span></div>
    {selectedPreview ? <div><h3>Sample output</h3><div className="mk-media-toolbar"><strong>{selectedPreview.filename}</strong><span>{String(previewOptions.findIndex(preview => preview.id === selectedPreview.id) + 1)} of {String(previewOptions.length)}</span></div><figure className="mk-review-stage mk-review-stage--brand"><img src={safeMarketingUrl(selectedPreview.previewUrl)} alt={`${selectedPreview.filename} sample output`}/></figure>{previewOptions.length > 1 ? <div className="mk-review-variants" aria-label="Brand sample variants">{previewOptions.map(preview => <button key={preview.id} type="button" aria-pressed={preview.id === selectedPreview.id} aria-label={`Review ${preview.filename}`} onClick={() => { setSelectedPreviewId(preview.id); }}><img src={safeMarketingUrl(preview.previewUrl)} alt="" /></button>)}</div> : null}</div> : <p className="mk-empty">Sample outputs will appear after analysis finishes.</p>}
    {version.observations.length ? <div className="mk-callout"><strong>Observations</strong><ul>{version.observations.map((item, index) => <li key={String(index)}>{itemText(item)}</li>)}</ul></div> : null}
    {version.conflicts.length ? <div className="mk-callout mk-callout--warning"><strong>Needs review</strong><ul>{version.conflicts.map((item, index) => <li key={String(index)}>{itemText(item)}</li>)}</ul></div> : null}
    {version.missingAssets.length ? <div className="mk-callout mk-callout--warning"><strong>Missing brand material</strong><ul>{version.missingAssets.map((item, index) => <li key={String(index)}>{itemText(item)}</li>)}</ul></div> : null}
    {version.humanSpecification ? <details className="mk-readable"><summary>Read the full design specification</summary><pre>{version.humanSpecification}</pre></details> : null}
    {administrator && version.specification && ['draft', 'active'].includes(version.status) ? <details className="mk-editor"><summary>Advanced: edit specification and regenerate samples</summary><form onSubmit={event => { save(event).catch(() => undefined); }}><label className="mk-field"><span>Readable specification</span><textarea rows={16} value={human} onChange={event => { setHuman(event.target.value); }}/></label><label className="mk-field"><span>Structured specification (JSON)</span><textarea className="mk-code" rows={20} value={schema} onChange={event => { setSchema(event.target.value); }} spellCheck={false}/></label><Notice error>{failure}</Notice><button className="mk-button" type="submit" disabled={busy}>Save proposal and regenerate samples</button></form></details> : null}
    {!active && version.status === 'draft' && version.specification ? administrator ? <button className="mk-button" type="button" disabled={busy} onClick={onActivate}>Activate specification</button> : <p className="mk-callout">An agency owner or administrator must activate this specification.</p> : null}
  </section>;
}

export function AgencyBrandPage(props: FeatureProps) {
  const organisationId = props.profile.organisationId ?? '', brandScope = JSON.stringify([props.profile.user.id, organisationId]), client = useMemo(() => createMarketingClient(props.client), [props.client]), [detail, setDetail] = useState<BrandDetail>(), [loadedScope, setLoadedScope] = useState<string>(), [assetSelection, setAssetSelection] = useState<{ readonly scope?: string; readonly ids: ReadonlySet<string> }>({ ids: new Set() }), [versionSelection, setVersionSelection] = useState<{ readonly scope?: string; readonly id?: string }>({}), [kind, setKind] = useState<BrandAssetKind>('other'), [busy, setBusy] = useState(false), [failure, setFailure] = useState<string>(), [failureScope, setFailureScope] = useState<string>(), [activation, setActivation] = useState<{ readonly scope: string; readonly version: BrandVersion }>();
  const generation = useRef(0), loadAbort = useRef<AbortController | undefined>(undefined);
  const organisation = props.profile.organisations.find(item => item.id === props.profile.organisationId), administrator = organisation?.role === 'owner' || organisation?.role === 'admin';
  const load = useCallback(async () => {
    loadAbort.current?.abort();
    const controller = new AbortController(), current = ++generation.current;
    loadAbort.current = controller;
    try {
      const value = await client.brand(controller.signal);
      if (current !== generation.current) return;
      setDetail(value); setLoadedScope(brandScope); setFailure(undefined); setFailureScope(undefined);
      setAssetSelection(selected => ({ scope: brandScope, ids: selected.scope === brandScope && selected.ids.size ? new Set([...selected.ids].filter(id => value.assets.some(asset => asset.id === id))) : new Set(value.assets.map(asset => asset.id)) }));
      setVersionSelection(selected => { const id = selected.scope === brandScope && selected.id && value.versions.some(version => version.id === selected.id) ? selected.id : value.versions.find(version => ['draft', 'analysing', 'failed'].includes(version.status))?.id ?? value.activeBrandId ?? value.versions[0]?.id; return { scope: brandScope, ...(id ? { id } : {}) }; });
    } catch (error) {
      if (current === generation.current && !controller.signal.aborted) { setFailure(errorMessage(error)); setFailureScope(brandScope); }
    } finally {
      if (loadAbort.current === controller) loadAbort.current = undefined;
    }
  }, [brandScope, client]);
  useEffect(() => { queueMicrotask(() => { load().catch(() => undefined); }); return () => { generation.current += 1; loadAbort.current?.abort(); loadAbort.current = undefined; }; }, [load]);
  useEffect(() => { if (!detail?.jobs.some(job => isActiveJob(job.status))) return; const timer = setTimeout(() => { load().catch(() => undefined); }, 2_000); return () => { clearTimeout(timer); }; }, [detail?.jobs, load]);
  const run = async (action: () => Promise<unknown>) => { setBusy(true); setFailure(undefined); setFailureScope(undefined); try { await action(); await load(); } catch (error) { setFailure(errorMessage(error)); setFailureScope(brandScope); } finally { setBusy(false); } };
  const upload = async (event: ChangeEvent<HTMLInputElement>) => { const files = [...(event.target.files ?? [])]; event.target.value = ''; if (!files.length) return; await run(async () => { for (const file of files) await client.uploadBrandAsset(file, kind); }); };
  const selectedAssets = assetSelection.scope === brandScope ? assetSelection.ids : new Set<string>();
  const selectedVersion = versionSelection.scope === brandScope ? versionSelection.id : undefined;
  const confirmActivation = activation?.scope === brandScope ? activation.version : undefined;
  const analyse = () => run(() => client.analyseBrand([...selectedAssets], createMarketingOperationId()));
  const currentDetail = loadedScope === brandScope ? detail : undefined;
  const currentFailure = failureScope === brandScope ? failure : undefined;
  const version = currentDetail?.versions.find(item => item.id === selectedVersion);
  const activate = async () => { if (!confirmActivation) return; await run(() => client.activateBrand(confirmActivation.id, confirmActivation.revision)); setActivation(undefined); await props.onProfileChange(); };
  if (!currentDetail) return <section className="mk-page" aria-busy={currentFailure ? undefined : 'true'}><PageHeader title="Agency brand" description="Source material, proposed design rules and the samples used to approve them." /><Notice error>{currentFailure}</Notice>{currentFailure ? <button className="mk-button" type="button" onClick={() => { load().catch(() => undefined); }}>Try again</button> : <section className="mk-panel"><div className="mk-panel-heading"><div><h2>Brand sources</h2><p>Use the brochures, adverts, logos and fonts that represent the agency.</p></div></div><p role="status">Loading source material and brand specifications…</p></section>}</section>;
  const detailValue = currentDetail;
  const latestJob = detailValue.jobs.find(job => isActiveJob(job.status) || job.status === 'failed');
  return <section className="mk-page"><PageHeader title="Agency brand" description="Source material, proposed design rules and the samples used to approve them." actions={detailValue.activeBrandId ? <span className="mk-badge mk-badge--good">Active brand</span> : <span className="mk-badge mk-badge--neutral">Set-up needed</span>} /><Notice error>{currentFailure}</Notice>
    <div className="mk-stack">{detailValue.versions.length ? <div className="mk-version-layout mk-brand-review">{version ? <VersionReview key={`${version.id}:${String(version.revision)}`} version={version} active={version.id === detailValue.activeBrandId} administrator={administrator} busy={busy} onSave={(human, specification) => run(() => client.reviseBrand(version, human, specification, createMarketingOperationId()))} onActivate={() => { setActivation({ scope: brandScope, version }); }}/> : null}<aside className="mk-panel"><h2>Specification history</h2><ol className="mk-version-list">{detailValue.versions.map(item => <li key={item.id}><button type="button" aria-current={item.id === version?.id ? 'true' : undefined} onClick={() => { setVersionSelection({ scope: brandScope, id: item.id }); }}><span>Version {item.version}</span><strong>{item.id === detailValue.activeBrandId ? 'active' : item.status}</strong></button></li>)}</ol></aside></div> : null}<section className="mk-panel"><div className="mk-panel-heading"><div><h2>Brand sources</h2><p>Add or replace the files used for the next brand analysis.</p></div><label className="mk-button mk-button--secondary">Add brand files<input className="mk-visually-hidden" type="file" multiple accept=".pdf,.docx,.png,.jpg,.jpeg,.svg,.ttf,.otf,.woff,.woff2" disabled={busy} onChange={event => { upload(event).catch(() => undefined); }}/></label></div><label className="mk-field mk-field--short"><span>File type</span><select value={kind} disabled={busy} onChange={event => { setKind(event.target.value as BrandAssetKind); }}><option value="logo">Logo</option><option value="font">Font</option><option value="guideline">Brand guideline</option><option value="example">Brochure or advert</option><option value="other">Other brand material</option></select></label><BrandJob job={latestJob} retry={id => run(() => client.retryJob(id))}/>
      {detailValue.assets.length ? <ul className="mk-list mk-list--checks">{detailValue.assets.map(asset => <li key={asset.id}><label className="mk-check mk-check--wide"><input type="checkbox" checked={selectedAssets.has(asset.id)} disabled={busy} onChange={event => { setAssetSelection(current => { const next = new Set(current.scope === brandScope ? current.ids : []); if (event.target.checked) next.add(asset.id); else next.delete(asset.id); return { scope: brandScope, ids: next }; }); }}/><span><strong>{asset.filename}</strong><small>{selectedAssets.has(asset.id) ? 'Included in next analysis' : 'Available brand source'}</small></span></label>{isPreviewableDocument(asset.contentType, asset.filename) ? <button className="mk-text-button" type="button" onClick={() => { openDocumentPreview({ source: { owner: 'estate-asset', scope: 'brand', assetId: asset.id }, filename: asset.filename, contentType: asset.contentType, ...(safeMarketingUrl(asset.downloadUrl) ? { downloadUrl: safeMarketingUrl(asset.downloadUrl) } : {}) }); }}>Preview</button> : null}</li>)}</ul> : <p className="mk-empty">Add the agency material used today.</p>}<button className="mk-button" type="button" disabled={busy || selectedAssets.size === 0} onClick={() => { analyse().catch(() => undefined); }}>Analyse selected assets</button></section>
    </div><ConfirmDialog open={confirmActivation !== undefined} title={`Activate brand version ${String(confirmActivation?.version ?? '')}?`} confirmLabel="Activate specification" cancelLabel="Continue review" busy={busy} onClose={() => { setActivation(undefined); }} onConfirm={() => { activate().catch(() => undefined); }}><p>New campaign packs will use these rules. Existing versions will not change.</p></ConfirmDialog></section>;
}
