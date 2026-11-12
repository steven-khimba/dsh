import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode, type SubmitEvent } from 'react';
import type { FeatureProps } from '../../contracts/application.js';
import { createMarketingClient, createMarketingOperationId, safeMarketingUrl, type BrandAssetKind, type BrandDetail, type BrandVersion, type EstateJob } from '../../adapters/marketing-client.js';
import { ConfirmDialog } from '../../shared/Dialog.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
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
  return children ? <p className={`mk-status${error ? ' mk-status--error' : ''}`} role={error ? 'alert' : 'status'}>{children}</p> : null;
}

function BrandJob({ job, retry }: { readonly job: EstateJob | undefined; readonly retry: (id: string) => Promise<void> }) {
  if (!job) return null;
  return <div className={`mk-job mk-job--${job.status}`} aria-live="polite"><span className="mk-job__dot" aria-hidden="true"/><div><strong>Brand analysis</strong><p>{job.status === 'failed' ? job.error ?? 'Analysis failed.' : isActiveJob(job.status) ? 'Analysis and sample generation are in progress.' : job.status === 'succeeded' ? 'Analysis complete.' : 'Analysis cancelled.'}</p></div>{job.status === 'failed' ? <GhostIconButton icon="refresh" label="Retry brand analysis" onClick={() => { retry(job.id).catch(() => undefined); }}/> : null}</div>;
}

function VersionReview({ version, active, administrator, busy, onSave, onActivate }: { readonly version: BrandVersion; readonly active: boolean; readonly administrator: boolean; readonly busy: boolean; readonly onSave: (human: string, specification: Readonly<Record<string, unknown>>) => Promise<void>; readonly onActivate: () => void }) {
  const [human, setHuman] = useState(version.humanSpecification), [schema, setSchema] = useState(() => JSON.stringify(version.specification, null, 2)), [failure, setFailure] = useState<string>();
  const save = async (event: SubmitEvent<HTMLFormElement>) => { event.preventDefault(); setFailure(undefined); try { const parsed: unknown = JSON.parse(schema); if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('The structured specification must be a JSON object.'); await onSave(human, parsed as Record<string, unknown>); } catch (error) { setFailure(errorMessage(error)); } };
  return <section className="mk-panel"><div className="mk-panel-heading"><div><h2>Brand specification v{version.version}</h2><p>Review the source-backed rules and every sample before activation.</p></div><span className={`mk-badge mk-badge--${active ? 'good' : 'neutral'}`}>{active ? 'active' : version.status}</span></div>
    {version.observations.length ? <div className="mk-callout"><strong>Observations</strong><ul>{version.observations.map((item, index) => <li key={String(index)}>{itemText(item)}</li>)}</ul></div> : null}
    {version.conflicts.length ? <div className="mk-callout mk-callout--warning"><strong>Needs review</strong><ul>{version.conflicts.map((item, index) => <li key={String(index)}>{itemText(item)}</li>)}</ul></div> : null}
    {version.missingAssets.length ? <div className="mk-callout mk-callout--warning"><strong>Missing brand material</strong><ul>{version.missingAssets.map((item, index) => <li key={String(index)}>{itemText(item)}</li>)}</ul></div> : null}
    {version.previews.length ? <div><h3>Sample outputs</h3><div className="mk-previews">{version.previews.map(preview => safeMarketingUrl(preview.previewUrl) ? <figure key={preview.id}><img src={safeMarketingUrl(preview.previewUrl)} alt={`${preview.filename} sample output`}/><figcaption>{preview.filename}</figcaption></figure> : null)}</div></div> : <p className="mk-empty">Sample outputs will appear after analysis finishes.</p>}
    {version.humanSpecification ? <details className="mk-readable"><summary>Read the full design specification</summary><pre>{version.humanSpecification}</pre></details> : null}
    {administrator && version.specification && ['draft', 'active'].includes(version.status) ? <details className="mk-editor"><summary>Edit specification and regenerate samples</summary><form onSubmit={event => { save(event).catch(() => undefined); }}><label className="mk-field"><span>Readable specification</span><textarea rows={16} value={human} onChange={event => { setHuman(event.target.value); }}/></label><label className="mk-field"><span>Structured specification</span><textarea className="mk-code" rows={20} value={schema} onChange={event => { setSchema(event.target.value); }} spellCheck={false}/></label><Notice error>{failure}</Notice><button className="mk-button" type="submit" disabled={busy}>Save proposal and regenerate samples</button></form></details> : null}
    {!active && version.status === 'draft' && version.specification ? administrator ? <button className="mk-button" type="button" disabled={busy} onClick={onActivate}>Activate specification</button> : <p className="mk-callout">An agency owner or administrator must activate this specification.</p> : null}
  </section>;
}

