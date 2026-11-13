import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { EmailDraft, EmailDraftList } from '../../apps/frontend/src/adapters/email-client.js';
import type { EmailController } from '../../apps/frontend/src/features/email/controller.js';
import { EmailPage } from '../../apps/frontend/src/features/email/EmailPage.js';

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
const accountsDelay = parameters.get('slow') === '1' ? 2_000 : 0;
const draftsMode = parameters.get('drafts');
const controller = {
  async accounts() {
    if (accountsDelay > 0) await new Promise(resolve => { setTimeout(resolve, accountsDelay); });
    return { accounts: [], defaultAccount: '' };
  },
  async bootstrap() {
    if (accountsDelay > 0) await new Promise(resolve => { setTimeout(resolve, accountsDelay); });
    return { accounts: { accounts: [], defaultAccount: '' }, drafts: list() };
  },
  async listDrafts() {
    if (draftsMode === 'slow') await new Promise(resolve => { setTimeout(resolve, 2_000); });
    if (draftsMode === 'fail') throw new Error('Draft store unavailable.');
    return list();
  },
  async getDraft(id: string) {
    const draft = drafts.find(value => value.id === id);
    if (!draft) throw new Error('Draft not found.');
    return draft;
  },
  async createDraft() {
    createCalls += 1;
    const draft: EmailDraft = {
      id: `new-draft-${String(createCalls)}`, revision: 1, account: '', to: '', cc: '', subject: '', text: '',
      attachments: [], state: 'draft', createdAt: timestamp, updatedAt: timestamp,
    };
    drafts = [...drafts, draft];
    document.documentElement.dataset.createCalls = String(createCalls);
    return draft;
  },
  async close() {},
} as unknown as EmailController;
const factory = () => controller;
const root = document.querySelector('#root');
if (!(root instanceof HTMLElement)) throw new Error('Email proof root is missing.');
createRoot(root).render(<StrictMode><EmailPage organisationId="proof-org" createController={factory} /></StrictMode>);
