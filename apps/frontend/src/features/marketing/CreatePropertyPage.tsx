import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type SubmitEvent } from 'react';
import type { FeatureProps } from '../../contracts/application.js';
import { canCreateProperty } from '../../contracts/capabilities.js';
import { createDraftController, type DraftStatus, type RemoteDraft } from '../../adapters/private-drafts.js';
import { createMarketingClient, createMarketingOperationId, startVoiceRecording, type AssetKind, type CreateMarketingPropertyInput, type MarketingAsset, type VoiceDraft, type VoiceRecording } from '../../adapters/marketing-client.js';
import { moveVoiceRecording, readVoiceRecording, removeVoiceRecording, voiceStorageScope, type StoredVoiceRecording } from '../../adapters/voice-storage.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
import { ConfirmDialog } from '../../shared/Dialog.js';
import { PageHeader } from '../../shared/PageHeader.js';
import { propertyCreateSubmissionFingerprint } from './model.js';
import { encodeEntityRouteSegment } from '../../contracts/entity-route.js';
import './marketing.css';

interface CreateValues {
  readonly address: string;
  readonly category: string;
  readonly listingType: 'sale' | 'letting' | 'auction';
}

const initialValues: CreateValues = { address: '', category: 'residential', listingType: 'sale' };
const errorText = (error: unknown): string => error instanceof Error ? error.message : 'The property could not be created.';
const restoredValues = (value: Readonly<Record<string, unknown>>): CreateValues => ({
  address: typeof value['address'] === 'string' ? value['address'] : '',
  category: typeof value['category'] === 'string' ? value['category'] : 'residential',
  listingType: value['listingType'] === 'letting' || value['listingType'] === 'auction' ? value['listingType'] : 'sale',
});
interface PendingCreateOperation {
  readonly fingerprint: string;
  readonly key: string;
  readonly input?: CreateMarketingPropertyInput;
  readonly assetIds?: readonly string[];
  readonly voiceDraftId?: string;
  readonly propertyId?: string;
}

const createInput = (value: CreateValues): CreateMarketingPropertyInput => ({
  address: value.address,
  category: value.category || null,
  marketingType: value.listingType === 'letting' ? 'letting' : 'sale',
  isAuction: value.listingType === 'auction',
});

const restoredOperation = (value: Readonly<Record<string, unknown>>): PendingCreateOperation | undefined => {
  const fingerprint = value['createOperationFingerprint'], key = value['createOperationKey'];
  if (typeof fingerprint !== 'string' || typeof key !== 'string') return undefined;
  const rawInput = value['createOperationInput'];
  let input: CreateMarketingPropertyInput | undefined;
  if (typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput)) {
    const candidate = rawInput as Record<string, unknown>;
    if (typeof candidate['address'] === 'string'
      && (candidate['category'] === null || typeof candidate['category'] === 'string')
      && (candidate['marketingType'] === 'sale' || candidate['marketingType'] === 'letting')
      && typeof candidate['isAuction'] === 'boolean') {
      input = {
        address: candidate['address'], category: candidate['category'],
        marketingType: candidate['marketingType'], isAuction: candidate['isAuction'],
      };
    }
  }
  const rawAssetIds = value['createOperationAssetIds'];
  const assetIds = Array.isArray(rawAssetIds) && rawAssetIds.every((id): id is string => typeof id === 'string')
    ? rawAssetIds : undefined;
  const voiceDraftId = typeof value['createOperationVoiceDraftId'] === 'string'
    ? value['createOperationVoiceDraftId'] : undefined;
  const propertyId = typeof value['createOperationPropertyId'] === 'string'
    ? value['createOperationPropertyId'] : undefined;
  return {
    fingerprint, key, ...(input ? { input } : {}), ...(assetIds ? { assetIds } : {}),
    ...(voiceDraftId ? { voiceDraftId } : {}), ...(propertyId ? { propertyId } : {}),
  };
};

