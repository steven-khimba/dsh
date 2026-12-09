import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgencyEmailAddress } from '../../adapters/agency-email-client.js';
import type { EmailAccount, EmailDraftList, EmailFolder } from '../../adapters/email-client.js';
import type { FeatureProps } from '../../contracts/application.js';
type TodoCaptureInput = Parameters<NonNullable<FeatureProps['onAddTodo']>>[0];
import { ConfirmDialog } from '../../shared/Dialog.js';
import { GhostIconButton } from '../../shared/GhostIconButton.js';
import { createEmailController, type EmailController } from './controller.js';
import { DraftsView } from './DraftsView.js';
import { MailboxView } from './MailboxView.js';
import { SharedMailboxView } from './SharedMailboxView.js';
import './email.css';

export interface EmailPageProps {
  readonly requestedMessageId?: string;
  readonly requestedMessageKey?: string;
  readonly forceDemo?: boolean;
  readonly onAddTodo?: (input: TodoCaptureInput) => void;
  readonly organisationId: string;
  readonly workspaceId: string;
  readonly addresses?: readonly AgencyEmailAddress[];
  readonly selectedMailboxId?: string;
  readonly directoryLoading?: boolean;
  readonly directoryError?: string;
  readonly createController?: (options: { readonly organisationId: string; readonly workspaceId: string }) => EmailController;
}

export type DraftDiscardDestination = 'compose' | 'inbox';

export function discardUnsavedDraftMessage(destination: DraftDiscardDestination): string {
  return destination === 'compose'
    ? 'Discard unsaved edits and create a new draft?'
    : 'Discard unsaved edits and open the inbox?';
}

