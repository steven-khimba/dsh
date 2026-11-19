import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { FeatureProps } from '../../contracts/application.js';
import {
  createMarketingClient,
  createMarketingOperationId,
  safeMarketingUrl,
  type EstateCampaign,
  type EstateJob,
  type MarketingAsset,
  type PropertyMarketingDetail,
  type SocialVideoDuration,
  type SocialVideoFraming,
  type SocialVideoOptions,
  type SocialVideoPlan,
  type SocialVideoScene,
  type VideoJobStage,
} from '../../adapters/marketing-client.js';
import { Dialog } from '../../shared/Dialog.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
import { isActiveJob, marketingGenerationPrerequisite } from './model.js';
import './marketing.css';

const message = (error: unknown): string => error instanceof Error ? error.message : 'The social video action failed.';
const formatBytes = (bytes: number): string => bytes < 1024 * 1024 ? `${String(Math.max(1, Math.round(bytes / 1024)))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const stageLabel: Readonly<Record<VideoJobStage, string>> = {
  queued: 'Queued', preparing: 'Preparing photographs', planning: 'Planning the video', narration: 'Recording narration',
  rendering: 'Rendering', uploading: 'Uploading outputs', validating: 'Validating', ready: 'Ready',
};

type VideoDurationKey = '30' | '60';
type DurationSceneValues<T> = Readonly<Record<VideoDurationKey, Readonly<Record<string, T>>>>;

interface VideoEditorState {
  readonly durations: ReadonlySet<SocialVideoDuration>;
  readonly musicId: string;
  readonly narrationEnabled: boolean;
  readonly voiceId: string;
  readonly photoIds: readonly string[];
  readonly captions: DurationSceneValues<string>;
  readonly framings: DurationSceneValues<SocialVideoFraming>;
  readonly scripts: Readonly<Record<string, string>>;
}

function editorFromCampaign(campaign: EstateCampaign | undefined, options: SocialVideoOptions | undefined, photoIds: readonly string[]): VideoEditorState {
  const video = campaign?.video;
  const captions: Record<VideoDurationKey, Record<string, string>> = { '30': {}, '60': {} };
  const framings: Record<VideoDurationKey, Record<string, SocialVideoFraming>> = { '30': {}, '60': {} };
  const scripts: Record<string, string> = {};
  for (const key of ['30', '60'] as const) {
    const plan = video?.videos[key];
    if (!plan) continue;
    scripts[key] = plan.script.map(sentence => sentence.text).join('\n');
    for (const scene of plan.scenes) {
      captions[key][scene.assetId] = scene.caption.lines.join(' ');
      framings[key][scene.assetId] = scene.framing;
    }
  }
  return {
    durations: new Set(video?.durations ?? options?.defaultDurations ?? [30, 60]),
    musicId: video?.music.id ?? options?.music?.[0]?.id ?? '',
    narrationEnabled: video?.narration.enabled ?? true,
    voiceId: video?.narration.voiceId ?? options?.voices?.[0]?.id ?? '',
    photoIds: campaign?.assetIds.length ? campaign.assetIds : photoIds,
    captions, framings, scripts,
  };
}

function editorMatchesCampaign(campaign: EstateCampaign, editor: VideoEditorState): boolean {
  const video = campaign.video;
  if (!video) return false;
  if (video.music.id !== editor.musicId) return false;
  if (video.narration.enabled !== editor.narrationEnabled) return false;
  if (video.narration.enabled && video.narration.voiceId !== editor.voiceId) return false;
  if (editor.durations.size !== video.durations.length || video.durations.some(duration => !editor.durations.has(duration))) return false;
  if (editor.photoIds.length !== campaign.assetIds.length || campaign.assetIds.some(id => !editor.photoIds.includes(id))) return false;
  for (const key of ['30', '60'] as const) {
    const plan = video.videos[key];
    if (!plan) continue;
    if ((editor.scripts[key] ?? '') !== plan.script.map(sentence => sentence.text).join('\n')) return false;
    for (const scene of plan.scenes) {
      if ((editor.captions[key][scene.assetId] ?? '') !== scene.caption.lines.join(' ')) return false;
      if ((editor.framings[key][scene.assetId] ?? 'fill') !== scene.framing) return false;
    }
  }
  return true;
}

function plansFromEditor(campaign: EstateCampaign, editor: VideoEditorState): Readonly<Record<'30' | '60', SocialVideoPlan | undefined>> {
  const videos: Record<'30' | '60', SocialVideoPlan | undefined> = { '30': undefined, '60': undefined };
  for (const key of ['30', '60'] as const) {
    const plan = campaign.video?.videos[key];
    if (!plan) continue;
    const scenes: SocialVideoScene[] = plan.scenes.map(scene => ({
      assetId: scene.assetId,
      framing: editor.framings[key][scene.assetId] ?? scene.framing,
      focus: scene.focus,
      caption: { lines: (editor.captions[key][scene.assetId] ?? scene.caption.lines.join(' ')).split(/\n/).map(line => line.trim()).filter(Boolean).slice(0, 2) },
    }));
    const script = (editor.scripts[key] ?? '').split(/\n/).map(line => line.trim()).filter(Boolean)
      .map(line => ({ text: line, factKeys: plan.script.find(sentence => sentence.text === line)?.factKeys ?? [] }));
    videos[key] = { scenes, script };
  }
  return videos;
}

function Status({ children, error = false }: { readonly children?: ReactNode; readonly error?: boolean }) {
  if (!children) return null;
  return <p className={`mk-status${error ? ' mk-status--error' : ''}`} role={error ? 'alert' : 'status'}>{children}</p>;
}

function ProgressPanel({ job }: { readonly job: EstateJob | null | undefined }) {
  if (!job) return null;
  const stage = job.progress?.stage ?? (job.status === 'succeeded' ? 'ready' : 'queued');
  return <div className={`mk-job mk-job--${job.status}`} aria-live="polite"><span className="mk-job__dot" aria-hidden="true"/><div><strong>Social video</strong><p>{job.status === 'failed' ? job.error ?? 'The generation failed.' : isActiveJob(job.status) ? `${stageLabel[stage]}…` : job.status === 'succeeded' ? 'Complete.' : 'Cancelled.'}</p>{isActiveJob(job.status) ? <progress aria-label="Generation progress" value={Math.max(1, ['queued', 'preparing', 'planning', 'narration', 'rendering', 'uploading', 'validating', 'ready'].indexOf(stage))} max={8}/> : null}</div></div>;
}

function VideoResults({ campaign }: { readonly campaign: EstateCampaign }) {
  const videos = campaign.files.filter(file => file.kind === 'video');
  const covers = new Map(campaign.files.filter(file => file.kind === 'video-cover').map(file => [file.contentType === 'image/jpeg' ? file.filename.replace('-cover.jpg', '') : '', file]));
  const [selectedVideoId, setSelectedVideoId] = useState(videos[0]?.id);
  const selected = videos.find(file => file.id === selectedVideoId) ?? videos[0];
  if (!videos.length && campaign.status !== 'failed') return null;
  if (!selected) return null;
  const src = safeMarketingUrl(selected.previewUrl), poster = safeMarketingUrl(covers.get(selected.filename.replace('.mp4', ''))?.previewUrl);
  return <div className="mk-video-results"><div className="mk-media-toolbar"><strong>{selected.filename}</strong><span>{formatBytes(selected.bytes)}</span></div><figure className="mk-video-result">{src ? <video controls playsInline preload="metadata" {...(poster ? { poster } : {})} src={src}/> : null}</figure>{videos.length > 1 ? <div className="mk-video-variants" aria-label="Video versions">{videos.map(file => <button key={file.id} type="button" aria-pressed={file.id === selected.id} onClick={() => { setSelectedVideoId(file.id); }}>{file.filename.replace('.mp4', '').replaceAll('-', ' ')}</button>)}</div> : null}</div>;
}

export default function SocialVideoSection(props: FeatureProps & { readonly detail: PropertyMarketingDetail; readonly brandActive: boolean; readonly onNavigate: (hash: string) => void }) {
  const client = useMemo(() => createMarketingClient(props.client), [props.client]);
  const property = props.detail.property;
  const photos = useMemo(() => props.detail.assets.filter((asset): asset is MarketingAsset & { readonly id: string } => asset.kind === 'photo'), [props.detail.assets]);
  const photoIds = useMemo(() => photos.map(photo => photo.id), [photos]);
  const [options, setOptions] = useState<SocialVideoOptions>({ enabled: false });
  const [campaigns, setCampaigns] = useState<readonly EstateCampaign[]>([]);
  const [page, setPage] = useState<{ hasMore: boolean; nextCursor: number | null }>({ hasMore: false, nextCursor: null });
  const [jobs, setJobs] = useState<readonly EstateJob[]>([]);
  const [editor, setEditor] = useState<VideoEditorState>(() => ({ durations: new Set([30, 60]), musicId: '', narrationEnabled: true, voiceId: '', photoIds: [], captions: { '30': {}, '60': {} }, framings: { '30': {}, '60': {} }, scripts: {} }));
  const [showEditor, setShowEditor] = useState(false);
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState<string>(), [confirmApproval, setConfirmApproval] = useState(false);
  const generation = useRef(0);
  const optionsCache = useRef<{ readonly client: typeof client; readonly value: SocialVideoOptions } | undefined>(undefined);
  const editorTouched = useRef(false);
  const latest = campaigns[0];
  const activeJob = jobs.find(job => job.type === 'campaign_render' && (!latest || job.targetId === latest.id) && isActiveJob(job.status));

  const load = useCallback(async () => {
    if (!property.id) return;
    const current = ++generation.current;
    try {
      const cache = optionsCache.current;
      const cachedOptions = cache && cache.client === client ? cache.value : undefined;
      const [value, opts] = await Promise.all([
        client.property(property.id, undefined, undefined, { campaignFamily: 'social_video' }),
        cachedOptions ? Promise.resolve(cachedOptions) : client.socialVideoOptions(),
      ]);
      if (current === generation.current) {
        optionsCache.current = { client, value: opts };
        setCampaigns(value.campaigns.filter(campaign => campaign.family === 'social_video'));
        setPage(value.campaignPage);
        setJobs(value.jobs);
        setOptions(opts);
        if (!editorTouched.current) setEditor(editorFromCampaign(value.campaigns.find(campaign => campaign.family === 'social_video'), opts, photoIds));
      }
    } catch (error) {
      if (current === generation.current) setFailure(message(error));
    }
  }, [client, property.id, photoIds]);

  useEffect(() => { queueMicrotask(() => { load().catch(() => undefined); }); }, [load]);
  // Poll while a video generation is active; progress survives refreshes because
  // it is read from the job route, not local state.
  useEffect(() => {
    if (!activeJob) return;
    const timer = setTimeout(() => { load().catch(() => undefined); }, 2_000);
    return () => { clearTimeout(timer); };
  }, [activeJob, load]);

  const editorBusy = busy || Boolean(activeJob) || latest?.status === 'generating';
  const editorDirty = latest?.video ? !editorMatchesCampaign(latest, editor) : false;

  const generate = async () => {
    setBusy(true); setFailure(undefined);
    const input = {
      durations: [...editor.durations].sort((left, right) => left - right),
      musicId: editor.musicId,
      narration: { enabled: editor.narrationEnabled, ...(editor.narrationEnabled ? { voiceId: editor.voiceId } : {}) },
      ...(editor.photoIds.length && editor.photoIds.length !== photoIds.length ? { assetIds: editor.photoIds } : {}),
    };
    try {
      const result = await client.createSocialVideo(property.id, property.revision, input, createMarketingOperationId());
      setCampaigns(current => [result.campaign, ...current.filter(campaign => campaign.id !== result.campaign.id)]);
      setJobs(current => [result.job, ...current.filter(job => job.id !== result.job.id)]);
      editorTouched.current = false;
      setShowEditor(false);
    } catch (error) { setFailure(message(error)); } finally { setBusy(false); }
  };
  const saveEdits = async () => {
    if (!latest?.video) return;
    setBusy(true); setFailure(undefined);
    const edit = {
      musicId: editor.musicId,
      narration: { enabled: editor.narrationEnabled, ...(editor.narrationEnabled ? { voiceId: editor.voiceId } : {}) },
      videos: plansFromEditor(latest, editor),
    };
    try {
      const result = await client.updateSocialVideo(latest.id, latest.revision, edit, createMarketingOperationId());
      setCampaigns(current => [result.campaign, ...current.filter(campaign => campaign.id !== result.campaign.id)]);
      setJobs(current => [result.job, ...current.filter(job => job.id !== result.job.id)]);
      editorTouched.current = false;
      setShowEditor(false);
    } catch (error) { setFailure(message(error)); } finally { setBusy(false); }
  };
  const approve = async () => {
    if (!latest) return;
    setBusy(true); setFailure(undefined);
    try { await client.approveCampaign(latest.id, latest.revision); setConfirmApproval(false); await load(); }
    catch (error) { setFailure(message(error)); } finally { setBusy(false); }
  };
  const loadOlder = async () => {
    if (page.nextCursor === null) return;
    setBusy(true); setFailure(undefined);
    try {
      const value = await client.property(property.id, page.nextCursor, undefined, { campaignFamily: 'social_video' });
      setCampaigns(current => [...current, ...value.campaigns.filter(campaign => !current.some(existing => existing.id === campaign.id))]);
      setPage(value.campaignPage);
    } catch (error) { setFailure(message(error)); } finally { setBusy(false); }
  };
  const toggleDuration = (duration: SocialVideoDuration) => { setEditor(current => {
    editorTouched.current = true;
    const next = new Set(current.durations);
    if (next.has(duration)) next.delete(duration); else next.add(duration);
    return next.size ? { ...current, durations: next } : current;
  }); };
  const togglePhoto = (id: string) => { editorTouched.current = true; setEditor(current => ({ ...current, photoIds: current.photoIds.includes(id) ? current.photoIds.filter(photo => photo !== id) : [...current.photoIds, id] })); };

  if (!options.enabled) {
    return <section className="mk-panel"><div className="mk-panel-heading"><div><h2>Social video</h2><p>Short vertical videos with curated music and optional narration are not enabled for this agency yet.</p></div></div></section>;
  }
  const photosTooFew = editor.photoIds.length < 3;
  const narrationUnavailable = editor.narrationEnabled && !options.narrationConfigured;
  const prerequisite = marketingGenerationPrerequisite(property.factsStatus, props.brandActive);
  const musicTracks = options.music ?? [];
  const photoName = (id: string): string => photos.find(photo => photo.id === id)?.filename ?? id;

  return <div className="mk-stack">
    <section className="mk-panel"><div className="mk-panel-heading"><div><h2>Social video</h2><p>Generate 30- or 60-second vertical videos from the property photographs, with curated music and optional narration.</p></div>{latest ? <span className={`mk-badge mk-badge--${latest.status === 'approved' ? 'good' : 'neutral'}`}>Version {String(latest.version)}</span> : null}</div>
      <Status error>{failure}</Status>
      <ProgressPanel job={activeJob}/>
      {!musicTracks.length ? <div className="mk-callout mk-callout--warning"><strong>No music is configured</strong><p>Curated licensed tracks must be deployed before videos can be generated.</p></div>
        : prerequisite ? null
        : photos.length < 3 ? <div className="mk-callout mk-callout--warning"><strong>At least three photographs</strong><p>Add usable property photographs first.</p></div>
        : <div className="mk-video-form">
          <fieldset className="mk-field"><legend>Durations</legend><div className="mk-actions">{([30, 60] as const).map(duration => <label key={duration} className="mk-check"><input type="checkbox" checked={editor.durations.has(duration)} disabled={editorBusy} onChange={() => { toggleDuration(duration); }}/><span>{String(duration)} seconds</span></label>)}</div></fieldset>
          <label className="mk-field mk-field--short"><span>Music</span><select value={editor.musicId} disabled={editorBusy} onChange={event => { editorTouched.current = true; setEditor(current => ({ ...current, musicId: event.target.value })); }}>
            {musicTracks.map(track => <option key={track.id} value={track.id}>{track.name} · {track.mood}</option>)}
          </select>{editor.musicId ? (() => { const sample = client.musicSampleUrl(editor.musicId); return sample ? <audio className="mk-video-sample" controls preload="none" src={sample}/> : null; })() : null}</label>
          <div className="mk-field mk-field--short"><span>Narration</span><div className="mk-actions">
            <label className="mk-check"><input type="checkbox" checked={editor.narrationEnabled} disabled={editorBusy} onChange={event => { editorTouched.current = true; setEditor(current => ({ ...current, narrationEnabled: event.target.checked })); }}/><span>AI narration</span></label>
            {editor.narrationEnabled ? <select aria-label="Narration voice" value={editor.voiceId} disabled={editorBusy || !options.narrationConfigured} onChange={event => { editorTouched.current = true; setEditor(current => ({ ...current, voiceId: event.target.value })); }}>
              {(options.voices ?? []).map(voice => <option key={voice.id} value={voice.id}>{voice.name} · {voice.accent}</option>)}
            </select> : null}
          </div></div>
          <details className="mk-video-photos" open={!latest}><summary>Photographs ({String(editor.photoIds.length)} selected)</summary>
            <ul className="mk-list mk-list--checks">{photos.map(photo => <li key={photo.id}><label className="mk-check mk-check--wide"><input type="checkbox" checked={editor.photoIds.includes(photo.id)} disabled={editorBusy} onChange={() => { togglePhoto(photo.id); }}/><span><strong>{photo.filename}</strong><small>{formatBytes(photo.bytes)}</small></span></label></li>)}</ul>
          </details>
          <div className="mk-actions">
            <button className="mk-button" type="button" disabled={editorBusy || photosTooFew || !editor.musicId || narrationUnavailable} onClick={() => { generate().catch(() => undefined); }}>
              {latest && latest.video ? 'Generate a new version' : 'Generate social video'}
            </button>
            {latest?.video ? <button className="mk-button mk-button--secondary" type="button" disabled={editorBusy || latest.status === 'generating'} onClick={() => { setShowEditor(current => !current); }} aria-expanded={showEditor}>{showEditor ? 'Close editor' : 'Edit and regenerate'}</button> : null}
          </div>
          {photosTooFew ? <Status error>Select at least three photographs.</Status> : null}
        </div>}
      {latest?.issues.length ? <div className="mk-callout"><strong>Generation checks</strong><ul>{latest.issues.map((issue, index) => <li key={String(index)}>{issue.blocking ? 'Blocking: ' : ''}{issue.message}</li>)}</ul></div> : null}
      {latest ? <VideoResults campaign={latest}/> : null}
      {latest?.status === 'approved' ? <VideoDownloads campaign={latest}/> : null}
      {latest?.video && showEditor ? <div className="mk-video-editor">
        <h3>Edit version {String(latest.version)}</h3>
        <p className="mk-hint">Changes create a new version. Narration scripts may only use facts already supported by the confirmed details.</p>
        {[...latest.video.durations].sort((left, right) => left - right).map(duration => {
          const key = String(duration) as '30' | '60';
          const plan = latest.video?.videos[key];
          if (!plan) return null;
          return <div key={key} className="mk-video-editor-duration"><h4>{String(duration)} seconds</h4>
            <ol className="mk-video-scenes">{plan.scenes.map((scene, index) => <li key={scene.assetId}>
              <strong>{photoName(scene.assetId)}</strong>
              <label className="mk-field"><span>Caption</span><input value={editor.captions[key][scene.assetId] ?? ''} disabled={editorBusy} onChange={event => { editorTouched.current = true; setEditor(current => ({ ...current, captions: { ...current.captions, [key]: { ...current.captions[key], [scene.assetId]: event.target.value } } })); }}/></label>
              <label className="mk-field mk-field--short"><span>Framing</span><select value={editor.framings[key][scene.assetId] ?? 'fill'} disabled={editorBusy} onChange={event => { editorTouched.current = true; setEditor(current => ({ ...current, framings: { ...current.framings, [key]: { ...current.framings[key], [scene.assetId]: event.target.value as SocialVideoFraming } } })); }}>
                <option value="fill">Fill</option><option value="fit">Fit</option>
              </select></label>
              <small>Scene {String(index + 1)}</small>
            </li>)}</ol>
            {latest.video.narration.enabled ? <label className="mk-field"><span>Narration script · one sentence per line</span><textarea rows={5} value={editor.scripts[key] ?? ''} disabled={editorBusy} onChange={event => { editorTouched.current = true; setEditor(current => ({ ...current, scripts: { ...current.scripts, [key]: event.target.value } })); }}/></label> : null}
          </div>;
        })}
        <div className="mk-actions"><button className="mk-button" type="button" disabled={editorBusy} onClick={() => { saveEdits().catch(() => undefined); }}>Save changes and regenerate</button></div>
      </div> : null}
      {latest?.approvalEligible || latest?.status === 'approved' ? <div className="mk-actions">
        {latest.status === 'approved'
          ? <span className="mk-badge mk-badge--good">Approved</span>
          : <button className="mk-button" type="button" disabled={editorBusy || editorDirty} onClick={() => { setConfirmApproval(true); }}>Approve social video</button>}
      </div> : latest?.status === 'generating' ? <Status>Approval becomes available when the complete set finishes rendering.</Status> : null}
      <Dialog open={confirmApproval && latest !== undefined} title={`Approve video version ${String(latest?.version ?? '')}?`} role="alertdialog" busy={busy} onClose={() => { setConfirmApproval(false); }}>
        <div className="dialog-copy"><p>The full set of requested durations is approved together. Later edits create a new version.</p></div>
        <div className="actions"><button className="secondary" type="button" disabled={busy} onClick={() => { setConfirmApproval(false); }}>Continue review</button><button type="button" disabled={editorBusy || editorDirty || !latest?.approvalEligible} onClick={() => { approve().catch(() => undefined); }}>Approve videos</button></div>
      </Dialog>
    </section>
    {campaigns.length > 1 ? <section className="mk-panel"><h2>Video version history</h2><ol className="mk-timeline">{campaigns.map(campaign => <li key={campaign.id}><span>Version {String(campaign.version)}</span><strong>{campaign.status}</strong>{campaign.status === 'approved' ? <VideoDownloads campaign={campaign}/> : campaign.status === 'ready' ? <GhostIconButton icon="refresh" label={`Regenerate from version ${String(campaign.version)}`} onClick={() => { editorTouched.current = true; setEditor(editorFromCampaign(campaign, options, photoIds)); setShowEditor(true); }}/> : null}</li>)}</ol>{page.hasMore ? <button className="mk-button mk-button--secondary" type="button" disabled={busy} onClick={() => { loadOlder().catch(() => undefined); }}>Load older versions</button> : null}</section> : null}
  </div>;
}

function VideoDownloads({ campaign }: { readonly campaign: EstateCampaign }) {
  const files = campaign.files.filter(file => (file.kind === 'video' || file.kind === 'video-cover') && safeMarketingUrl(file.downloadUrl));
  if (!files.length) return null;
  return <ul className="mk-downloads">{files.map(file => <li key={file.id}><a href={safeMarketingUrl(file.downloadUrl)} download>{file.filename}</a><span>{formatBytes(file.bytes)}</span></li>)}</ul>;
}