function DraftMaterials({ client, assets, setAssets, disabled }: { readonly client: ReturnType<typeof createMarketingClient>; readonly assets: readonly MarketingAsset[]; readonly setAssets: (assets: readonly MarketingAsset[]) => void; readonly disabled: boolean }) {
  const [kind, setKind] = useState<AssetKind>('particulars'), [busy, setBusy] = useState(false), [failure, setFailure] = useState<string>();
  const upload = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.target.files ?? [])]; event.target.value = '';
    if (!files.length) return;
    setBusy(true); setFailure(undefined);
    try {
      const saved: MarketingAsset[] = [];
      for (const file of files) saved.push(await client.uploadDraftMaterial(file, file.type.startsWith('image/') ? 'photo' : kind, createMarketingOperationId()));
      setAssets([...assets, ...saved]);
    } catch (error) { setFailure(errorText(error)); } finally { setBusy(false); }
  };
  const remove = async (asset: MarketingAsset) => {
    setBusy(true); setFailure(undefined);
    try { await client.deleteDraftMaterial(asset.id); setAssets(assets.filter(item => item.id !== asset.id)); }
    catch (error) { setFailure(errorText(error)); } finally { setBusy(false); }
  };
  return <section className="mk-panel"><div className="mk-panel-heading"><div><h2>Photos and documents</h2><p>These stay private until the property is created.</p></div><label className="mk-button mk-button--secondary">Choose files<input className="mk-visually-hidden" type="file" multiple accept=".jpg,.jpeg,.png,.pdf,.docx" disabled={disabled || busy} onChange={event => { upload(event).catch(() => undefined); }}/></label></div><label className="mk-field mk-field--short"><span>Add documents as</span><select value={kind} disabled={disabled || busy} onChange={event => { setKind(event.target.value as AssetKind); }}><option value="particulars">Property details</option><option value="floor_plan">Floor plans</option><option value="ber">BER certificates</option><option value="other">Other documents</option></select></label>{failure ? <p className="mk-status mk-status--error" role="alert">{failure}</p> : null}{assets.length ? <ul className="mk-list">{assets.map(asset => <li key={asset.id}><span><strong>{asset.filename}</strong><small>Private file saved</small></span><GhostIconButton className="mk-text-button mk-text-button--danger" type="button" icon="remove" label={`Remove ${asset.filename}`} disabled={disabled || busy} onClick={() => { remove(asset).catch(() => undefined); }} /></li>)}</ul> : <p className="mk-empty">No private source files saved.</p>}</section>;
}

