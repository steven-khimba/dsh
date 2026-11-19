import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { DOCUMENT_PREVIEW_EVENT, type DocumentPreviewRequest } from './document-preview.js';
import './document-preview.css';

interface PreviewPage { readonly page: number; readonly width: number; readonly height: number; readonly url: string; readonly text?: string }
interface PreviewState {
  readonly previewId: string;
  readonly status: 'preparing' | 'ready' | 'failed';
  readonly filename: string;
  readonly contentType: string;
  readonly converted: boolean;
  readonly spreadsheetLayout: boolean;
  readonly downloadUrl: string;
  readonly error?: string;
  readonly pageCount?: number;
  readonly pages?: readonly PreviewPage[];
}
interface PreviewClient { request<T>(path: string, init?: RequestInit): Promise<T> }

const isPreviewState = (value: unknown): value is PreviewState => {
  if (typeof value !== 'object' || value === null) return false;
  const state = value as Partial<PreviewState>;
  const relative = (url: unknown) => typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') && !url.includes('\\') && !Array.from(url).some(character => character.charCodeAt(0) <= 32);
  const pagesValid = state.pages === undefined || Array.isArray(state.pages) && state.pages.length <= 100 && state.pages.every((value, index) => {
    if (typeof value !== 'object' || value === null) return false;
    const page = value as Record<string, unknown>;
    return Number.isSafeInteger(page['page']) && page['page'] === index + 1 && Number.isFinite(page['width']) && Number(page['width']) > 0
      && Number.isFinite(page['height']) && Number(page['height']) > 0 && relative(page['url'])
      && (page['text'] === undefined || typeof page['text'] === 'string' && page['text'].length <= 16_384);
  });
  return typeof state.previewId === 'string' && state.previewId.length > 0 && ['preparing', 'ready', 'failed'].includes(state.status ?? '')
    && typeof state.filename === 'string' && typeof state.contentType === 'string'
    && typeof state.converted === 'boolean' && typeof state.spreadsheetLayout === 'boolean'
    && relative(state.downloadUrl) && (state.error === undefined || typeof state.error === 'string')
    && (state.pageCount === undefined || Number.isSafeInteger(state.pageCount) && state.pageCount >= 0 && state.pageCount <= 100)
    && pagesValid;
};

function PreviewPageImage({ item, active, zoom, onLoad, onError }: { readonly item: PreviewPage; readonly active: boolean; readonly zoom: number; readonly onLoad: () => void; readonly onError: () => void }) {
  const [loaded, setLoaded] = useState(false);
  return <figure className="document-preview-page" data-page={item.page} aria-label={`Page ${String(item.page)}`}>
    <div className="document-preview-page__canvas" style={{ width: `${String(zoom)}%`, aspectRatio: `${String(item.width)} / ${String(item.height)}` }}>
      {active ? <img src={item.url} alt={`Page ${String(item.page)}`} onLoad={() => { setLoaded(true); onLoad(); }} onError={onError} /> : null}
      {active && !loaded ? <span role="status">Loading page {String(item.page)}…</span> : null}
    </div>
    {item.text ? <div className="document-preview-page__text">{item.text}</div> : null}
  </figure>;
}

type CaptureFile = (input: { readonly title: string; readonly source: { readonly type: 'file'; readonly id: string } }) => void;

