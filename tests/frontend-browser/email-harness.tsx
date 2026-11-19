import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { EmailDraft, EmailDraftList } from '../../apps/frontend/src/adapters/email-client.js';
import type { EmailController } from '../../apps/frontend/src/features/email/controller.js';
import { EmailPage } from '../../apps/frontend/src/features/email/EmailPage.js';
import { Dialog, DialogActivityProvider } from '../../apps/frontend/src/shared/Dialog.js';

const timestamp = '2026-11-12T12:00:00.000Z';
const storedDraft: EmailDraft = {
  id: 'stored-draft', revision: 1, account: '', to: '', cc: '', subject: 'Saved subject', text: 'Saved text',
  attachments: [], state: 'draft', createdAt: timestamp, updatedAt: timestamp,
};
let drafts: EmailDraft[] = [storedDraft];
let createCalls = 0;

const list = (): EmailDraftList => ({
  drafts, accounts: [], attachmentLimits: {}, writable: true, schedulerActive: false,
});
const parameters = new URLSearchParams(location.search);
const mailboxMode = parameters.has('mailbox');
const multiAccountMode = parameters.has('multi-account');
const accountsDelay = parameters.get('slow') === '1' ? 2_000 : 0;
const draftsMode = parameters.get('drafts');
const controller = {
  async accounts() {
    if (accountsDelay > 0) await new Promise(resolve => { setTimeout(resolve, accountsDelay); });
    if (parameters.has('accounts-fail') && document.documentElement.dataset.accountsRecovered !== '1') throw new Error('Mailbox service unavailable.');
    return mailboxMode ? {
      accounts: multiAccountMode
        ? [{ name: 'proof', user: 'proof@example.test', incoming: 'imap', trashSupported: false }, { name: 'second', user: 'second@example.test', incoming: 'imap', trashSupported: false }]
        : [{ name: 'proof', user: 'proof@example.test', incoming: 'imap', trashSupported: false }],
      defaultAccount: 'proof',
    } : { accounts: [], defaultAccount: '' };
  },
  async bootstrap() {
    if (accountsDelay > 0) await new Promise(resolve => { setTimeout(resolve, accountsDelay); });
    return { accounts: { accounts: [], defaultAccount: '' }, drafts: list() };
  },
  async listDrafts() {
    document.documentElement.dataset.draftReads = String(Number(document.documentElement.dataset.draftReads ?? '0') + 1);
    if (draftsMode === 'slow') await new Promise(resolve => { setTimeout(resolve, 2_000); });
    if (draftsMode === 'fail') throw new Error('Draft store unavailable.');
    return list();
  },
  async folders() {
    return [{ path: 'INBOX', name: 'Inbox', specialUse: '\\Inbox' }, { path: 'Archive', name: 'Archive' }];
  },
  async mailbox(account: string, folder: string, options: { readonly query?: string; readonly unreadOnly?: boolean }) {
    document.documentElement.dataset.mailboxReads = String(Number(document.documentElement.dataset.mailboxReads ?? '0') + 1);
    document.documentElement.dataset.mailboxRequest = JSON.stringify({ account, folder, query: options.query ?? '', unreadOnly: options.unreadOnly === true });
    return {
      account, folder, uidValidity: 1, count: 1, hasMore: false,
      messages: [{ uid: 1, subject: options.query ? `Result for ${options.query}` : 'Viewing request', from: [{ name: 'Aoife', address: 'aoife@example.test' }], to: [], date: timestamp, seen: !options.unreadOnly, flagged: false, flagsSupported: true }, ...(parameters.has('reopen-proof') ? [{ uid: 2, subject: 'Second message', from: [], to: [], date: timestamp, seen: true, flagged: false, flagsSupported: true }] : [])],
    };
  },
  async read(_account: string, _folder: string, uid: number) {
    if (parameters.has('read-fail')) throw new Error('Message unavailable.');
    return { uid, subject: uid === 2 ? 'Second message' : 'Viewing request', from: [{ name: 'Aoife', address: 'aoife@example.test' }], to: [], date: timestamp, text: uid === 2 ? 'Second message body' : 'Can I arrange a viewing?', attachments: [] };
  },
  async getDraft(id: string) {
    const draft = drafts.find(value => value.id === id);
    if (!draft) throw new Error('Draft not found.');
    return draft;
  },
  async createDraft(fields: { readonly account: string; readonly to: string; readonly cc: string; readonly subject: string; readonly text: string; readonly html?: string; readonly sendAt?: string }) {
    createCalls += 1;
    const draft: EmailDraft = {
      id: `new-draft-${String(createCalls)}`, revision: 1, account: fields.account, to: fields.to, cc: fields.cc, subject: fields.subject, text: fields.text,
      ...(fields.html === undefined ? {} : { html: fields.html }),
      ...(fields.sendAt === undefined ? {} : { sendAt: fields.sendAt }),
      attachments: [], state: 'draft', createdAt: timestamp, updatedAt: timestamp,
    };
    drafts = [...drafts, draft];
    document.documentElement.dataset.createCalls = String(createCalls);
    document.documentElement.dataset.createdAccount = fields.account;
    return draft;
  },
  async replyDraft(account: string, folder: string, uid: number, replyAll: boolean) {
    createCalls += 1;
    const draft: EmailDraft = {
      id: `reply-draft-${String(createCalls)}`, revision: 1, account, to: replyAll ? 'aoife@example.test, team@example.test' : 'aoife@example.test', cc: '', subject: 'Re: Viewing request', text: '',
      attachments: [], state: 'draft', createdAt: timestamp, updatedAt: timestamp, reply: { folder, uid, mode: replyAll ? 'reply-all' : 'reply' },
    };
    drafts = [...drafts, draft];
    return draft;
  },
  async aiReplyDraft(account: string, folder: string, uid: number) {
    createCalls += 1;
    const draft: EmailDraft = {
      id: `ai-reply-draft-${String(createCalls)}`, revision: 1, account, to: 'aoife@example.test', cc: '', subject: 'Re: Viewing request',
      text: 'Hi Aoife,\n\nThank you for your message. We would be happy to arrange a viewing. I will confirm the available times shortly.\n\nKind regards,\nEmma',
      attachments: [], state: 'draft', createdAt: timestamp, updatedAt: timestamp, reply: { folder, uid, mode: 'reply' },
    };
    drafts = [...drafts, draft];
    document.documentElement.dataset.aiDraftCalls = String(Number(document.documentElement.dataset.aiDraftCalls ?? '0') + 1);
    return draft;
  },
  async previewDraft(id: string) {
    const draft = drafts.find(value => value.id === id);
    if (!draft) throw new Error('Draft not found.');
    return {
      id: `preview-${id}`,
      draft,
      body: { text: parameters.get('send') === 'rejected' ? `${draft.text}\n\n`.repeat(60) : draft.text },
      from: { address: 'proof@example.test', name: 'Proof Agent' },
      matching: { blocked: false, rows: [] },
      attachments: parameters.has('preview-attachment') ? [{ id: 'proof-attachment', filename: 'Viewing notes.pdf', size: 8, sha256: '0'.repeat(64) }] : [],
      expiresAt: Date.now() + 60_000,
    };
  },
  async sendDraft(id: string) {
    const draft = drafts.find(value => value.id === id);
    if (!draft) throw new Error('Draft not found.');
    if (parameters.get('send') === 'rejected') throw new Error('The mail server rejected the request.');
    const sent: EmailDraft = {
      ...draft,
      revision: draft.revision + 1,
      state: 'sent',
      updatedAt: timestamp,
      receipt: { account: draft.account, messageId: 'proof-message', accepted: ['buyer@example.test'], rejected: [], response: '250 accepted' },
    };
    drafts = drafts.map(value => value.id === id ? sent : value);
    if (parameters.get('send') === 'lost-sent') throw new Error('Connection closed before the response arrived.');
    return sent;
  },
  async deleteDraft(id: string, revision: number) {
    const draft = drafts.find(value => value.id === id);
    if (!draft || draft.revision !== revision) throw new Error('Draft changed.');
    drafts = drafts.filter(value => value.id !== id);
  },
  async close() { document.documentElement.dataset.controllerCloses = String(Number(document.documentElement.dataset.controllerCloses ?? '0') + 1); },
} as unknown as EmailController;
const factory = () => controller;
const root = document.querySelector('#root');
if (!(root instanceof HTMLElement)) throw new Error('Email proof root is missing.');

