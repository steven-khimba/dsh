import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type SubmitEvent } from 'react';
import type { EmailAccount, EmailFolder, EmailMailboxPage, EmailMessage, EmailMoveResult, EmailTrashPreview, EmailUid } from '../../adapters/email-client.js';
import { ConfirmDialog } from '../../shared/Dialog.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
import type { EmailController } from './controller.js';
import type { FeatureProps } from '../../contracts/application.js';
type TodoCaptureInput = Parameters<NonNullable<FeatureProps['onAddTodo']>>[0];
import { MailFoldersDialog } from './MailFoldersDialog.js';
import { EmailMessageBody } from './RichEmailBody.js';
import { sameMailboxScope, selectionMatchesPreview, toggleMailboxSelection, type MailboxSelection } from './mailbox-selection.js';

const addresses = (values: readonly { readonly name?: string; readonly address?: string }[]) => values.map(value => value.name && value.address ? `${value.name} <${value.address}>` : value.address ?? value.name).filter(Boolean).join(', ');
const date = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('en-IE') : '';

export function MailboxView(props: { readonly controller: EmailController; readonly accounts: readonly EmailAccount[]; readonly account: string; readonly onAccountChange: (account: string) => void; readonly onDraft: (id: string) => void; readonly onShowDrafts: () => void; readonly onFoldersChange: (folders: readonly EmailFolder[]) => void; readonly requestedFolder: string; readonly composeButton: ReactNode; readonly requestedMessageId?: string; readonly requestedMessageKey?: string; readonly onAddTodo?: (input: TodoCaptureInput) => void }) {
  const { onFoldersChange, requestedFolder } = props;
  const account = props.account;
  const [folders, setFolders] = useState<readonly EmailFolder[]>([]);
  const [folder, setFolder] = useState('');
  const [queryInput, setQueryInput] = useState('');
  const [query, setQuery] = useState('');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  const [reload, setReload] = useState(0);
  const [page, setPage] = useState<EmailMailboxPage>();
  const [selected, setSelected] = useState<EmailUid>();
  const [detail, setDetail] = useState<EmailMessage>();
  const [selection, setSelection] = useState<MailboxSelection>();
  const [trash, setTrash] = useState<{ readonly preview: EmailTrashPreview; readonly selection: MailboxSelection; readonly generation: number }>();
  const [moved, setMoved] = useState<{ readonly result: EmailMoveResult; readonly account: string; readonly folder: string }>();
  const [manageFolders, setManageFolders] = useState(false);
  const [loading, setLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [aiDraftBusy, setAiDraftBusy] = useState(false);
  const [error, setError] = useState('');
  const actionRef = useRef(false);
  const moreActionsRef = useRef<HTMLDetailsElement>(null);
  const closeMoreActions = useCallback(() => { if (moreActionsRef.current) moreActionsRef.current.open = false; }, []);
  useEffect(() => {
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (moreActionsRef.current?.open && event.target instanceof Node && !moreActionsRef.current.contains(event.target)) closeMoreActions();
    };
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') closeMoreActions(); };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    document.addEventListener('keydown', closeOnEscape);
    return () => { document.removeEventListener('pointerdown', closeOnOutsidePointer); document.removeEventListener('keydown', closeOnEscape); };
  }, [closeMoreActions]);
  useEffect(() => {
    const id = props.requestedMessageId;
    if (!id || !folder) return undefined;
    let active = true;
    queueMicrotask(() => { if (active) { setSelected(/^\d+$/u.test(id) ? Number(id) : id); setDetail(undefined); setError(''); } });
    return () => { active = false; };
  }, [props.requestedMessageId, props.requestedMessageKey, folder]);
  const readerRef = useRef<HTMLElement>(null);
  const selectionGeneration = useRef(0);
  const currentAccount = useMemo(() => props.accounts.find(item => item.name === account), [account, props.accounts]);
  const uidValidity = page?.uidValidity ?? 0;
  const checked = selection !== undefined && sameMailboxScope(selection, account, folder, uidValidity) ? selection.messages.map(message => message.uid) : [];
  const invalidateSelection = (clearMoved = false) => {
    selectionGeneration.current += 1;
    setSelection(undefined); setTrash(undefined);
    if (clearMoved) setMoved(undefined);
  };

  useEffect(() => {
    if (!account) return;
    const abort = new AbortController();
    props.controller.folders(account, abort.signal).then(value => {
      if (abort.signal.aborted) return;
      setFolders(value); onFoldersChange(value);
      const nextFolder = value.find(item => item.path === requestedFolder)?.path ?? value.find(item => item.specialUse === '\\Inbox')?.path ?? value.find(item => item.path === 'INBOX')?.path ?? value[0]?.path ?? '';
      setLoading(Boolean(nextFolder)); setFolder(nextFolder);
    }).catch((reason: unknown) => { if (!abort.signal.aborted) { setLoading(false); setError(reason instanceof Error ? reason.message : 'Folders could not load.'); } });
    return () => { abort.abort(); };
  }, [account, props.controller, onFoldersChange, requestedFolder]);

  useEffect(() => {
    if (!account || !folder) return;
    const abort = new AbortController();
    props.controller.mailbox(account, folder, { offset, query, unreadOnly }, abort.signal).then(value => {
      if (!abort.signal.aborted) setPage(value);
    }).catch((reason: unknown) => { if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : 'Messages could not load.'); })
      .finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => { abort.abort(); };
  }, [account, folder, offset, props.controller, query, reload, unreadOnly]);

  useEffect(() => {
    if (selected === undefined) return;
    if (window.matchMedia('(max-width: 760px)').matches) readerRef.current?.scrollIntoView({ block: 'start' });
    const abort = new AbortController();
    props.controller.read(account, folder, selected, abort.signal).then(value => { if (!abort.signal.aborted) setDetail(value); })
      .catch((reason: unknown) => { if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : 'Message could not load.'); });
    return () => { abort.abort(); };
  }, [account, folder, props.controller, selected]);

  const search = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault(); invalidateSelection(); setLoading(true); setOffset(0); setQuery(queryInput.trim()); setUnreadOnly(false);
    // A repeated query on the first page changes no other request dependency.
    // Increment the explicit reload generation so it still settles loading.
    setReload(value => value + 1);
  };
  const run = async (operation: () => Promise<void>) => {
    if (actionRef.current) return;
    actionRef.current = true; setActionBusy(true); setError('');
    try { await operation(); } catch (reason) { setError(reason instanceof Error ? reason.message : 'Email action failed.'); }
    finally { actionRef.current = false; setActionBusy(false); }
  };
  const mark = async (value: 'read' | 'unread' | 'star' | 'unstar') => {
    if (selected === undefined) return;
    await props.controller.mark(account, folder, selected, value);
    invalidateSelection();
    setReload(count => count + 1);
  };
  const reply = async (replyAll: boolean) => {
    if (selected === undefined) return;
    props.onDraft((await props.controller.replyDraft(account, folder, selected, replyAll)).id);
  };
  const aiDraft = async () => {
    if (selected === undefined) return;
    setAiDraftBusy(true);
    try { props.onDraft((await props.controller.aiReplyDraft(account, folder, selected)).id); }
    finally { setAiDraftBusy(false); }
  };
  const download = async (index: number, filename: string) => {
    if (selected === undefined) return;
    const blob = await props.controller.downloadAttachment(account, folder, selected, index);
    const url = URL.createObjectURL(blob), link = document.createElement('a');
    link.href = url; link.download = filename; document.body.append(link); link.click(); link.remove();
    setTimeout(() => { URL.revokeObjectURL(url); }, 1000);
  };
  const requestTrash = async () => {
    if (!selection?.messages.length) return;
    const requested = selection, generation = selectionGeneration.current;
    const preview = await props.controller.previewTrash(requested.account, requested.folder, requested.messages.map(message => message.uid), requested.uidValidity);
    if (generation !== selectionGeneration.current || !selectionMatchesPreview(requested, preview)) throw new Error('The selected mailbox messages changed. Select them again before moving to Trash.');
    setTrash({ preview, selection: requested, generation });
  };
  const confirmTrash = async () => {
    if (!trash) return;
    if (trash.generation !== selectionGeneration.current || account !== trash.selection.account || folder !== trash.selection.folder) throw new Error('The mailbox changed. Review the selected messages again.');
    const result = await props.controller.confirmTrash(trash.selection.account, trash.selection.folder, trash.preview.id);
    setMoved({ result, account: trash.selection.account, folder: trash.selection.folder }); setTrash(undefined); setSelection(undefined); selectionGeneration.current += 1; setReload(value => value + 1);
  };
  const undo = async () => {
    if (!moved?.result.undo) return;
    await props.controller.undoTrash(moved.account, moved.result.target, moved.result.undo); setMoved(undefined); invalidateSelection(); setReload(value => value + 1);
  };
  const hasMore = page?.hasMore ?? offset + (page?.messages.length ?? 0) < (page?.count ?? 0);
  const selectedRow = page?.messages.find(message => message.uid === selected);
  const activeTrash = trash?.selection.account === account && trash.selection.folder === folder ? trash : undefined;
  const activeMoved = moved?.account === account && moved.folder === folder ? moved : undefined;
  const loadMessageImage = useCallback((image: string, allowRemote: boolean, signal: AbortSignal) => {
    if (selected === undefined) return Promise.reject(new Error('Select the message again before loading images.'));
    return props.controller.loadImage(account, folder, selected, image, allowRemote, signal);
  }, [account, folder, props.controller, selected]);
  const refreshFolders = async () => {
    const value = await props.controller.folders(account);
    setFolders(value); onFoldersChange(value);
    if (!value.some(item => item.path === folder)) {
      const nextFolder = value.find(item => item.specialUse === '\\Inbox')?.path ?? value.find(item => item.path === 'INBOX')?.path ?? value[0]?.path ?? '';
      invalidateSelection(true); setSelected(undefined); setDetail(undefined); setFolder(nextFolder); setOffset(0);
    } else {
      invalidateSelection(); setReload(value => value + 1);
    }
  };
  const changeAccount = (nextAccount: string) => {
    if (nextAccount === account) return;
    invalidateSelection(true); setFolders([]); setFolder(''); setPage(undefined); setSelected(undefined); setDetail(undefined);
    setQueryInput(''); setQuery(''); setUnreadOnly(false); setSearchOpen(false); setOffset(0); setError(''); setManageFolders(false); setLoading(true);
    props.onAccountChange(nextAccount);
  };

  return <div className={`email-workbench${selected !== undefined ? ' has-open-message' : ''}`}>
    <div className="email-mailbox-toolbar" aria-label="Mailbox controls">
      {props.accounts.length > 1 ? <label className="email-toolbar-select"><select aria-label="Account" value={account} onChange={event => { changeAccount(event.target.value); }} disabled={loading || actionBusy}>{props.accounts.map(item => <option key={item.name} value={item.name}>{item.user || item.name}</option>)}</select></label> : null}
      <label className="email-toolbar-select">
        <select aria-label="Folder" value={`folder:${folder}`} onChange={event => { if (event.target.value === 'local-drafts') { props.onShowDrafts(); return; } invalidateSelection(true); setLoading(true); setError(''); setPage(undefined); setSelected(undefined); setDetail(undefined); setFolder(event.target.value.slice(7)); setOffset(0); }} disabled={loading}>
          {folders.map(item => <option key={item.path} value={`folder:${item.path}`}>{item.name}</option>)}
          <option value="local-drafts">Local drafts</option>
        </select>
      </label>
      {props.composeButton}
      {currentAccount?.incoming === 'imap' ? <GhostIconButton className="email-toolbar-labelled-action" icon="folder" label="Manage folders" onClick={() => { setManageFolders(true); }} /> : null}
      <form className={searchOpen || query ? 'email-search is-open' : 'email-search'} role="search" onSubmit={search}>
        {searchOpen || query ? <input autoFocus aria-label="Search current folder" placeholder="Search messages" value={queryInput} maxLength={500} onChange={event => { setQueryInput(event.target.value); }} /> : null}
        {searchOpen || query
          ? <GhostIconButton key="submit-search" type="submit" icon="search" label="Search" disabled={loading} />
          : <GhostIconButton key="open-search" type="button" icon="search" label="Search" disabled={loading} onClick={() => { setSearchOpen(true); }} />}
        {searchOpen || query ? <GhostIconButton type="button" icon="close" label="Close mailbox search" onClick={() => { if (query) { invalidateSelection(); setLoading(true); setQuery(''); setQueryInput(''); setOffset(0); } setSearchOpen(false); }} /> : null}
      </form>
      {currentAccount?.incoming !== 'pop3' ? <GhostIconButton icon="unread" label={unreadOnly ? 'Show all messages' : 'Show unread messages'} aria-pressed={unreadOnly} disabled={Boolean(query)} onClick={() => { invalidateSelection(); setLoading(true); setUnreadOnly(value => !value); setOffset(0); }} /> : null}
      <GhostIconButton icon="refresh" label="Refresh messages" onClick={() => { invalidateSelection(); setLoading(true); setReload(value => value + 1); }} disabled={loading} />
    </div>
    <section className="email-list" aria-label="Messages">
      {error && selected === undefined ? <p className="email-alert error" role="alert">{error}</p> : null}{loading ? <p role="status">Loading messages…</p> : null}
      {currentAccount?.trashSupported && page?.messages.length ? <div className="email-batch"><button type="button" disabled={!checked.length} onClick={() => { run(requestTrash).catch(() => undefined); }}>Move selected to Trash</button></div> : null}
      <ul className="email-rows">{page?.messages.map(message => <li key={String(message.uid)} className={[selected === message.uid ? 'selected' : '', !message.seen ? 'is-unread' : ''].filter(Boolean).join(' ')}>{currentAccount?.trashSupported ? <input type="checkbox" aria-label={`Select ${message.subject || String(message.uid)}`} checked={checked.includes(message.uid)} onChange={event => { selectionGeneration.current += 1; setTrash(undefined); setSelection(value => toggleMailboxSelection(value, { account, folder, uidValidity }, { uid: message.uid, subject: message.subject }, event.target.checked)); }} /> : null}<button type="button" aria-current={selected === message.uid ? 'true' : undefined} onClick={() => { if (selected !== message.uid) { setError(''); setDetail(undefined); setSelected(message.uid); } }}><strong>{!message.seen ? <span className="email-unread" aria-label="Unread">●</span> : null}{message.flagged ? '★ ' : ''}{message.subject || '(No subject)'}</strong><span>{addresses(message.from)}</span><time>{date(message.date)}</time></button></li>)}</ul>
      {page && page.messages.length === 0 && !loading ? <p className="email-list-empty" role="status">{query ? 'No messages match this search.' : unreadOnly ? 'No unread messages here.' : 'No messages in this folder yet.'}</p> : null}
      <footer className="email-pager"><GhostIconButton type="button" icon="left" label="Previous mailbox page" disabled={offset === 0 || loading} onClick={() => { invalidateSelection(); setLoading(true); setOffset(value => Math.max(0, value - 20)); }} /><span>Page {Math.floor(offset / 20) + 1}</span><GhostIconButton type="button" icon="right" label="Next mailbox page" disabled={!hasMore || loading} onClick={() => { invalidateSelection(); setLoading(true); setOffset(value => value + 20); }} /></footer>
    </section>
    <section ref={readerRef} className="email-reader" aria-label="Message detail">
      {detail && selected !== undefined ? <div className="email-reader-toolbar">
        <button type="button" className="email-reader-back" data-office-native-back="" aria-label="Back to messages" onClick={() => { setSelected(undefined); setDetail(undefined); setError(''); }}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7" /></svg>
          <span>Email</span>
        </button>
        <div className="email-reader-tools">
          {props.onAddTodo && account === 'inbox@estate-demo.example.com' ? <GhostIconButton icon="add" label="Add to To-Do" onClick={() => { props.onAddTodo?.({ title: `Follow up: ${detail.subject || 'Email'}`, source: { type: 'email', id: String(selected), parentId: account } }); }} /> : null}
          {selectedRow?.flagsSupported !== false ? <button type="button" className="email-icon-action" aria-label={selectedRow?.flagged ? 'Unstar' : 'Star'} disabled={actionBusy} onClick={() => { run(() => mark(selectedRow?.flagged ? 'unstar' : 'star')).catch(() => undefined); }}>
            <svg viewBox="0 0 24 24" fill={selectedRow?.flagged ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9L12 3Z" /></svg>
          </button> : null}
          <details ref={moreActionsRef} className="email-more">
            <summary aria-label="More actions">
              <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" /></svg>
              <span className="email-more-label">More actions</span>
            </summary>
            <div>{selectedRow?.flagsSupported !== false ? <button type="button" onClick={() => { closeMoreActions(); run(() => mark(selectedRow?.seen ? 'unread' : 'read')).catch(() => undefined); }}>{selectedRow?.seen ? 'Mark unread' : 'Mark read'}</button> : null}<button type="button" onClick={() => { closeMoreActions(); run(() => reply(true)).catch(() => undefined); }}>Reply all</button></div>
          </details>
        </div>
      </div> : <button type="button" className="email-reader-back" data-office-native-back={selected !== undefined ? '' : undefined} onClick={() => { setSelected(undefined); setDetail(undefined); setError(''); }}>← Back to messages</button>}
      {error && selected !== undefined ? <p className="email-alert error" role="alert">{error}</p> : null}
      {detail && selected !== undefined ? <article>
        <header><h3>{detail.subject || '(No subject)'}</h3><div className="email-message-meta"><p title={addresses(detail.from)}><strong>From</strong> {addresses(detail.from)}</p><time dateTime={detail.date}>{date(detail.date)}</time></div></header>
        <EmailMessageBody key={`${account}:${folder}:${String(selected)}`} detail={detail} account={account} folder={folder} uid={selected} loadImage={loadMessageImage} />
        {detail.attachments.length ? <ul className="email-files">{detail.attachments.map((file, index) => <li key={`${file.part}-${file.filename}`}><span>{file.filename} · {Math.ceil(file.size / 1024)} KiB</span><button type="button" onClick={() => { run(() => download(index, file.filename)).catch(() => undefined); }}>Download</button></li>)}</ul> : null}
        <div className="email-actions">
          <button type="button" className="email-reply-action" disabled={actionBusy} onClick={() => { run(() => reply(false)).catch(() => undefined); }}><span aria-hidden="true">↩</span> Reply</button>
          <button type="button" className="email-ai-draft-action" aria-busy={aiDraftBusy} disabled={actionBusy} onClick={() => { run(aiDraft).catch(() => undefined); }}><span aria-hidden="true">{aiDraftBusy ? '◌' : '✧'}</span><span aria-live="polite">{aiDraftBusy ? 'Drafting reply…' : 'AI draft reply'}</span></button>
        </div>
      </article> : selected !== undefined ? !error && <p role="status">Loading message…</p> : <div className="email-empty"><h3>Select a message</h3><p>Open a message to read, mark, reply or download attachments.</p></div>}
    </section>
    {manageFolders ? <MailFoldersDialog account={account} folders={folders} controller={props.controller} onClose={() => { setManageFolders(false); }} onChanged={refreshFolders} /> : null}
    <ConfirmDialog open={activeTrash !== undefined} title={`Move selected messages to ${activeTrash?.preview.target ?? 'Trash'}?`} confirmLabel="Confirm move" cancelLabel="Cancel" destructive busy={actionBusy} {...error ? { error } : {}}
      onClose={() => { setTrash(undefined); }} onConfirm={() => { run(confirmTrash).catch(() => undefined); }}>
      {activeTrash ? <><p>Move {activeTrash.preview.messages.length} selected {activeTrash.preview.messages.length === 1 ? 'message' : 'messages'} from {activeTrash.selection.folder}?</p><ul>{activeTrash.preview.messages.map(message => <li key={String(message.uid)}>{message.subject || '(No subject)'}</li>)}</ul><p>You can undo briefly after moving.</p></> : null}
    </ConfirmDialog>
    {activeMoved ? <div className="email-toast" role="status">Moved {activeMoved.result.count} messages to {activeMoved.result.target}. {activeMoved.result.undo ? <button type="button" onClick={() => { run(undo).catch(() => undefined); }}>Undo</button> : null}</div> : null}
  </div>;
}
