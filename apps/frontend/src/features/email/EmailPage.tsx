import { useCallback, useEffect, useState } from 'react';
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
  const [composing, setComposing] = useState(false);
  const [draftDirty, setDraftDirty] = useState(false);
  const [draftBusy, setDraftBusy] = useState(false);

  useEffect(() => {
    let active = true;
    const controller = createController({ organisationId });
    controller.bootstrap().then(value => {
      if (!active) return;
      setRuntime({ organisationId, controller });
      setAccounts(value.accounts.accounts);
      setDefaultAccount(value.accounts.defaultAccount);
      setDrafts(value.drafts);
    }).catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : 'Email could not load.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => {
      active = false;
      controller.close().catch(() => undefined);
    };
  }, [createController, organisationId]);

  const controller = runtime?.organisationId === organisationId ? runtime.controller : undefined;
  const compose = async () => {
    if (!controller || !confirmDraftDiscard(draftDirty, 'compose')) return;
    setError(''); setComposing(true);
    try {
      const draft = await controller.createDraft({ account: defaultAccount, to: '', cc: '', subject: '', text: '' });
      setRequestedDraft(draft.id);
      setTab('drafts');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'A draft could not be created.'); }
    finally { setComposing(false); }
  };
  const openDraft = (id: string) => { setRequestedDraft(id); setTab('drafts'); };
  const openInbox = () => {
    if (!confirmDraftDiscard(draftDirty, 'inbox')) return;
    setDraftDirty(false);
    setTab('mailbox');
  };
  const reportDraftDirty = useCallback((value: boolean) => { setDraftDirty(value); }, []);
  const reportDraftBusy = useCallback((value: boolean) => { setDraftBusy(value); }, []);

  if (loading) return <section className="email-page"><p role="status">Loading email…</p></section>;
  if (!controller || !drafts) return <section className="email-page"><h2>Email unavailable</h2><p role="alert">{error || 'The email runtime is unavailable.'}</p></section>;
  return <section className="email-page" aria-labelledby="email-title">
    <header className="email-page__header"><div><p className="email-eyebrow">Private workspace</p><h2 id="email-title">Email</h2></div><div className="email-actions"><button type="button" disabled={composing || draftBusy} onClick={openInbox}>Inbox</button><button type="button" disabled={composing || draftBusy} onClick={() => { setTab('drafts'); }}>Drafts</button><button type="button" className="primary" disabled={composing || draftBusy} onClick={() => { compose().catch(() => undefined); }}>{composing ? 'Creating…' : 'Compose'}</button></div></header>
    {error ? <p className="email-alert error" role="alert">{error}</p> : null}
    {tab === 'mailbox' ? accounts.length === 0
      ? <div className="email-empty"><h3>No mailbox connected</h3><p>Add and test an email account in the existing plugin configuration. Local drafts remain available.</p><button type="button" onClick={() => { setTab('drafts'); }}>Open local drafts</button></div>
      : <MailboxView controller={controller} accounts={accounts} defaultAccount={defaultAccount} onDraft={openDraft} />
      : <DraftsView controller={controller} initial={drafts} transitioning={composing} onDirtyChange={reportDraftDirty} onBusyChange={reportDraftBusy} {...(requestedDraft === undefined ? {} : { requestedDraft })} />}
  </section>;
}