function RetainedDialogProof() {
  const [active, setActive] = useState(false);
  const [draft, setDraft] = useState('');
  const [backgroundActions, setBackgroundActions] = useState(0);
  useEffect(() => {
    const sync = () => { setActive(location.hash === '#email'); };
    window.addEventListener('popstate', sync);
    if (!location.hash) {
      history.replaceState(null, '', `${location.pathname}${location.search}#background`);
      history.pushState(null, '', `${location.pathname}${location.search}#email`);
    }
    sync();
    return () => { window.removeEventListener('popstate', sync); };
  }, []);
  return <DialogActivityProvider active={active}>
    <main>
      <button type="button" onClick={() => { setBackgroundActions(value => value + 1); }}>Use background panel</button>
      <output aria-label="Background actions">{backgroundActions}</output>
      <div hidden={!active} inert={!active}>
        <Dialog open title="Retained email draft" onClose={() => undefined}>
          <label>Draft message<textarea value={draft} onChange={event => { setDraft(event.currentTarget.value); }} /></label>
        </Dialog>
      </div>
    </main>
  </DialogActivityProvider>;
}

function EmailProof() {
  const [requestKey, setRequestKey] = useState(0);
  return <>{parameters.has('reopen-proof') ? <button type="button" onClick={() => { setRequestKey(value => value + 1); }}>Open linked A</button> : null}<EmailPage organisationId="proof-org" workspaceId="proof-workspace" createController={factory} {...(parameters.has('shared') ? { addresses: [{ id: 'sales', label: 'Sales', address: 'sales@example.test' }], selectedMailboxId: 'sales' } : {})} {...(parameters.get('requested-message') ? { requestedMessageId: parameters.get('requested-message')!, requestedMessageKey: String(requestKey) } : {})} /></>;
}

createRoot(root).render(<StrictMode>{parameters.has('retained-dialog')
  ? <RetainedDialogProof />
  : <EmailProof />}</StrictMode>);