function DemoEmailPage({ organisationId, workspaceId, onAddTodo, requestedMessageId, requestedMessageKey, createController = createEmailController }: Pick<EmailPageProps, 'organisationId' | 'workspaceId' | 'createController' | 'onAddTodo' | 'requestedMessageId' | 'requestedMessageKey'>) {
  const [runtime, setRuntime] = useState<{ readonly organisationId: string; readonly workspaceId: string; readonly controller: EmailController }>();
  const [accounts, setAccounts] = useState<readonly EmailAccount[]>([]);
  const [defaultAccount, setDefaultAccount] = useState('');
  const [activeAccount, setActiveAccount] = useState('');
  const [drafts, setDrafts] = useState<EmailDraftList>();
  const [requestedDraft, setRequestedDraft] = useState<string>();
  const [tab, setTab] = useState<'mailbox' | 'drafts'>('mailbox');
  const [folders, setFolders] = useState<readonly EmailFolder[]>([]);
  const [requestedFolder, setRequestedFolder] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [draftsError, setDraftsError] = useState('');
  const [draftDirty, setDraftDirty] = useState(false);
  const [pendingDiscard, setPendingDiscard] = useState<{ readonly destination: DraftDiscardDestination; readonly folder?: string }>();
  const [draftBusy, setDraftBusy] = useState(false);
  const [startupAttempt, setStartupAttempt] = useState(0);
  const draftsRequest = useRef<Promise<EmailDraftList> | undefined>(undefined);
  const draftsAbort = useRef<AbortController | undefined>(undefined);
  const composeAbort = useRef<AbortController | undefined>(undefined);
  const runtimeGeneration = useRef(0);
  const composeGeneration = useRef<number | undefined>(undefined);

  useEffect(() => {
    let active = true;
    const generation = ++runtimeGeneration.current;
    const controller = createController({ organisationId, workspaceId });
    draftsRequest.current = undefined;
    composeGeneration.current = undefined;
    composeAbort.current?.abort();
    composeAbort.current = undefined;
    controller.accounts().then(value => {
      if (!active) return;
      setDraftBusy(false);
      setRuntime({ organisationId, workspaceId, controller });
      setDrafts(undefined);
      setDraftsError('');
      setAccounts(value.accounts);
      setDefaultAccount(value.defaultAccount);
      setActiveAccount(value.accounts.some(account => account.name === value.defaultAccount)
        ? value.defaultAccount
        : value.accounts[0]?.name ?? '');
    }).catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : 'Email could not load.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => {
      active = false;
      draftsAbort.current?.abort();
      composeAbort.current?.abort();
      if (runtimeGeneration.current === generation) runtimeGeneration.current += 1;
      controller.close().catch(() => undefined);
    };
  }, [createController, organisationId, startupAttempt, workspaceId]);

  const controller = runtime?.organisationId === organisationId && runtime.workspaceId === workspaceId ? runtime.controller : undefined;
  const retryStartup = () => {
    setLoading(true);
    setError('');
    setStartupAttempt(value => value + 1);
  };
  const loadDrafts = useCallback(async () => {
    if (!controller) throw new Error('Email is unavailable.');
    if (drafts) return drafts;
    const existing = draftsRequest.current;
    if (existing) return existing;
    const generation = runtimeGeneration.current;
    const abort = new AbortController();
    draftsAbort.current = abort;
    setDraftsError('');
    const request = controller.listDrafts(abort.signal).then(value => {
      if (runtimeGeneration.current === generation && !abort.signal.aborted) setDrafts(value);
      return value;
    }).catch((reason: unknown) => {
      if (runtimeGeneration.current === generation && !abort.signal.aborted) setDraftsError(reason instanceof Error ? reason.message : 'Drafts could not load.');
      throw reason;
    }).finally(() => {
      if (draftsRequest.current === request) {
        draftsRequest.current = undefined;
        draftsAbort.current = undefined;
      }
    });
    draftsRequest.current = request;
    return request;
  }, [controller, drafts]);
  const showDrafts = () => {
    setTab('drafts');
    loadDrafts().catch(() => undefined);
  };
  const openDraft = (id: string) => { setRequestedDraft(id); setTab('drafts'); loadDrafts().catch(() => undefined); };
  const compose = async () => {
    if (!controller || composeGeneration.current !== undefined) return;
    if (draftDirty) { setPendingDiscard({ destination: 'compose' }); return; }
    await createDraft();
  };
  const createDraft = async () => {
    if (!controller) return;
    const generation = runtimeGeneration.current;
    const abort = new AbortController();
    composeGeneration.current = generation;
    composeAbort.current = abort;
    setDraftBusy(true);
    setError('');
    let openedDraft = false;
    try {
      const account = activeAccount || defaultAccount || accounts[0]?.name || '';
      const draft = await controller.createDraft({ account, to: '', cc: '', subject: '', text: '' }, abort.signal);
      const list = await controller.listDrafts(abort.signal);
      if (abort.signal.aborted || runtimeGeneration.current !== generation || composeGeneration.current !== generation) return;
      setDrafts(list);
      setDraftsError('');
      setRequestedDraft(draft.id);
      setDraftDirty(false);
      setTab('drafts');
      openedDraft = true;
    } catch (reason) {
      if (!abort.signal.aborted && runtimeGeneration.current === generation && composeGeneration.current === generation)
        setError(reason instanceof Error ? reason.message : 'A new draft could not be created.');
    } finally {
      if (composeGeneration.current === generation) {
        composeAbort.current = undefined;
        setDraftBusy(false);
        if (openedDraft) setTimeout(() => {
          if (composeGeneration.current === generation) composeGeneration.current = undefined;
        }, 0);
        else composeGeneration.current = undefined;
      }
    }
  };
  const leaveToInbox = (folder = '') => {
    draftsAbort.current?.abort();
    draftsAbort.current = undefined;
    draftsRequest.current = undefined;
    setDrafts(undefined);
    setDraftsError('');
    setRequestedDraft(undefined);
    setDraftDirty(false);
    setRequestedFolder(folder);
    setTab('mailbox');
  };
  const openInbox = (folder = '') => {
    if (draftDirty) { setPendingDiscard({ destination: 'inbox', folder }); return; }
    leaveToInbox(folder);
  };
  const reportDraftDirty = useCallback((value: boolean) => { setDraftDirty(value); }, []);
  const reportDraftBusy = useCallback((value: boolean) => { setDraftBusy(value); }, []);

  const composeButton = <GhostIconButton className="email-toolbar-labelled-action" icon="compose" label="Compose" disabled={!controller || draftBusy} onClick={event => { if (event.detail > 1) return; compose().catch(() => undefined); }} />;

  return <section className="email-page" aria-label="Email" aria-busy={loading}>
    {!loading && controller && tab === 'drafts' ? <div className="email-mailbox-toolbar" aria-label="Mailbox controls">
      <GhostIconButton icon="left" label="Back to mailbox" data-office-native-back="" disabled={draftBusy} onClick={() => { openInbox(); }} />
      <label className="email-toolbar-select"><select aria-label="Folder" value="local-drafts" disabled={draftBusy} onChange={event => { if (event.target.value.startsWith('folder:')) openInbox(event.target.value.slice(7)); }}>
        {folders.length ? folders.map(item => <option key={item.path} value={`folder:${item.path}`}>{item.name}</option>) : <option value="folder:">Inbox</option>}
        <option value="local-drafts">Local drafts</option>
      </select></label>
      <span className="email-toolbar-spacer" />{composeButton}
    </div> : null}
    {!loading && controller && tab === 'mailbox' && accounts.length === 0 ? <div className="email-mailbox-toolbar" aria-label="Mailbox controls">
      <label className="email-toolbar-select"><select aria-label="Folder" value="inbox" onChange={event => { if (event.target.value === 'local-drafts') showDrafts(); }}><option value="inbox">Inbox</option><option value="local-drafts">Local drafts</option></select></label>
      <span className="email-toolbar-spacer" />{composeButton}
    </div> : null}
    {error ? <p className="email-alert error" role="alert">{error}</p> : null}
    {loading ? <div className="email-empty"><p role="status">Loading your email…</p></div>
      : !controller ? <div className="email-empty"><h3>Email unavailable</h3>{error ? null : <p>The email runtime is unavailable.</p>}<button type="button" onClick={retryStartup}>Try again</button></div>
      : tab === 'mailbox' ? accounts.length === 0
      ? <div className="email-empty"><h3>No mailbox connected</h3><p>Add and test an email account in the existing plugin configuration. Local drafts remain available.</p><button type="button" onClick={showDrafts}>Open local drafts</button></div>
      : <MailboxView controller={controller} accounts={accounts} account={activeAccount || defaultAccount || accounts[0]?.name || ''} onAccountChange={setActiveAccount} onDraft={openDraft} onShowDrafts={showDrafts} onFoldersChange={setFolders} requestedFolder={requestedFolder} composeButton={composeButton} {...requestedMessageId ? { requestedMessageId } : {}} {...requestedMessageKey ? { requestedMessageKey } : {}} {...onAddTodo ? { onAddTodo } : {}} />
      : drafts ? <DraftsView controller={controller} workspaceId={workspaceId} initial={drafts} onDirtyChange={reportDraftDirty} onBusyChange={reportDraftBusy} {...(requestedDraft === undefined ? {} : { requestedDraft })} />
      : <div className="email-empty">{draftsError ? <><h3>Drafts unavailable</h3><p className="email-alert error" role="alert">{draftsError}</p><button type="button" onClick={showDrafts}>Try again</button></> : <p role="status">Loading drafts…</p>}</div>}
    <ConfirmDialog open={pendingDiscard !== undefined} title="Discard unsaved edits?" confirmLabel="Discard edits" destructive busy={draftBusy} onClose={() => { setPendingDiscard(undefined); }} onConfirm={() => {
      const pending = pendingDiscard;
      setPendingDiscard(undefined);
      if (pending?.destination === 'compose') createDraft().catch(() => undefined);
      else if (pending) leaveToInbox(pending.folder ?? '');
    }}><p>{pendingDiscard ? discardUnsavedDraftMessage(pendingDiscard.destination) : ''}</p></ConfirmDialog>
  </section>;
}

