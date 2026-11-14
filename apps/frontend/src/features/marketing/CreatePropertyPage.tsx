import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type SubmitEvent } from 'react';
import type { FeatureProps } from '../../contracts/application.js';
import { canCreateProperty } from '../../contracts/capabilities.js';
import { createDraftController, type DraftStatus, type RemoteDraft } from '../../adapters/private-drafts.js';
import { createMarketingClient, createMarketingOperationId, startVoiceRecording, type AssetKind, type MarketingAsset, type VoiceDraft, type VoiceRecording } from '../../adapters/marketing-client.js';
import { moveVoiceRecording, readVoiceRecording, voiceStorageScope, type StoredVoiceRecording } from '../../adapters/voice-storage.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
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
interface PendingCreateOperation { readonly fingerprint: string; readonly key: string }
const restoredOperation = (value: Readonly<Record<string, unknown>>): PendingCreateOperation | undefined => typeof value['createOperationFingerprint'] === 'string' && typeof value['createOperationKey'] === 'string'
  ? { fingerprint: value['createOperationFingerprint'], key: value['createOperationKey'] } : undefined;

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
  useEffect(() => { queueMicrotask(() => { Promise.all([client.voiceDrafts(), readVoiceRecording(scope)]).then(([remote, local]) => { setDrafts(remote); setRecovery(local); }).catch((error: unknown) => { setFailure(errorText(error)); }); }); }, [client, scope, setDrafts]);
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
  const discard = async (draft: VoiceDraft) => { setBusy(true); try { await client.discardVoiceDraft(draft.id); setDrafts(await client.voiceDrafts()); } catch (error) { setFailure(errorText(error)); } finally { setBusy(false); } };
  return <section className="mk-panel"><div className="mk-panel-heading"><div><h2>Voice note</h2><p>Record or upload privately. The newest saved recording will be attached when the property is created.</p></div><label className="mk-button mk-button--secondary">Upload recording<input className="mk-visually-hidden" type="file" accept=".m4a,.mp4,.mp3,.wav,.webm" disabled={disabled || busy || Boolean(recording)} onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) stage(file).catch(() => undefined); }}/></label></div><div className="mk-actions">{recording ? <button className="mk-button" type="button" disabled={busy} onClick={() => { stop().catch(() => undefined); }}>Stop recording</button> : <button className="mk-button mk-button--secondary" type="button" disabled={disabled || busy} onClick={() => { startVoiceRecording(scope).then(setRecording).catch((error: unknown) => { setFailure(errorText(error)); }); }}>Record voice note</button>}</div>{failure ? <p className="mk-status mk-status--error" role="alert">{failure}</p> : null}{recovery ? <div className="mk-callout mk-callout--warning"><strong>Recording recovery available</strong><p>{recovery.filename} is saved on this device.</p><button className="mk-button mk-button--secondary" type="button" disabled={disabled || busy || Boolean(recording)} onClick={() => { recover().catch(() => undefined); }}>Resume private upload</button></div> : null}{drafts.length ? <ul className="mk-list">{drafts.map((draft, index) => <li key={draft.id}><span><strong>{draft.filename}</strong><small>{index === 0 ? 'Will be attached to the new property' : 'Private recording saved'}</small></span><button className="mk-text-button mk-text-button--danger" type="button" disabled={disabled || busy} onClick={() => { discard(draft).catch(() => undefined); }}>Discard</button></li>)}</ul> : <p className="mk-empty">No private recording saved.</p>}</section>;
}