function DraftVoice({ client, scope, drafts, setDrafts, disabled }: { readonly client: ReturnType<typeof createMarketingClient>; readonly scope: string; readonly drafts: readonly VoiceDraft[]; readonly setDrafts: (drafts: readonly VoiceDraft[]) => void; readonly disabled: boolean }) {
  const [recording, setRecording] = useState<VoiceRecording>(), [recovery, setRecovery] = useState<StoredVoiceRecording>(), [busy, setBusy] = useState(false), [failure, setFailure] = useState<string>();
  useEffect(() => { queueMicrotask(() => { readVoiceRecording(scope).then(setRecovery).catch((error: unknown) => { setFailure(errorText(error)); }); }); }, [scope]);
  useEffect(() => () => { recording?.cancel(); }, [recording]);
  const stage = async (file: File, id = createMarketingOperationId()) => { setBusy(true); setFailure(undefined); try { await client.stageVoiceDraft(undefined, file, id, scope); setDrafts(await client.voiceDrafts()); setRecovery(await readVoiceRecording(scope)); } catch (error) { setFailure(errorText(error)); setRecovery(await readVoiceRecording(scope).catch(() => undefined)); } finally { setBusy(false); } };
  const stop = useCallback(async () => { if (!recording) return; setBusy(true); setFailure(undefined); try { const file = await recording.stop(); const id = recording.draftId; setRecording(undefined); await client.stageVoiceDraft(undefined, file, id, scope); setDrafts(await client.voiceDrafts()); } catch (error) { setRecording(undefined); setFailure(errorText(error)); setRecovery(await readVoiceRecording(scope).catch(() => undefined)); } finally { setBusy(false); } }, [client, recording, scope, setDrafts]);
  useEffect(() => { if (!recording) return; const timer = setTimeout(() => { stop().catch(() => undefined); }, Math.max(0, recording.expiresAt - Date.now())); return () => { clearTimeout(timer); }; }, [recording, stop]);
  const recover = async () => {
    if (!recovery) return;
    const chunks = recovery.chunks.filter((chunk): chunk is typeof chunk & { readonly blob: Blob } => chunk.blob instanceof Blob).sort((left, right) => left.index - right.index);
    if (!chunks.length || recovery.expectedChunks !== undefined && chunks.length !== recovery.expectedChunks) { setFailure('The device copy is incomplete. Use the synced private draft if it is listed below.'); return; }
    await stage(new File(chunks.map(chunk => chunk.blob), recovery.filename, { type: recovery.contentType }), recovery.id);
  };
  const discard = async (draft: VoiceDraft) => { setBusy(true); try { await client.discardVoiceDraft(draft.id); await removeVoiceRecording(scope, draft.id); setDrafts(await client.voiceDrafts()); setRecovery(await readVoiceRecording(scope)); } catch (error) { setFailure(errorText(error)); } finally { setBusy(false); } };
  return <section className="mk-panel"><div className="mk-panel-heading"><div><h2>Voice note</h2><p>Record or upload privately. The newest saved recording will be attached when the property is created.</p></div><label className="mk-button mk-button--secondary">Upload recording<input className="mk-visually-hidden" type="file" accept=".m4a,.mp4,.mp3,.wav,.webm" disabled={disabled || busy || Boolean(recording)} onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) stage(file).catch(() => undefined); }}/></label></div><div className="mk-actions">{recording ? <button className="mk-button" type="button" disabled={busy} onClick={() => { stop().catch(() => undefined); }}>Stop recording</button> : <button className="mk-button mk-button--secondary" type="button" disabled={disabled || busy} onClick={() => { startVoiceRecording(scope).then(setRecording).catch((error: unknown) => { setFailure(errorText(error)); }); }}>Record voice note</button>}</div>{failure ? <p className="mk-status mk-status--error" role="alert">{failure}</p> : null}{recovery ? <div className="mk-callout mk-callout--warning"><strong>Recording recovery available</strong><p>{recovery.filename} is saved on this device.</p><button className="mk-button mk-button--secondary" type="button" disabled={disabled || busy || Boolean(recording)} onClick={() => { recover().catch(() => undefined); }}>Resume private upload</button></div> : null}{drafts.length ? <ul className="mk-list">{drafts.map((draft, index) => <li key={draft.id}><span><strong>{draft.filename}</strong><small>{index === 0 ? 'Will be attached to the new property' : 'Private recording saved'}</small></span><button className="mk-text-button mk-text-button--danger" type="button" disabled={disabled || busy} onClick={() => { discard(draft).catch(() => undefined); }}>Discard</button></li>)}</ul> : <p className="mk-empty">No private recording saved.</p>}</section>;
}

