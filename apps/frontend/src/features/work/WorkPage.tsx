import { useEffect, useMemo, useRef, useState } from 'react';
import type { FeatureProps } from '../../contracts/application.js';
import { createWorkspaceClient, type WorkspaceFile, type WorkspaceSummary } from '../../adapters/workspace-client.js';
import { ConfirmDialog } from '../../shared/Dialog.js';
import { PageHeader } from '../../shared/PageHeader.js';
import { errorMessage } from '../../shared/Status.js';
import { OfficeRequestError } from '../../adapters/office-client.js';
import { usePanelActive } from '../../adapters/panel-activity.js';
import { isPreviewableDocument, openDocumentPreview } from '../../shared/document-preview.js';
import { GhostIconButton, GhostIconLink } from '../../shared/GhostIconButton.js';
import './work.css';

const starters = [
  ['Create a document', 'Draft a polished document. Ask me what it is for and who will read it before writing.'],
  ['Analyse a spreadsheet', 'Help me analyse a spreadsheet. Ask me to add the file and what decision I need to make.'],
  ['Research a topic', 'Research a topic using current web sources and give me a concise, cited briefing. Ask what I need to decide.'],
  ['Summarise a file', 'Summarise a file for me. Ask me to add it and what level of detail I need.'],
] as const;
const sourceExtensions = new Set(['py', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'json', 'yaml', 'yml', 'toml', 'sh', 'bash']);
export function isDeliverable(file: WorkspaceFile): boolean { return file.kind === 'generated' && !sourceExtensions.has(file.filename.split('.').at(-1)?.toLowerCase() ?? ''); }