function AuthorisedCreatePropertyPage(props: FeatureProps) {
  const client = useMemo(() => createMarketingClient(props.client), [props.client]), organisationId = props.profile.organisationId;
  const [values, setValues] = useState<CreateValues>(initialValues), [assets, setAssets] = useState<readonly MarketingAsset[]>([]), [voiceDrafts, setVoiceDrafts] = useState<readonly VoiceDraft[]>([]), [busy, setBusy] = useState(false), [failure, setFailure] = useState<string>(), [createdId, setCreatedId] = useState<string>(), [draftStatus, setDraftStatus] = useState<DraftStatus>({ state: 'empty' });
  const createOperation = useRef<PendingCreateOperation | undefined>(undefined);
  const draft = useMemo(() => organisationId ? createDraftController({ request: (path, options) => props.client.request(path, { ...(options.method ? { method: options.method } : {}), ...(options.headers ? { headers: options.headers } : {}), ...(options.body ? { body: options.body } : {}) }), identity: { userId: props.profile.user.id, organisationId }, id: 'property-create', kind: 'property-create', onStatus: setDraftStatus }) : undefined, [organisationId, props.client, props.profile.user.id]);
  useEffect(() => { if (!draft) return; queueMicrotask(() => { draft.restore().then(snapshot => { if (snapshot) { setValues(restoredValues(snapshot.data)); createOperation.current = restoredOperation(snapshot.data); } }).catch((error: unknown) => { setFailure(errorText(error)); }); }); return () => { draft.dispose(); }; }, [draft]);
  useEffect(() => { queueMicrotask(() => { client.draftMaterials().then(setAssets).catch((error: unknown) => { setFailure(errorText(error)); }); }); }, [client]);
  const draftData = (value: CreateValues): Record<string, unknown> => ({ address: value.address, category: value.category, listingType: value.listingType });
  const change = (next: CreateValues) => { setValues(next); createOperation.current = undefined; draft?.change(draftData(next)); };
  const resolve = (current: RemoteDraft | null | undefined, next: CreateValues, preserveOperation: boolean) => {
    if (!preserveOperation) createOperation.current = undefined;
    const operation = preserveOperation ? createOperation.current : undefined;
    draft?.resolveConflict(current, operation ? { ...draftData(next), createOperationFingerprint: operation.fingerprint, createOperationKey: operation.key } : draftData(next));
    setDraftStatus({ state: 'editing' });
  };
  const propertyRoute = (id: string) => `#properties/${encodeEntityRouteSegment(organisationId ?? '')}/${encodeEntityRouteSegment(id)}/overview`;
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!organisationId || !draft || draftStatus.state === 'conflict') return;
    setBusy(true); setFailure(undefined);
    try {
      const input = { address: values.address, category: values.category || null, marketingType: values.listingType === 'letting' ? 'letting' as const : 'sale' as const, isAuction: values.listingType === 'auction' };
      const fingerprint = propertyCreateSubmissionFingerprint(input, assets.map(asset => asset.id), voiceDrafts[0]?.id);
      if (createOperation.current?.fingerprint !== fingerprint) createOperation.current = { fingerprint, key: createMarketingOperationId() };
      const operation = createOperation.current;
      draft.change({ ...draftData(values), createOperationFingerprint: operation.fingerprint, createOperationKey: operation.key });
      const snapshot = await draft.flush();
      const property = await client.createProperty(input, operation.key);
      createOperation.current = undefined;
      setCreatedId(property.id); await draft.committed(snapshot);
      const attachmentFailures: string[] = [];
      if (assets.length) await client.attachDraftMaterials(property.id, assets.map(asset => asset.id)).catch(() => { attachmentFailures.push('The private source files remain available to attach later.'); });
      const voice = voiceDrafts[0];
      if (voice) await Promise.all([client.bindVoiceDraft(voice.id, property.id), moveVoiceRecording({ organisationId, userId: props.profile.user.id, propertyId: property.id, draftId: voice.id })]).catch(() => { attachmentFailures.push('The private recording remains available to recover later.'); });
      if (attachmentFailures.length) { setFailure(`Property created. ${attachmentFailures.join(' ')}`); return; }
      props.onNavigate(propertyRoute(property.id));
    } catch (error) { setFailure(errorText(error)); } finally { setBusy(false); }
  };
  if (!organisationId) return <section className="mk-page"><PageHeader title="Add property" /><p className="mk-status mk-status--error" role="alert">Choose an agency before adding a property.</p></section>;
  const voiceScope = voiceStorageScope(organisationId, props.profile.user.id, null);
  return <section className="mk-page"><PageHeader title="Add property" description="Start with the address and listing type. Source material remains private until creation." />{failure ? <p className="mk-status mk-status--error" role="alert">{failure}</p> : null}{createdId ? <button className="mk-button" type="button" onClick={() => { props.onNavigate(propertyRoute(createdId)); }}>Continue to property</button> : <><form className="mk-panel mk-copy-grid" onSubmit={event => { submit(event).catch(() => undefined); }}><label className="mk-field"><span>Property address</span><input autoComplete="street-address" required value={values.address} disabled={busy} onChange={event => { change({ ...values, address: event.target.value }); }}/></label><label className="mk-field"><span>Property category</span><select required value={values.category} disabled={busy} onChange={event => { change({ ...values, category: event.target.value }); }}><option value="residential">Residential</option><option value="commercial">Commercial</option><option value="land">Land</option><option value="development">Development</option><option value="other">Other</option></select></label><label className="mk-field"><span>Listing type</span><select value={values.listingType} disabled={busy} onChange={event => { change({ ...values, listingType: event.target.value as CreateValues['listingType'] }); }}><option value="sale">For sale</option><option value="letting">To let</option><option value="auction">Auction</option></select></label>{draftStatus.state === 'conflict' ? <div className="mk-callout mk-callout--warning"><strong>This form changed on another device.</strong><div className="mk-actions"><button className="mk-button mk-button--secondary" type="button" onClick={() => { resolve(draftStatus.current, values, true); }}>Keep this device</button>{draftStatus.current ? <button className="mk-button mk-button--secondary" type="button" onClick={() => { const remote = restoredValues(draftStatus.current?.data ?? {}); setValues(remote); resolve(draftStatus.current, remote, false); }}>Use saved version</button> : null}</div></div> : null}<div className="mk-actions"><button className="mk-button mk-button--secondary" type="button" disabled={busy} onClick={() => { props.onNavigate('#properties'); }}>Cancel</button><button className="mk-button" type="submit" disabled={busy || draftStatus.state === 'conflict'}>{busy ? 'Creating property…' : 'Create property'}</button></div></form><DraftMaterials client={client} assets={assets} setAssets={setAssets} disabled={busy}/>{props.profile.estateAgents?.voiceEnabled === true ? <DraftVoice client={client} scope={voiceScope} drafts={voiceDrafts} setDrafts={setVoiceDrafts} disabled={busy}/> : null}</>}</section>;
}

export function CreatePropertyPage(props: FeatureProps) {
  if (!canCreateProperty(props.profile)) return <section className="mk-page"><PageHeader title="Property creation unavailable" /><p className="mk-status mk-status--error" role="alert">Property creation is not enabled for this agency.</p><button className="mk-button mk-button--secondary" type="button" onClick={() => { props.onNavigate('#properties'); }}>Back to properties</button></section>;
  return <AuthorisedCreatePropertyPage {...props}/>;
}