export function AgencyBrandPage(props: FeatureProps) {
  const client = useMemo(() => createMarketingClient(props.client), [props.client]), [detail, setDetail] = useState<BrandDetail>(), [selectedAssets, setSelectedAssets] = useState<ReadonlySet<string>>(new Set()), [selectedVersion, setSelectedVersion] = useState<string>(), [kind, setKind] = useState<BrandAssetKind>('other'), [busy, setBusy] = useState(false), [failure, setFailure] = useState<string>(), [confirmActivation, setConfirmActivation] = useState<BrandVersion>();
  const generation = useRef(0), loadAbort = useRef<AbortController | undefined>(undefined);
  const organisation = props.profile.organisations.find(item => item.id === props.profile.organisationId), administrator = organisation?.role === 'owner' || organisation?.role === 'admin';
  const load = useCallback(async () => {
    loadAbort.current?.abort();
    const controller = new AbortController(), current = ++generation.current;
    loadAbort.current = controller;
    try {
      const value = await client.brand(controller.signal);
      if (current !== generation.current) return;
      setDetail(value); setFailure(undefined);
      setSelectedAssets(selected => selected.size ? new Set([...selected].filter(id => value.assets.some(asset => asset.id === id))) : new Set(value.assets.map(asset => asset.id)));
      setSelectedVersion(selected => selected && value.versions.some(version => version.id === selected) ? selected : value.versions.find(version => ['draft', 'analysing', 'failed'].includes(version.status))?.id ?? value.activeBrandId ?? value.versions[0]?.id);
    } catch (error) {
      if (current === generation.current && !controller.signal.aborted) setFailure(errorMessage(error));
    } finally {
      if (loadAbort.current === controller) loadAbort.current = undefined;
    }
  }, [client]);
  useEffect(() => { queueMicrotask(() => { load().catch(() => undefined); }); return () => { generation.current += 1; loadAbort.current?.abort(); loadAbort.current = undefined; }; }, [load]);
  useEffect(() => { if (!detail?.jobs.some(job => isActiveJob(job.status))) return; const timer = setTimeout(() => { load().catch(() => undefined); }, 2_000); return () => { clearTimeout(timer); }; }, [detail?.jobs, load]);
  const run = async (action: () => Promise<unknown>) => { setBusy(true); setFailure(undefined); try { await action(); await load(); } catch (error) { setFailure(errorMessage(error)); } finally { setBusy(false); } };
  const upload = async (event: ChangeEvent<HTMLInputElement>) => { const files = [...(event.target.files ?? [])]; event.target.value = ''; if (!files.length) return; await run(async () => { for (const file of files) await client.uploadBrandAsset(file, kind); }); };
  const analyse = () => run(() => client.analyseBrand([...selectedAssets], createMarketingOperationId()));
  const version = detail?.versions.find(item => item.id === selectedVersion);
  const activate = async () => { if (!confirmActivation) return; await run(() => client.activateBrand(confirmActivation.id, confirmActivation.revision)); setConfirmActivation(undefined); await props.onProfileChange(); };
  if (!detail) return <section className="mk-page"><header className="mk-page-heading"><div><p className="mk-eyebrow">Agency settings</p><h1>Agency brand</h1><p>Add existing agency material, then review the proposed rules and sample outputs.</p></div></header><Notice error>{failure}</Notice>{failure ? <button className="mk-button" type="button" onClick={() => { load().catch(() => undefined); }}>Try again</button> : <p role="status">Loading agency brand…</p>}</section>;
  const latestJob = detail.jobs.find(job => isActiveJob(job.status) || job.status === 'failed');
  return <section className="mk-page"><header className="mk-page-heading"><div><p className="mk-eyebrow">Agency settings</p><h1>Agency brand</h1><p>Source material, proposed design rules and the samples used to approve them.</p></div>{detail.activeBrandId ? <span className="mk-badge mk-badge--good">Active brand</span> : <span className="mk-badge mk-badge--neutral">Set-up needed</span>}</header><Notice error>{failure}</Notice>
    <div className="mk-stack"><section className="mk-panel"><div className="mk-panel-heading"><div><h2>Brand sources</h2><p>Use the brochures, adverts, logos and fonts that represent the agency.</p></div><label className="mk-button mk-button--secondary">Add brand files<input className="mk-visually-hidden" type="file" multiple accept=".pdf,.docx,.png,.jpg,.jpeg,.svg,.ttf,.otf,.woff,.woff2" disabled={busy} onChange={event => { upload(event).catch(() => undefined); }}/></label></div><label className="mk-field mk-field--short"><span>File type</span><select value={kind} disabled={busy} onChange={event => { setKind(event.target.value as BrandAssetKind); }}><option value="logo">Logo</option><option value="font">Font</option><option value="guideline">Brand guideline</option><option value="example">Brochure or advert</option><option value="other">Other brand material</option></select></label><BrandJob job={latestJob} retry={id => run(() => client.retryJob(id))}/>
      {detail.assets.length ? <ul className="mk-list mk-list--checks">{detail.assets.map(asset => <li key={asset.id}><label className="mk-check mk-check--wide"><input type="checkbox" checked={selectedAssets.has(asset.id)} disabled={busy} onChange={event => { setSelectedAssets(current => { const next = new Set(current); if (event.target.checked) next.add(asset.id); else next.delete(asset.id); return next; }); }}/><span><strong>{asset.filename}</strong><small>{selectedAssets.has(asset.id) ? 'Included in next analysis' : 'Available brand source'}</small></span></label></li>)}</ul> : <p className="mk-empty">Add the agency material used today.</p>}<button className="mk-button" type="button" disabled={busy || selectedAssets.size === 0} onClick={() => { analyse().catch(() => undefined); }}>Analyse selected assets</button></section>
      {detail.versions.length ? <div className="mk-version-layout"><aside className="mk-panel"><h2>Specification history</h2><ol className="mk-version-list">{detail.versions.map(item => <li key={item.id}><button type="button" aria-current={item.id === version?.id ? 'true' : undefined} onClick={() => { setSelectedVersion(item.id); }}><span>Version {item.version}</span><strong>{item.id === detail.activeBrandId ? 'active' : item.status}</strong></button></li>)}</ol></aside>{version ? <VersionReview key={`${version.id}:${String(version.revision)}`} version={version} active={version.id === detail.activeBrandId} administrator={administrator} busy={busy} onSave={(human, specification) => run(() => client.reviseBrand(version, human, specification, createMarketingOperationId()))} onActivate={() => { setConfirmActivation(version); }}/> : null}</div> : null}
    </div><ConfirmDialog open={confirmActivation !== undefined} title={`Activate brand version ${String(confirmActivation?.version ?? '')}?`} confirmLabel="Activate specification" cancelLabel="Continue review" busy={busy} onClose={() => { setConfirmActivation(undefined); }} onConfirm={() => { activate().catch(() => undefined); }}><p>New campaign packs will use these rules. Existing versions will not change.</p></ConfirmDialog></section>;
}
