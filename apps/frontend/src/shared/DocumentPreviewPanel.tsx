import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { GhostIconButton, GhostIconLink } from './GhostIconButton.js';
import { DOCUMENT_PREVIEW_EVENT, type DocumentPreviewChat, type DocumentPreviewRequest } from './document-preview.js';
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
const PREVIEW_TIMEOUT_MS = 180_000;
const PREVIEW_POLL_INTERVAL_MS = 1_000;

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

function PreviewPageStrip({ pages, currentPage, onSelect }: {
  readonly pages: readonly PreviewPage[];
  readonly currentPage: number;
  readonly onSelect: (page: number) => void;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState<ReadonlySet<number>>(() => new Set());
  useEffect(() => {
    const root = rail.current;
    if (!root) return;
    const observer = new IntersectionObserver(entries => {
      setVisible(previous => {
        const next = new Set(previous);
        for (const entry of entries) {
          const page = Number((entry.target as HTMLElement).dataset['thumbnail']);
          if (entry.isIntersecting) next.add(page);
          else next.delete(page);
        }
        return next;
      });
    }, { root });
    root.querySelectorAll('button').forEach(button => { observer.observe(button); });
    return () => { observer.disconnect(); };
  }, [pages]);

  useLayoutEffect(() => {
    const root = rail.current;
    const selected = root?.querySelector('[aria-current="page"]');
    if (!root || !selected) return;
    const bounds = root.getBoundingClientRect();
    const item = selected.getBoundingClientRect();
    if (item.left < bounds.left) root.scrollLeft += item.left - bounds.left;
    else if (item.right > bounds.right) root.scrollLeft += item.right - bounds.right;
  }, [currentPage]);

  return <nav className="document-preview-strip" aria-label="Preview page navigation">
    <div className="document-preview-strip__heading"><span>Pages</span><span>Page {currentPage} of {pages.length}</span></div>
    <div ref={rail} className="document-preview-strip__rail" onKeyDown={event => {
      const page = Number((event.target as HTMLElement).closest('button')?.dataset['thumbnail']);
      const last = pages.length;
      const destination = { ArrowLeft: Math.max(1, page - 1), ArrowRight: Math.min(last, page + 1), Home: 1, End: last }[event.key];
      if (destination === undefined || !Number.isInteger(page)) return;
      event.preventDefault();
      onSelect(destination);
      rail.current?.querySelector<HTMLButtonElement>(`[data-thumbnail="${String(destination)}"]`)?.focus({ preventScroll: true });
    }}>
      {pages.map(item => <button key={item.page} type="button" data-thumbnail={item.page}
        aria-label={`Page ${String(item.page)}`} aria-current={item.page === currentPage ? 'page' : undefined}
        tabIndex={item.page === currentPage ? 0 : -1} onClick={() => { onSelect(item.page); }}>
        <span className="document-preview-strip__thumbnail" aria-hidden="true">
          {visible.has(item.page) ? <img src={item.url} alt="" decoding="async" onError={event => { event.currentTarget.hidden = true; }} /> : null}
        </span>
        <span>{item.page}</span>
      </button>)}
    </div>
  </nav>;
}

function scrollToPreviewPage(root: HTMLDivElement, page: number) {
  const first = root.querySelector<HTMLElement>('[data-page="1"]');
  const target = root.querySelector<HTMLElement>(`[data-page="${String(page)}"]`);
  if (first && target) root.scrollTo({ top: target.offsetTop - first.offsetTop });
}

type CaptureFile = (input: { readonly title: string; readonly source: { readonly type: 'file'; readonly id: string } }) => void;

function Panel({ client, scopeKey, request, opener, onClose, onAddTodo, chat }: {
  readonly client: PreviewClient;
  readonly scopeKey: string;
  readonly request: DocumentPreviewRequest;
  readonly opener: HTMLElement | null;
  readonly onClose: () => void;
  readonly onAddTodo?: CaptureFile;
  readonly chat?: DocumentPreviewChat;
}) {
  const titleId = useId(), statusId = useId(), zoomId = useId();
  const dialog = useRef<HTMLDialogElement>(null), pagesElement = useRef<HTMLDivElement>(null);
  const zoomGroup = useRef<HTMLDivElement>(null);
  const zoomAnchor = useRef(1);
  const readingText = useRef<HTMLDivElement>(null);
  const addedExcerpt = useRef(false);
  const [state, setState] = useState<PreviewState>(), [failure, setFailure] = useState('');
  const [zoom, setZoom] = useState(100), [currentPage, setCurrentPage] = useState(1), [attempt, setAttempt] = useState(0);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [textMode, setTextMode] = useState(false);
  const [excerpt, setExcerpt] = useState('');
  const [quoteStatus, setQuoteStatus] = useState('');
  const [visiblePages, setVisiblePages] = useState<ReadonlySet<number>>(() => new Set());
  const displayed = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let pollTimer: number | undefined;
    const deadline = window.setTimeout(() => {
      controller.abort();
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
      setFailure('The document preview took too long to prepare.');
    }, PREVIEW_TIMEOUT_MS);

    const handleFailure = (error: unknown) => {
      window.clearTimeout(deadline);
      if (!signal.aborted) setFailure(error instanceof Error ? error.message : 'The document preview could not be prepared.');
    };

    const load = async (path: string, init?: RequestInit) => {
      const value = await client.request<unknown>(path, { ...init, signal });
      if (signal.aborted) return;
      if (!isPreviewState(value)) throw new Error('The document preview response could not be read.');
      setState(value);
      if (value.status === 'preparing') {
        pollTimer = window.setTimeout(() => {
          load(`/api/document-previews/${encodeURIComponent(value.previewId)}`).catch(handleFailure);
        }, PREVIEW_POLL_INTERVAL_MS);
      } else {
        window.clearTimeout(deadline);
      }
    };

    queueMicrotask(() => {
      if (!signal.aborted) load('/api/document-previews', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: request.source, ...(attempt ? { retry: true } : {}) }),
      }).catch(handleFailure);
    });
    return () => {
      controller.abort();
      window.clearTimeout(deadline);
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
    };
  }, [attempt, client, request.source, scopeKey]);
  useEffect(() => {
    const node = dialog.current; if (!node) return;
    if (!node.open) node.showModal();
    return () => { if (node.open) node.close(); };
  }, []);
  useLayoutEffect(() => {
    const root = pagesElement.current;
    if (!root) return;
    if (textMode) root.scrollTo({ top: 0, left: 0 });
    else scrollToPreviewPage(root, zoomAnchor.current);
  }, [zoom, textMode]);

  const pages = state?.pages ?? [];
  const ready = state?.status === 'ready' && !failure && pages.length > 0;
  const pageText = pages[currentPage - 1]?.text;
  const canReadText = ready && pages.some(page => page.text?.trim());
  useEffect(() => {
    const root = pagesElement.current;
    if (!root || !ready || textMode) return;
    const observer = new IntersectionObserver(entries => {
      setVisiblePages(previous => {
        const next = new Set(previous);
        for (const entry of entries) {
          const page = Number((entry.target as HTMLElement).dataset['page']);
          if (entry.isIntersecting) next.add(page);
          else next.delete(page);
        }
        return next;
      });
    }, { root });
    root.querySelectorAll('[data-page]').forEach(page => { observer.observe(page); });
    return () => { observer.disconnect(); };
  }, [ready, state, textMode]);

  useEffect(() => {
    if (!textMode || !chat) return;
    const node = readingText.current;
    if (!node) return;
    const owner = node.ownerDocument;
    const readSelection = () => {
      const selection = owner.getSelection();
      const insidePage = selection?.rangeCount === 1 && !selection.isCollapsed
        && node.contains(selection.getRangeAt(0).commonAncestorContainer);
      setExcerpt(insidePage ? selection.toString().trim() : '');
    };
    owner.addEventListener('selectionchange', readSelection);
    return () => { owner.removeEventListener('selectionchange', readSelection); };
  }, [chat, currentPage, textMode]);

  const selectPage = (page: number) => {
    const root = pagesElement.current;
    if (!root) return;
    if (textMode) {
      if (page === currentPage) return;
      setExcerpt('');
      root.scrollTo({ top: 0 });
    } else scrollToPreviewPage(root, page);
    setCurrentPage(page);
  };
  const changeZoom = (value: number) => {
    zoomAnchor.current = currentPage;
    setZoom(value);
  };
  const close = () => {
    dialog.current?.close();
    onClose();
    if (addedExcerpt.current) chat?.focus();
    else if (opener?.isConnected) opener.focus({ preventScroll: true });
  };
  const pageLoaded = () => { if (displayed.current) return; displayed.current = true; request.onPageDisplayed?.(); };
  const downloadUrl = state?.downloadUrl || request.downloadUrl;
  const filename = state?.filename || request.filename || 'Document preview';
  const toggleText = () => {
    zoomAnchor.current = currentPage;
    setExcerpt('');
    setZoomOpen(false);
    setTextMode(value => !value);
  };
  const addExcerpt = () => {
    if (!excerpt || !chat) return;
    if (!chat.addExcerpt({ filename, page: currentPage, text: excerpt })) {
      setQuoteStatus('The chat draft is unavailable. Try again when the chat is ready.');
      return;
    }
    addedExcerpt.current = true;
    setQuoteStatus(`Page ${String(currentPage)} excerpt added to the chat draft.`);
    readingText.current?.ownerDocument.getSelection()?.removeAllRanges();
    setExcerpt('');
  };
  const addTodo = request.source.owner === 'workspace-file' && onAddTodo
    ? { type: 'file' as const, id: request.source.artifactId } : undefined;
  return <dialog ref={dialog} className="document-preview-dialog" aria-labelledby={titleId} aria-describedby={statusId}
    onCancel={event => {
      event.preventDefault();
      if (!zoomOpen) { close(); return; }
      setZoomOpen(false);
      zoomGroup.current?.querySelector('button')?.focus();
    }} onClick={event => {
      if (event.target === dialog.current) close();
      else if (zoomOpen && !zoomGroup.current?.contains(event.target as Node)) setZoomOpen(false);
    }}>
    <div className="document-preview-shell">
      <header className="document-preview-header">
        <div className="document-preview-title">
          <h2 id={titleId} title={filename}>{filename}</h2>
          <p id={statusId}>
            <span>{state?.converted ? 'Converted preview' : 'Document preview'}{state?.spreadsheetLayout ? ' · Uses spreadsheet print layout' : ''}</span>
            {ready && pages.length === 1 ? <> <span aria-hidden="true">·</span> <span>Page 1 of 1</span></> : null}
          </p>
        </div>
        <div className="document-preview-actions">
          {canReadText ? <GhostIconButton icon="select-text" label="Select text" aria-pressed={textMode} onClick={toggleText} /> : null}
          {ready && !textMode ? <div ref={zoomGroup} className="document-preview-zoom">
            <GhostIconButton icon="zoom-in" label="Zoom options" aria-expanded={zoomOpen} aria-controls={zoomOpen ? zoomId : undefined}
              onClick={() => { setZoomOpen(value => !value); }} />
            {zoomOpen ? <div id={zoomId} className="document-preview-zoom__controls">
              <label>Zoom <input type="range" min="50" max="200" step="10" value={zoom} onChange={event => { changeZoom(Number(event.currentTarget.value)); }} /><output>{zoom}%</output></label>
              <button type="button" onClick={() => { changeZoom(100); }}>Fit width</button>
            </div> : null}
          </div> : null}
          {addTodo ? <GhostIconButton icon="add" label="Add to To-Do" onClick={() => { onAddTodo?.({ title: `Follow up on ${request.filename || 'file'}`, source: addTodo }); }} /> : null}
          {downloadUrl ? <GhostIconLink icon="download" label="Download original" href={downloadUrl} download /> : null}
          <GhostIconButton icon="close" label="Close preview" onClick={close} />
        </div>
      </header>
      <div ref={pagesElement} className="document-preview-body" tabIndex={0} role="region" aria-label="Document pages" onScroll={event => {
        const root = event.currentTarget;
        const figures = Array.from(root.querySelectorAll<HTMLElement>('[data-page]'));
        const first = figures[0];
        if (!first) return;
        const top = root.scrollTop + first.offsetTop + 2;
        const item = figures.findLast(figure => figure.offsetTop <= top);
        if (item) setCurrentPage(Number(item.dataset['page']));
      }}>
        {!failure && (!state || state.status === 'preparing') ? <div className="document-preview-state" role="status"><span className="document-preview-spinner" aria-hidden="true"/><p>Preparing preview…</p></div> : null}
        {failure || state?.status === 'failed' ? <div className="document-preview-state"><h3>Preview unavailable</h3><p role="alert">{failure || state?.error || 'The document could not be rendered.'}</p><button type="button" onClick={() => { setState(undefined); setFailure(''); setCurrentPage(1); setZoomOpen(false); setTextMode(false); displayed.current = false; setAttempt(value => value + 1); }}>Retry</button></div> : null}
        {ready && textMode ? <article key={currentPage} className="document-preview-reading" aria-label={`Page ${String(currentPage)} text`}>
          {pageText?.trim() ? <div ref={readingText} className="document-preview-reading__text">{pageText}</div>
            : <p>This page has no selectable text.</p>}
        </article> : null}
        {ready && !textMode ? pages.map(item => <PreviewPageImage key={item.page} item={item} active={visiblePages.has(item.page) || Math.abs(item.page - currentPage) <= 1} zoom={zoom} onLoad={pageLoaded} onError={() => { setFailure(`Page ${String(item.page)} could not be loaded. Your access may have changed.`); }}/>) : null}
        {state?.status === 'ready' && !failure && !pages.length ? <div className="document-preview-state"><h3>Preview unavailable</h3><p role="alert">No rendered pages were returned.</p></div> : null}
      </div>
      {ready && (pages.length > 1 || (textMode && chat)) ? <footer>
        {textMode && chat ? <div className="document-preview-quote">
          <span role="status">{quoteStatus || 'Select a passage to quote.'}</span>
          <button type="button" disabled={!excerpt}
            onPointerDown={event => {
              // Keep the browser's selection until the click reads it.
              event.preventDefault();
            }} onClick={addExcerpt}>Add to chat</button>
        </div> : null}
        {pages.length > 1 ? <PreviewPageStrip pages={pages} currentPage={currentPage} onSelect={selectPage} /> : null}
      </footer> : null}
    </div>
  </dialog>;
}