/** Agency addresses use the user's Microsoft grant; the fictional demo runtime is never opened for them. */
export function EmailPage({ organisationId, workspaceId, addresses = [], selectedMailboxId, directoryLoading = false, directoryError = '', createController, onAddTodo, requestedMessageId, requestedMessageKey, forceDemo }: EmailPageProps) {
  if (directoryLoading) return <section className="email-page" aria-label="Email" aria-busy="true"><div className="email-empty"><p role="status">Loading agency email addresses…</p></div></section>;
  if (directoryError) return <section className="email-page" aria-label="Email"><p className="email-alert error" role="alert">{directoryError}</p></section>;
  if (addresses.length === 0 || forceDemo) return <DemoEmailPage organisationId={organisationId} workspaceId={workspaceId} {...(createController ? { createController } : {})} {...requestedMessageId ? { requestedMessageId } : {}} {...requestedMessageKey ? { requestedMessageKey } : {}} {...onAddTodo ? { onAddTodo } : {}} />;
  const mailbox = selectedMailboxId ? addresses.find(item => item.id === selectedMailboxId) : addresses[0];
  if (!mailbox) return <section className="email-page" aria-label="Email"><div className="email-empty"><h3>Mailbox unavailable</h3><p>This address is no longer configured for the agency.</p></div></section>;
  return <SharedMailboxView key={`${organisationId}:${mailbox.id}`} organisationId={organisationId} mailbox={mailbox} {...requestedMessageId ? { requestedMessageId } : {}} {...requestedMessageKey ? { requestedMessageKey } : {}} {...onAddTodo ? { onAddTodo } : {}} />;
}