function Panel({ client, scopeKey, request, opener, onClose, onAddTodo }: { readonly client: PreviewClient; readonly scopeKey: string; readonly request: DocumentPreviewRequest; readonly opener: HTMLElement | null; readonly onClose: () => void; readonly onAddTodo?: CaptureFile }) {
  const titleId = useId(), statusId = useId();
  const dialog = useRef<HTMLDialogElement>(null), pagesElement = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<PreviewState>(), [failure, setFailure] = useState('');
  const [zoom, setZoom] = useState(100), [currentPage, setCurrentPage] = useState(1), [attempt, setAttempt] = useState(0);
  const [visiblePages, setVisiblePages] = useState<ReadonlySet<number>>(() => new Set([1]));
  const displayed = useRef(false);
  const start = useCallback(async (signal: AbortSignal) => {
    try {
      const value = await client.request<unknown>('/api/document-previews', {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal,
        body: JSON.stringify({ source: request.source, ...(attempt ? { retry: true } : {}) }),
      });
      if (!isPreviewState(value)) throw new Error('The document preview response could not be read.');
      if (!signal.aborted) setState(value);
    } catch (error) {
      if (!signal.aborted) setFailure(error instanceof Error ? error.message : 'The document preview could not be prepared.');
    }
  }, [attempt, client, request.source]);
  useEffect(() => { let active = true; const controller = new AbortController(); queueMicrotask(() => { if (active) start(controller.signal).catch(() => undefined); }); return () => { active = false; controller.abort(); }; }, [start, scopeKey]);
  useEffect(() => {
    if (state?.status !== 'preparing') return;
    const controller = new AbortController();
    let timer: number | undefined;
    const poll = async () => {
      try {
        const value = await client.request<unknown>(`/api/document-previews/${encodeURIComponent(state.previewId)}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!isPreviewState(value)) throw new Error('The document preview response could not be read.');
        setState(value);
        if (value.status === 'preparing') timer = window.setTimeout(() => { poll().catch(() => undefined); }, 1000);
      } catch (error) {
        if (!controller.signal.aborted) setFailure(error instanceof Error ? error.message : 'The preview status could not be checked.');
      }
    };
    timer = window.setTimeout(() => { poll().catch(() => undefined); }, 1000);
    return () => { controller.abort(); if (timer !== undefined) window.clearTimeout(timer); };
  }, [client, state?.previewId, state?.status]);
  useEffect(() => {
    const node = dialog.current; if (!node) return;
    if (!node.open) node.showModal();
    return () => { if (node.open) node.close(); };
  }, []);
  useEffect(() => {
    const root = pagesElement.current; if (!root || state?.status !== 'ready' || failure) return;
    const visible = new Set<number>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) { const page = Number((entry.target as HTMLElement).dataset['page']); if (!Number.isSafeInteger(page)) continue; if (entry.isIntersecting) visible.add(page); else visible.delete(page); }
      if (visible.size) { const ordered = [...visible].sort((left, right) => left - right); setVisiblePages(new Set(ordered)); const first = ordered[0]; if (first !== undefined) setCurrentPage(first); }
    }, { root, threshold: [0.25, 0.6] });
    root.querySelectorAll<HTMLElement>('[data-page]').forEach(node => { observer.observe(node); });
    return () => { observer.disconnect(); };
  }, [state, failure]);
  const pages = state?.pages ?? [];
  const shown = new Set([...visiblePages].flatMap(page => [page - 1, page, page + 1]));
  const scrollTo = (page: number) => {
    const root = pagesElement.current;
    const target = root?.querySelector<HTMLElement>(`[data-page="${String(page)}"]`);
    if (!root || !target) return;
    const top = root.scrollTop + target.getBoundingClientRect().top - root.getBoundingClientRect().top;
    root.scrollTo({ top, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  };
  const close = () => {
    dialog.current?.close();
    onClose();
    if (opener?.isConnected) opener.focus({ preventScroll: true });
  };
  const pageLoaded = () => { if (displayed.current) return; displayed.current = true; request.onPageDisplayed?.(); };
  const downloadUrl = state?.downloadUrl || request.downloadUrl;
  return <dialog ref={dialog} className="document-preview-dialog" aria-labelledby={titleId} aria-describedby={statusId}
    onCancel={event => { event.preventDefault(); close(); }} onClick={event => { if (event.target === dialog.current) close(); }}>
    <div className="document-preview-shell">
      <header className="document-preview-header">
        <div><h2 id={titleId}>{state?.filename || request.filename || 'Document preview'}</h2><p id={statusId}>{state?.converted ? 'Converted preview' : 'Document preview'}{state?.spreadsheetLayout ? ' · Uses spreadsheet print layout' : ''}</p></div>
        <button type="button" className="document-preview-close" aria-label="Close preview" onClick={close}>×</button>
        {downloadUrl || request.source.owner === 'workspace-file' && onAddTodo ? <div className="document-preview-actions">
          {request.source.owner === 'workspace-file' && onAddTodo ? <button type="button" className="secondary" onClick={() => { if (request.source.owner === 'workspace-file') onAddTodo({ title: `Follow up on ${request.filename || 'file'}`, source: { type: 'file', id: request.source.artifactId } }); }}>Add to To-Do</button> : null}
          {downloadUrl ? <a className="secondary" href={downloadUrl} download>Download original</a> : null}
        </div> : null}
      </header>
      {state?.status === 'ready' && !failure && pages.length ? <div className="document-preview-toolbar" role="toolbar" aria-label="Preview controls">
        <button type="button" className="secondary" onClick={() => { setZoom(100); }}>Fit width</button>
        <label>Zoom <input type="range" min="50" max="200" step="10" value={zoom} onChange={event => { setZoom(Number(event.currentTarget.value)); }}/><output>{String(zoom)}%</output></label>
        <span className="document-preview-page-nav"><button type="button" className="secondary" disabled={currentPage <= 1} aria-label="Previous page" onClick={() => { scrollTo(currentPage - 1); }}>←</button><span>Page {String(currentPage)} of {String(state.pageCount ?? pages.length)}</span><button type="button" className="secondary" disabled={currentPage >= pages.length} aria-label="Next page" onClick={() => { scrollTo(currentPage + 1); }}>→</button></span>
      </div> : null}
      <div ref={pagesElement} className="document-preview-body" tabIndex={0} role="region" aria-label="Document pages">
        {!state && !failure ? <div className="document-preview-state" role="status"><span className="document-preview-spinner" aria-hidden="true"/><p>Preparing preview…</p></div> : null}
        {state?.status === 'preparing' ? <div className="document-preview-state" role="status"><span className="document-preview-spinner" aria-hidden="true"/><p>Preparing preview…</p></div> : null}
        {failure || state?.status === 'failed' ? <div className="document-preview-state"><h3>Preview unavailable</h3><p role="alert">{failure || state?.error || 'The document could not be rendered.'}</p><div className="document-preview-state__actions"><button type="button" onClick={() => { setState(undefined); setFailure(''); displayed.current = false; setAttempt(value => value + 1); }}>Retry</button>{downloadUrl ? <a className="secondary" href={downloadUrl} download>Download original</a> : null}</div></div> : null}
        {state?.status === 'ready' && !failure && pages.length ? pages.map(item => <PreviewPageImage key={item.page} item={item} active={shown.has(item.page)} zoom={zoom} onLoad={pageLoaded} onError={() => { setFailure(`Page ${String(item.page)} could not be loaded. Your access may have changed.`); }}/>) : null}
        {state?.status === 'ready' && !failure && !pages.length ? <div className="document-preview-state"><h3>Preview unavailable</h3><p role="alert">No rendered pages were returned.</p></div> : null}
      </div>
    </div>
  </dialog>;
}

export function DocumentPreviewProvider({ client, scopeKey, children, onAddTodo }: { readonly client: PreviewClient; readonly scopeKey: string; readonly children: ReactNode; readonly onAddTodo?: CaptureFile | undefined }) {
  const generation = useRef(0);
  const [active, setActive] = useState<{ readonly scopeKey: string; readonly generation: number; readonly request: DocumentPreviewRequest; readonly opener: HTMLElement | null }>();
  useEffect(() => {
    const opened = (event: WindowEventMap[typeof DOCUMENT_PREVIEW_EVENT]) => {
      const focused = document.activeElement;
      setActive({ scopeKey, generation: ++generation.current, request: event.detail, opener: focused instanceof HTMLElement ? focused : null });
    };
    window.addEventListener(DOCUMENT_PREVIEW_EVENT, opened);
    return () => { window.removeEventListener(DOCUMENT_PREVIEW_EVENT, opened); };
  }, [scopeKey]);
  useEffect(() => { queueMicrotask(() => { setActive(current => current?.scopeKey === scopeKey ? current : undefined); }); }, [scopeKey]);
  const displayed = active?.scopeKey === scopeKey ? active : undefined;
  return <>{children}{displayed ? <Panel key={`${scopeKey}:${String(displayed.generation)}`} client={client} scopeKey={scopeKey} request={displayed.request} opener={displayed.opener} onClose={() => { setActive(undefined); }} {...onAddTodo ? { onAddTodo } : {}}/> : null}</>;
}