export function WorkPage(props: FeatureProps & { readonly filesOnly?: boolean }) {
  const panelActive = usePanelActive();
  const service = useMemo(() => createWorkspaceClient(props.client), [props.client]);
  const [workspace, setWorkspace] = useState<WorkspaceSummary>();
  const [loadFailure, setLoadFailure] = useState<string>();
  const [actionFailure, setActionFailure] = useState<string>();
  const failure = actionFailure ?? loadFailure;
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [remove, setRemove] = useState<WorkspaceFile>();
  const lastRefreshAt = useRef(0);
  const wasPanelActive = useRef(panelActive);
  const busyRef = useRef(busy);
  useEffect(() => { busyRef.current = busy; }, [busy]);
  useEffect(() => {
    if (busyRef.current || remove) return;
    if (document.visibilityState !== 'visible') return;
    lastRefreshAt.current = Date.now();
    const abort = new AbortController();
    service.load(abort.signal).then(value => { if (!abort.signal.aborted) { setWorkspace(value); setLoadFailure(undefined); } })
        .catch((error: unknown) => {
          if (abort.signal.aborted) return;
          if (error instanceof OfficeRequestError && [401, 403, 409].includes(error.status)) setWorkspace(undefined);
          setLoadFailure(errorMessage(error));
        });
    return () => { abort.abort(); };
  }, [service, revision, remove]);
  useEffect(() => {
    if (!panelActive || busy || remove) return;
    const refresh = () => { if (document.visibilityState === 'visible') setRevision(value => value + 1); };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    const timer = setInterval(refresh, 15_000);
    return () => { window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); clearInterval(timer); };
  }, [panelActive, busy, remove]);
  useEffect(() => {
    if (panelActive && !wasPanelActive.current
      && (lastRefreshAt.current === 0 || Date.now() - lastRefreshAt.current >= 15_000)) {
      setRevision(value => value + 1);
    }
    wasPanelActive.current = panelActive;
  }, [panelActive]);
  const action = (operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setActionFailure(undefined);
    operation().then(() => { setRemove(undefined); setRevision(value => value + 1); })
      .catch((error: unknown) => { setActionFailure(errorMessage(error)); }).finally(() => { setBusy(false); });
  };
  const files = workspace?.files ?? [];
  const preview = (file: WorkspaceFile) => { openDocumentPreview({ source: { owner: 'workspace-file', artifactId: file.id, artifactVersion: file.version, bytes: file.bytes }, filename: file.filename, downloadUrl: `/api/files/${encodeURIComponent(file.id)}` }); };
  const renderFiles = (items: readonly WorkspaceFile[], allowDelete = false, emptyMessage = 'Files you create will appear here.') => items.length ? <ul className="work-list file-list">{items.map(file => <li key={file.id}>
    <strong>{file.filename}</strong><span>{Math.max(1, Math.round(file.bytes / 1024))} KB · {new Date(file.createdAt).toLocaleDateString('en-IE')}</span>
    <div className="file-row-actions" role="group" aria-label={`Actions for ${file.filename}`}>{isPreviewableDocument('', file.filename) ? <GhostIconButton icon="right" label={`Preview ${file.filename}`} onClick={() => { preview(file); }} /> : null}<GhostIconLink icon="down" label={`Download ${file.filename}`} href={`/api/files/${encodeURIComponent(file.id)}`} download />{allowDelete ? <GhostIconButton className="danger-text" icon="remove" label={`Delete ${file.filename}`} disabled={busy} onClick={() => { setRemove(file); }} /> : null}</div>
  </li>)}</ul> : <p className="muted files-empty">{emptyMessage}</p>;
  const runtime = workspace?.running ? { label: 'Working', stoppable: true } : workspace?.runtime === 'starting' || workspace?.runtime === 'scheduling' ? { label: 'Starting', stoppable: false } : undefined;
  return <>
    <PageHeader
      title={props.filesOnly ? 'All files' : 'What would you like to get done?'}
      description={props.filesOnly ? 'Finished work and source files in your private workspace.' : 'Create useful work from your files, connected sources and the web.'}
      actions={props.filesOnly ? <div className="actions"><button type="button" className="secondary" onClick={() => { props.onNavigate(props.profile.agencyExperience ? '#today' : '#work'); }}>Back to {props.profile.agencyExperience ? 'Today' : 'Work'}</button><label className="button secondary">Upload file<input className="visually-hidden" type="file" disabled={busy} onChange={event => { const file = event.target.files?.[0]; if (file) action(() => service.upload(file)); event.target.value = ''; }} /></label></div>
        : <div className="work-header-actions">{runtime ? <div className="work-runtime" role="status"><span>{runtime.label}</span>{runtime.stoppable ? <button type="button" className="text-button" disabled={busy} onClick={() => { action(() => service.stop()); }}>Stop task</button> : null}</div> : null}<button type="button" disabled={!props.profile.modelConfigured || busy} onClick={() => { action(() => props.onLaunch({ intent: 'new' })); }}>New task</button></div>}
    />
    {failure ? <p role="alert" className="error-panel">{failure} {!actionFailure ? <button type="button" className="text-button" onClick={() => { setRevision(value => value + 1); }}>Try again</button> : null}</p> : null}
    {!workspace && !failure ? <p role="status">Loading your saved work…</p> : null}
    {!props.filesOnly ? <>
      <section className="panel work-starters"><h2>Start with a task</h2><div className="starter-grid">{starters.map(([label, prompt]) => <button key={label} type="button" className="secondary" disabled={!props.profile.modelConfigured || busy} onClick={() => { action(() => props.onLaunch({ intent: 'new', prompt })); }}>{label}<span aria-hidden="true">→</span></button>)}</div></section>
      <section className="panel"><h2>Recent conversations</h2>{workspace?.conversations.length ? <ul className="work-list">{[...workspace.conversations].sort((a, b) => b.createdAt - a.createdAt).slice(0, 5).map(chat => <li key={chat.id}><button type="button" className="text-button row-button" disabled={!props.profile.modelConfigured || busy} onClick={() => { action(() => props.onLaunch({ sessionId: chat.id })); }}><strong>{chat.title}</strong><span>{new Date(chat.createdAt).toLocaleDateString('en-IE')}</span></button></li>)}</ul> : <p className="muted">Your recent conversations will appear here.</p>}</section>
    </> : null}
    <section className="panel files-section"><div className="section-heading"><h2>Finished work</h2>{!props.filesOnly ? <button type="button" className="text-button" onClick={() => { props.onNavigate('#work/files'); }}>View all files</button> : null}</div>{renderFiles(files.filter(isDeliverable).slice(0, props.filesOnly ? undefined : 4), props.filesOnly)}</section>
    {props.filesOnly ? <section className="panel files-section"><h2>Source and supporting files</h2>{renderFiles(files.filter(file => !isDeliverable(file)), true, 'Uploaded source and supporting files will appear here.')}</section> : null}
    <ConfirmDialog open={remove !== undefined} title={`Delete ${remove?.filename ?? 'file'}?`} confirmLabel="Delete file" destructive busy={busy} onClose={() => { setRemove(undefined); }} onConfirm={() => { if (remove) action(() => service.removeFile(remove)); }}>
      <p>This permanently removes the saved file and its earlier versions. Any active task will stop.</p>
    </ConfirmDialog>
  </>;
}