export function DocumentPreviewProvider({ client, scopeKey, children, onAddTodo, captureChat }: {
  readonly client: PreviewClient;
  readonly scopeKey: string;
  readonly children: ReactNode;
  readonly onAddTodo?: CaptureFile | undefined;
  readonly captureChat?: (() => DocumentPreviewChat | undefined) | undefined;
}) {
  const generation = useRef(0);
  const [active, setActive] = useState<{ readonly scopeKey: string; readonly generation: number; readonly request: DocumentPreviewRequest; readonly opener: HTMLElement | null; readonly chat: DocumentPreviewChat | undefined }>();
  useEffect(() => {
    const opened = (event: WindowEventMap[typeof DOCUMENT_PREVIEW_EVENT]) => {
      const focused = document.activeElement;
      setActive({ scopeKey, generation: ++generation.current, request: event.detail, opener: focused instanceof HTMLElement ? focused : null, chat: captureChat?.() });
    };
    window.addEventListener(DOCUMENT_PREVIEW_EVENT, opened);
    return () => { window.removeEventListener(DOCUMENT_PREVIEW_EVENT, opened); };
  }, [captureChat, scopeKey]);
  useEffect(() => { queueMicrotask(() => { setActive(current => current?.scopeKey === scopeKey ? current : undefined); }); }, [scopeKey]);
  const displayed = active?.scopeKey === scopeKey ? active : undefined;
  return <>{children}{displayed ? <Panel key={`${scopeKey}:${String(displayed.generation)}`} client={client} scopeKey={scopeKey} request={displayed.request} opener={displayed.opener} onClose={() => { setActive(undefined); }} {...onAddTodo ? { onAddTodo } : {}} {...displayed.chat ? { chat: displayed.chat } : {}} /> : null}</>;
}