function AuthorisedCreatePropertyPage(props: FeatureProps) {
  const client = useMemo(() => createMarketingClient(props.client), [props.client]), organisationId = props.profile.organisationId;
  const [values, setValues] = useState<CreateValues>(initialValues), [assets, setAssets] = useState<readonly MarketingAsset[]>([]), [voiceDrafts, setVoiceDrafts] = useState<readonly VoiceDraft[]>([]), [busy, setBusy] = useState(false), [restored, setRestored] = useState(false), [sourcesLoaded, setSourcesLoaded] = useState(false), [restoreFailure, setRestoreFailure] = useState<string>(), [sourceFailure, setSourceFailure] = useState<string>(), [loadAttempt, setLoadAttempt] = useState(0), [failure, setFailure] = useState<string>(), [createdId, setCreatedId] = useState<string>(), [pendingPropertyId, setPendingPropertyId] = useState<string>(), [confirmDiscard, setConfirmDiscard] = useState(false), [draftStatus, setDraftStatus] = useState<DraftStatus>({ state: 'empty' });
  const createOperation = useRef<PendingCreateOperation | undefined>(undefined);
  const submitting = useRef(false);
  const draft = useMemo(() => {
    if (!organisationId) return undefined;
    return createDraftController({ request: (path, options) => props.client.request(path, { ...(options.method ? { method: options.method } : {}), ...(options.headers ? { headers: options.headers } : {}), ...(options.body ? { body: options.body } : {}) }), identity: { userId: props.profile.user.id, organisationId }, id: 'property-create', kind: 'property-create', onStatus: status => { setDraftStatus(status); if (loadAttempt > 0 && status.state === 'saved') setRestoreFailure(undefined); } });
  }, [loadAttempt, organisationId, props.client, props.profile.user.id]);
  useEffect(() => () => { draft?.dispose(); }, [draft]);
  useEffect(() => { if (!draft) return; let active = true; queueMicrotask(() => { draft.restore().then(snapshot => { if (!active) return; if (snapshot) { setValues(restoredValues(snapshot.data)); createOperation.current = restoredOperation(snapshot.data); setPendingPropertyId(createOperation.current?.propertyId); } setRestored(true); }).catch((error: unknown) => { if (active) setRestoreFailure(errorText(error)); }); }); return () => { active = false; }; }, [draft, loadAttempt]);
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      Promise.all([client.draftMaterials(), props.profile.estateAgents?.voiceEnabled === true ? client.voiceDrafts() : Promise.resolve([] as readonly VoiceDraft[])])
        .then(([materials, recordings]) => { if (active) { setAssets(materials); setVoiceDrafts(recordings); setSourcesLoaded(true); } })
        .catch((error: unknown) => { if (active) setSourceFailure(errorText(error)); });
    });
    return () => { active = false; };
  }, [client, loadAttempt, props.profile.estateAgents?.voiceEnabled]);
  const draftData = (value: CreateValues, operation?: PendingCreateOperation): Record<string, unknown> => ({
    address: value.address, category: value.category, listingType: value.listingType,
    ...(operation ? {
      createOperationFingerprint: operation.fingerprint,
      createOperationKey: operation.key,
      ...(operation.input ? { createOperationInput: operation.input } : {}),
      ...(operation.assetIds ? { createOperationAssetIds: operation.assetIds } : {}),
      ...(operation.voiceDraftId ? { createOperationVoiceDraftId: operation.voiceDraftId } : {}),
      ...(operation.propertyId ? { createOperationPropertyId: operation.propertyId } : {}),
    } : {}),
  });
  const change = (next: CreateValues) => {
    if (pendingPropertyId) return;
    setValues(next); createOperation.current = undefined; draft?.change(draftData(next));
  };
  const resolve = (current: RemoteDraft | null | undefined, next: CreateValues, preserveOperation: boolean) => {
    if (!preserveOperation) createOperation.current = undefined;
    const operation = preserveOperation ? createOperation.current : undefined;
    draft?.resolveConflict(current, draftData(next, operation));
    setPendingPropertyId(operation?.propertyId);
    setDraftStatus({ state: 'editing' });
  };
  const propertyRoute = (id: string) => `#properties/${encodeEntityRouteSegment(organisationId ?? '')}/${encodeEntityRouteSegment(id)}/overview`;
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current || !restored || !sourcesLoaded || !organisationId || !draft || draftStatus.state === 'conflict') return;
    submitting.current = true;
    setBusy(true); setFailure(undefined);
    try {
      const input = createInput(values);
      const selectedAssetIds = assets.map(asset => asset.id), selectedVoiceDraftId = voiceDrafts[0]?.id;
      const fingerprint = propertyCreateSubmissionFingerprint(input, selectedAssetIds, selectedVoiceDraftId);
      const savedOperation = createOperation.current;
      let operation: PendingCreateOperation & { readonly input: CreateMarketingPropertyInput; readonly assetIds: readonly string[] };
      if (savedOperation?.input !== undefined && savedOperation.assetIds !== undefined) {
        operation = { ...savedOperation, input: savedOperation.input, assetIds: savedOperation.assetIds };
      } else if (!savedOperation || savedOperation.propertyId === undefined && savedOperation.fingerprint !== fingerprint) {
        operation = {
          fingerprint, key: createMarketingOperationId(), input, assetIds: selectedAssetIds,
          ...(selectedVoiceDraftId ? { voiceDraftId: selectedVoiceDraftId } : {}),
        };
      } else {
        operation = {
          ...savedOperation, input, assetIds: selectedAssetIds,
          ...(savedOperation.voiceDraftId || !selectedVoiceDraftId ? {} : { voiceDraftId: selectedVoiceDraftId }),
        };
      }
      createOperation.current = operation;
      draft.change(draftData(values, operation));
      let snapshot = await draft.flush();
      let propertyId = operation.propertyId;
      if (!propertyId) {
        if (!snapshot || snapshot.dirty) {
          throw new Error('The recovery details could not be synced, so the property was not created. Check your connection and try again.');
        }
        const property = await client.createProperty(operation.input, operation.key);
        propertyId = property.id;
        operation = { ...operation, propertyId };
        createOperation.current = operation;
        setPendingPropertyId(propertyId);
        draft.change(draftData(values, operation));
        snapshot = await draft.flush();
      }
      if (!snapshot || snapshot.dirty) {
        throw new Error('The property was created, but its recovery details could not be synced. Try finishing setup again.');
      }
      if (operation.assetIds.length) await client.attachDraftMaterials(propertyId, operation.assetIds);
      if (operation.voiceDraftId) {
        await client.bindVoiceDraft(operation.voiceDraftId, propertyId);
        await moveVoiceRecording({ organisationId, userId: props.profile.user.id, propertyId, draftId: operation.voiceDraftId });
      }
      await draft.committed(snapshot);
      createOperation.current = undefined;
      setPendingPropertyId(undefined);
      setCreatedId(propertyId);
      props.onNavigate(propertyRoute(propertyId));
    } catch (error) { setFailure(errorText(error)); } finally { submitting.current = false; setBusy(false); }
  };
  const discardRemainingSources = async () => {
    const operation = createOperation.current;
    if (submitting.current || !operation?.propertyId || !draft || !organisationId || draftStatus.state === 'conflict') return;
    submitting.current = true; setBusy(true); setFailure(undefined);
    try {
      const [privateAssets, privateVoiceDrafts] = await Promise.all([
        client.draftMaterials(),
        operation.voiceDraftId ? client.voiceDrafts() : Promise.resolve([] as readonly VoiceDraft[]),
      ]);
      const pendingAssetIds = new Set(operation.assetIds ?? []);
      for (const asset of privateAssets) if (pendingAssetIds.has(asset.id)) await client.deleteDraftMaterial(asset.id);
      if (operation.voiceDraftId && privateVoiceDrafts.some(item => item.id === operation.voiceDraftId)) {
        await client.discardVoiceDraft(operation.voiceDraftId);
      }
      if (operation.voiceDraftId) {
        await removeVoiceRecording(voiceStorageScope(organisationId, props.profile.user.id, null), operation.voiceDraftId);
      }
      const snapshot = draft.snapshot();
      await draft.committed(snapshot);
      createOperation.current = undefined;
      setPendingPropertyId(undefined);
      setConfirmDiscard(false);
      setCreatedId(operation.propertyId);
      props.onNavigate(propertyRoute(operation.propertyId));
    } catch (error) { setFailure(errorText(error)); } finally { submitting.current = false; setBusy(false); }
  };
  if (!organisationId) return <section className="mk-page"><PageHeader title="Add property" /><p className="mk-status mk-status--error" role="alert">Choose an agency before adding a property.</p></section>;
  const voiceScope = voiceStorageScope(organisationId, props.profile.user.id, null);
  const recovering = pendingPropertyId !== undefined, loading = !restored || !sourcesLoaded;
  return <section className="mk-page mk-create-property">
    <PageHeader title="Add property" description="Add the essentials, include any private source material, then create the property." />
    {failure ? <p className="mk-status mk-status--error" role="alert">{failure}</p> : null}
    {restoreFailure || sourceFailure ? <div className="mk-callout mk-callout--warning" role="alert"><strong>Your private draft could not be restored safely.</strong><p>{restoreFailure ?? sourceFailure}</p><button className="mk-button mk-button--secondary" type="button" onClick={() => { setRestored(false); setSourcesLoaded(false); setRestoreFailure(undefined); setSourceFailure(undefined); setLoadAttempt(value => value + 1); }}>Retry private draft</button></div> : loading ? <p role="status" className="mk-status">Restoring your private property draft…</p> : null}
    {createdId ? <button className="mk-button" type="button" onClick={() => { props.onNavigate(propertyRoute(createdId)); }}>Continue to property</button> : <form className="mk-create-property__flow" onSubmit={event => { submit(event).catch(() => undefined); }}>
      <section className="mk-panel mk-copy-grid" aria-labelledby="property-basics-title">
        <div className="mk-section-intro"><span className="mk-step">1</span><div><h2 id="property-basics-title">Property basics</h2><p>Start with the address and how the property will be marketed.</p></div></div>
        <label className="mk-field"><span>Property address</span><input autoComplete="street-address" required value={values.address} disabled={loading || busy || recovering} onChange={event => { change({ ...values, address: event.target.value }); }}/></label>
        <label className="mk-field"><span>Property category</span><select required value={values.category} disabled={loading || busy || recovering} onChange={event => { change({ ...values, category: event.target.value }); }}><option value="residential">Residential</option><option value="commercial">Commercial</option><option value="land">Land</option><option value="development">Development</option><option value="other">Other</option></select></label>
        <label className="mk-field"><span>Listing type</span><select value={values.listingType} disabled={loading || busy || recovering} onChange={event => { change({ ...values, listingType: event.target.value as CreateValues['listingType'] }); }}><option value="sale">For sale</option><option value="letting">To let</option><option value="auction">Auction</option></select></label>
        {recovering ? <div className="mk-callout mk-callout--warning"><strong>The property was created, but its private source material still needs to be linked.</strong><p>Finish the existing property setup before starting another property. If the remaining private sources are no longer needed, discard them and continue to the property.</p></div> : null}
        {draftStatus.state === 'conflict' ? <div className="mk-callout mk-callout--warning"><strong>This form changed on another device.</strong><div className="mk-actions"><button className="mk-button mk-button--secondary" type="button" onClick={() => { resolve(draftStatus.current, values, true); }}>Keep this device</button>{draftStatus.current && !recovering ? <button className="mk-button mk-button--secondary" type="button" onClick={() => { const remote = restoredValues(draftStatus.current?.data ?? {}); setValues(remote); resolve(draftStatus.current, remote, false); }}>Use saved version</button> : null}</div></div> : null}
      </section>
      {recovering || loading ? null : <div className="mk-create-property__sources"><div className="mk-section-intro"><span className="mk-step">2</span><div><h2>Source material</h2><p>Optional files and voice notes stay private until creation.</p></div></div><DraftMaterials client={client} assets={assets} setAssets={setAssets} disabled={busy}/>{props.profile.estateAgents?.voiceEnabled === true ? <DraftVoice client={client} scope={voiceScope} drafts={voiceDrafts} setDrafts={setVoiceDrafts} disabled={busy}/> : null}</div>}
      <div className="mk-create-property__actions"><div><strong>{recovering ? 'Finish setup' : 'Ready to create?'}</strong><p>{recovering ? 'Link or discard the remaining private sources.' : 'You can add more details from the property overview afterwards.'}</p></div><div className="mk-actions"><button className="mk-button mk-button--secondary" type="button" data-office-back data-office-back-keep disabled={busy} onClick={() => { props.onNavigate('#properties'); }}>Cancel</button>{recovering ? <button className="mk-button mk-button--secondary" type="button" disabled={busy || draftStatus.state === 'conflict'} onClick={() => { setConfirmDiscard(true); }}>Discard remaining private sources</button> : null}<button className="mk-button" type="submit" disabled={loading || busy || draftStatus.state === 'conflict'}>{busy ? (recovering ? 'Finishing setup…' : 'Creating property…') : recovering ? 'Finish property setup' : 'Create property'}</button></div></div>
    </form>}
    <ConfirmDialog open={confirmDiscard} title="Discard remaining private sources?" confirmLabel="Discard sources and continue" cancelLabel="Keep sources" destructive busy={busy} onClose={() => { setConfirmDiscard(false); }} onConfirm={() => { discardRemainingSources().catch(() => undefined); }}><p>This permanently removes only the source files and recording that are still private. Sources already linked to the created property are kept.</p></ConfirmDialog>
  </section>;
}

export function CreatePropertyPage(props: FeatureProps) {
  if (!canCreateProperty(props.profile)) return <section className="mk-page"><PageHeader title="Property creation unavailable" /><p className="mk-status mk-status--error" role="alert">Property creation is not enabled for this agency.</p><button className="mk-button mk-button--secondary" type="button" data-office-back onClick={() => { props.onNavigate('#properties'); }}>Back to properties</button></section>;
  return <AuthorisedCreatePropertyPage {...props}/>;
}
