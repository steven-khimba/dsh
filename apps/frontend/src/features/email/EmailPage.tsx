import { useCallback, useEffect, useRef, useState } from 'react';
import type { EmailAccount, EmailDraftList } from '../../adapters/email-client.js';
import { createEmailController, type EmailController } from './controller.js';
import { DraftsView } from './DraftsView.js';
import { MailboxView } from './MailboxView.js';
import './email.css';

export interface EmailPageProps {
  readonly organisationId: string;
  readonly createController?: (options: { readonly organisationId: string }) => EmailController;
}

export function confirmDraftDiscard(
  dirty: boolean,
  destination: 'compose' | 'inbox',
  confirm: (message: string) => boolean = message => window.confirm(message),
): boolean {
  if (!dirty) return true;
  return confirm(destination === 'compose'
    ? 'Discard unsaved edits and create a new draft?'
    : 'Discard unsaved edits and open the inbox?');
}

export function EmailPage({ organisationId, createController = createEmailController }: EmailPageProps) {
  const [runtime, setRuntime] = useState<{ readonly organisationId: string; readonly controller: EmailController }>();
  const [accounts, setAccounts] = useState<readonly EmailAccount[]>([]);
  const [defaultAccount, setDefaultAccount] = useState('');
  const [drafts, setDrafts] = useState<EmailDraftList>();
  const [requestedDraft, setRequestedDraft] = useState<string>();
  const [tab, setTab] = useState<'mailbox' | 'drafts'>('mailbox');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [draftsLoading, setDraftsLoading] = useState(false);
  const [draftsError, setDraftsError] = useState('');
  const [composing, setComposing] = useState(false);
  const [draftDirty, setDraftDirty] = useState(false);
  const [draftBusy, setDraftBusy] = useState(false);
  const [startupAttempt, setStartupAttempt] = useState(0);
  const draftsRequest = useRef<Promise<EmailDraftList> | undefined>(undefined);
  const draftsAbort = useRef<AbortController | undefined>(undefined);
  const runtimeGeneration = useRef(0);

  useEffect(() => {
    let active = true;
    const generation = ++runtimeGeneration.current;
    const controller = createController({ organisationId });
    draftsRequest.current = undefined;
    controller.accounts().then(value => {
      if (!active) return;
      setRuntime({ organisationId, controller });
      setDrafts(undefined);
      setDraftsError('');
      setAccounts(value.accounts);
      setDefaultAccount(value.defaultAccount);
    }).catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : 'Email could not load.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => {
      active = false;
      draftsAbort.current?.abort();
      if (runtimeGeneration.current === generation) runtimeGeneration.current += 1;
      controller.close().catch(() => undefined);
    };
  }, [createController, organisationId, startupAttempt]);

  const controller = runtime?.organisationId === organisationId ? runtime.controller : undefined;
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
    setDraftsLoading(true);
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
        if (runtimeGeneration.current === generation) setDraftsLoading(false);
      }
    });
    draftsRequest.current = request;
    return request;
  }, [controller, drafts]);
  const showDrafts = () => {
    setTab('drafts');
    loadDrafts().catch(() => undefined);
  };
  const compose = async () => {
    if (!controller || !confirmDraftDiscard(draftDirty, 'compose')) return;
    setError(''); setComposing(true);
    try {
      const draft = await controller.createDraft({ account: defaultAccount, to: '', cc: '', subject: '', text: '' });
      setRequestedDraft(draft.id);
      setTab('drafts');
      loadDrafts().catch(() => undefined);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'A draft could not be created.'); }
    finally { setComposing(false); }
  };
  const openDraft = (id: string) => { setRequestedDraft(id); setTab('drafts'); loadDrafts().catch(() => undefined); };
  const openInbox = () => {
    if (!confirmDraftDiscard(draftDirty, 'inbox')) return;
    draftsAbort.current?.abort();
    draftsAbort.current = undefined;
    draftsRequest.current = undefined;
    setDrafts(undefined);
    setDraftsLoading(false);
    setDraftsError('');
    setRequestedDraft(undefined);
    setDraftDirty(false);
    setTab('mailbox');
  };
  const reportDraftDirty = useCallback((value: boolean) => { setDraftDirty(value); }, []);
  const reportDraftBusy = useCallback((value: boolean) => { setDraftBusy(value); }, []);

  const actionsDisabled = loading || !controller || composing || draftBusy;
  return <section className="email-page" aria-labelledby="email-title" aria-busy={loading}>
    <header className="email-page__header"><div><p className="email-eyebrow">Private workspace</p><h2 id="email-title">Email</h2></div><div className="email-actions"><button type="button" disabled={actionsDisabled} onClick={openInbox}>Inbox</button><button type="button" disabled={actionsDisabled || draftsLoading} onClick={showDrafts}>Drafts</button><button type="button" className="primary" disabled={actionsDisabled} onClick={() => { compose().catch(() => undefined); }}>{composing ? 'Creating…' : 'Compose'}</button></div></header>
    {error ? <p className="email-alert error" role="alert">{error}</p> : null}
    {loading ? <div className="email-empty"><p role="status">Loading your email…</p></div>
      : !controller ? <div className="email-empty"><h3>Email unavailable</h3>{error ? null : <p>The email runtime is unavailable.</p>}<button type="button" onClick={retryStartup}>Try again</button></div>
      : tab === 'mailbox' ? accounts.length === 0
      ? <div className="email-empty"><h3>No mailbox connected</h3><p>Add and test an email account in the existing plugin configuration. Local drafts remain available.</p><button type="button" onClick={showDrafts}>Open local drafts</button></div>
      : <MailboxView controller={controller} accounts={accounts} defaultAccount={defaultAccount} onDraft={openDraft} />
      : drafts ? <DraftsView controller={controller} initial={drafts} transitioning={composing} onDirtyChange={reportDraftDirty} onBusyChange={reportDraftBusy} {...(requestedDraft === undefined ? {} : { requestedDraft })} />
      : <div className="email-empty">{draftsError ? <><h3>Drafts unavailable</h3><p className="email-alert error" role="alert">{draftsError}</p><button type="button" onClick={showDrafts}>Try again</button></> : <p role="status">Loading drafts…</p>}</div>}
  </section>;
}
