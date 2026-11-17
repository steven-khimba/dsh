import { createEmailClient, type EmailClient, type EmailDraft, type EmailDraftEdit, type EmailDraftFields, type EmailDraftList, type EmailDraftPreview, type EmailFolder, type EmailFolderOperation, type EmailFolderPreview, type EmailFolderResult, type EmailMailboxPage, type EmailMessage, type EmailMoveResult, type EmailTrashPreview, type EmailUid } from '../../adapters/email-client.js';

const AI_REPLY_SOURCE_BYTES = 48_000;
function boundedReplySource(value: string): { text: string; truncated: boolean } {
  const encoder = new TextEncoder();
  if (encoder.encode(value).length <= AI_REPLY_SOURCE_BYTES) return { text: value, truncated: false };
  let low = 0, high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (encoder.encode(value.slice(0, middle)).length <= AI_REPLY_SOURCE_BYTES) low = middle;
    else high = middle - 1;
  }
  return { text: value.slice(0, low), truncated: true };
}

export interface EmailBootstrap {
  readonly accounts: Awaited<ReturnType<EmailClient['accounts']>>;
  readonly drafts: EmailDraftList;
}

export interface EmailController {
  accounts(signal?: AbortSignal): ReturnType<EmailClient['accounts']>;
  bootstrap(signal?: AbortSignal): Promise<EmailBootstrap>;
  folders(account: string, signal?: AbortSignal): Promise<readonly EmailFolder[]>;
  createFolder(account: string, path: string, signal?: AbortSignal): Promise<EmailFolderResult>;
  renameFolder(account: string, path: string, newName: string, signal?: AbortSignal): Promise<EmailFolderResult>;
  previewFolder(account: string, path: string, operation: EmailFolderOperation, signal?: AbortSignal): Promise<EmailFolderPreview>;
  confirmFolder(account: string, path: string, operation: EmailFolderOperation, receipt: string, signal?: AbortSignal): Promise<EmailFolderResult>;
  mailbox(account: string, folder: string, filters?: { readonly offset?: number; readonly query?: string; readonly unreadOnly?: boolean }, signal?: AbortSignal): Promise<EmailMailboxPage>;
  read(account: string, folder: string, uid: EmailUid, signal?: AbortSignal): Promise<EmailMessage>;
  loadImage(account: string, folder: string, uid: EmailUid, image: string, allowRemote: boolean, signal?: AbortSignal): Promise<Blob>;
  mark(account: string, folder: string, uid: EmailUid, mark: 'read' | 'unread' | 'star' | 'unstar', signal?: AbortSignal): Promise<void>;
  aiReplyDraft(account: string, folder: string, uid: EmailUid, signal?: AbortSignal): Promise<EmailDraft>;
  replyDraft(account: string, folder: string, uid: EmailUid, replyAll: boolean, signal?: AbortSignal): Promise<EmailDraft>;
  downloadAttachment(account: string, folder: string, uid: EmailUid, index: number, signal?: AbortSignal): Promise<Blob>;
  previewTrash(account: string, folder: string, uids: readonly EmailUid[], uidValidity: number, signal?: AbortSignal): Promise<EmailTrashPreview>;
  confirmTrash(account: string, folder: string, receipt: string, signal?: AbortSignal): Promise<EmailMoveResult>;
  undoTrash(account: string, folder: string, receipt: string, signal?: AbortSignal): Promise<EmailMoveResult>;
  listDrafts(signal?: AbortSignal): Promise<EmailDraftList>;
  createDraft(fields: EmailDraftFields, signal?: AbortSignal): Promise<EmailDraft>;
  getDraft(id: string, signal?: AbortSignal): Promise<EmailDraft>;
  updateDraft(id: string, revision: number, fields: EmailDraftEdit, signal?: AbortSignal): Promise<EmailDraft>;
  uploadAttachment(id: string, revision: number, file: File, signal?: AbortSignal): Promise<EmailDraft>;
  previewDraft(id: string, revision: number, signal?: AbortSignal): Promise<EmailDraftPreview>;
  dismissPreview(signal?: AbortSignal): Promise<void>;
  sendDraft(id: string, preview: string, signal?: AbortSignal): Promise<EmailDraft>;
  scheduleDraft(id: string, preview: string, sendAt: string, signal?: AbortSignal): Promise<EmailDraft>;
  cancelSchedule(id: string, revision: number, signal?: AbortSignal): Promise<EmailDraft>;
  copyDraft(id: string, revision: number, signal?: AbortSignal): Promise<EmailDraft>;
  deleteDraft(id: string, revision: number, signal?: AbortSignal): Promise<void>;
  changeOrganisation(organisationId: string): Promise<void>;
  close(): Promise<void>;
}

export function createEmailController(options: {
  readonly organisationId: string;
  readonly workspaceId: string;
  readonly createClient?: (organisationId: string) => EmailClient;
}): EmailController {
  const clientFactory = options.createClient ?? ((organisationId: string) => createEmailClient({ organisationId, workspaceId: options.workspaceId }));
  let client = clientFactory(options.organisationId);
  let organisationId = options.organisationId;
  let context = new AbortController();
  let previewDraftId: string | undefined;
  let closed = false;
  const signalFor = (signal?: AbortSignal) => signal === undefined ? context.signal : AbortSignal.any([context.signal, signal]);
  const available = () => {
    if (closed) throw new Error('The email controller has been closed.');
  };
  const dismissPreview = async (signal?: AbortSignal) => {
    if (!previewDraftId) return;
    const id = previewDraftId;
    previewDraftId = undefined;
    await client.cancelPreview(id, signalFor(signal));
  };
  const retire = async (retired: EmailClient, previewId?: string) => {
    if (previewId === undefined) { retired.dispose(); return; }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(() => { controller.abort('email-preview-cleanup-timeout'); resolve(); }, 250);
    });
    const cleanup = retired.cancelPreview(previewId, controller.signal).catch(() => undefined);
    await Promise.race([cleanup, deadline]);
    if (timer !== undefined) clearTimeout(timer);
    controller.abort('email-preview-cleanup-complete');
    retired.dispose();
  };
  const accounts = (signal?: AbortSignal) => {
    available();
    return client.accounts(signalFor(signal));
  };
  const listDrafts = (signal?: AbortSignal) => {
    available();
    return client.listDrafts(signalFor(signal));
  };
  return {
    accounts,
    async bootstrap(signal) {
      const [accountList, drafts] = await Promise.all([accounts(signal), listDrafts(signal)]);
      return { accounts: accountList, drafts };
    },
    async folders(account, signal) {
      available();
      return (await client.folders(account, signalFor(signal))).folders;
    },
    createFolder(account, path, signal) {
      available();
      return client.createFolder(account, path, signalFor(signal));
    },
    renameFolder(account, path, newName, signal) {
      available();
      return client.renameFolder(account, path, newName, signalFor(signal));
    },
    previewFolder(account, path, operation, signal) {
      available();
      return client.previewFolder(account, path, operation, signalFor(signal));
    },
    confirmFolder(account, path, operation, receipt, signal) {
      available();
      return client.confirmFolder(account, path, operation, receipt, signalFor(signal));
    },
    mailbox(account, folder, filters, signal) {
      available();
      return client.list({ account, folder, ...filters }, signalFor(signal));
    },
    read(account, folder, uid, signal) {
      available();
      return client.read({ account, folder, uid }, signalFor(signal));
    },
    loadImage(account, folder, uid, image, allowRemote, signal) {
      available();
      return client.loadImage({ account, folder, uid, image, allowRemote }, signalFor(signal));
    },
    mark(account, folder, uid, mark, signal) {
      available();
      return client.mark({ account, folder, uid, mark }, signalFor(signal));
    },
    async aiReplyDraft(account, folder, uid, signal) {
      available();
      const operationSignal = signalFor(signal);
      const message = await client.read({ account, folder, uid }, operationSignal);
      if (!message.text.trim()) throw new Error('AI reply drafting needs a plain-text message body.');
      const source = boundedReplySource(message.text);
      const text = await client.proposeReply({
        subject: message.subject,
        from: message.from,
        to: message.to,
        date: message.date,
        text: source.text,
        truncated: message.truncated || source.truncated,
      }, operationSignal);
      // Generate first so a provider failure never leaves an empty reply draft.
      const reply = await client.replyDraft({ account, folder, uid, replyAll: false }, operationSignal);
      try {
        return await client.updateDraft(reply.id, reply.revision, {
          account: reply.account,
          to: reply.to,
          cc: reply.cc,
          subject: reply.subject,
          text,
          attachments: reply.attachments.map(attachment => attachment.id),
        }, operationSignal);
      } catch (error) {
        try {
          await client.deleteDraft(reply.id, reply.revision, operationSignal);
        } catch {
          throw new Error('The AI reply was generated but could not be saved. A blank reply draft may remain; no email was sent.', { cause: error });
        }
        throw new Error('The AI reply was generated but could not be saved. No email was sent.', { cause: error });
      }
    },
    replyDraft(account, folder, uid, replyAll, signal) {
      available();
      return client.replyDraft({ account, folder, uid, replyAll }, signalFor(signal));
    },
    downloadAttachment(account, folder, uid, index, signal) {
      available();
      return client.downloadAttachment({ account, folder, uid, index }, signalFor(signal));
    },
    previewTrash(account, folder, uids, uidValidity, signal) {
      available();
      return client.previewTrash({ account, folder, uids, uidValidity }, signalFor(signal));
    },
    confirmTrash(account, folder, receipt, signal) {
      available();
      return client.confirmTrash({ account, folder, receipt }, signalFor(signal));
    },
    undoTrash(account, folder, receipt, signal) {
      available();
      return client.undoTrash({ account, folder, receipt }, signalFor(signal));
    },
    listDrafts,
    createDraft(fields, signal) {
      available();
      return client.createDraft(fields, signalFor(signal));
    },
    getDraft(id, signal) {
      available();
      return client.getDraft(id, signalFor(signal));
    },
    updateDraft(id, revision, fields, signal) {
      available();
      return client.updateDraft(id, revision, fields, signalFor(signal));
    },
    uploadAttachment(id, revision, file, signal) {
      available();
      return client.uploadAttachment(id, revision, file, signalFor(signal));
    },
    async previewDraft(id, revision, signal) {
      available();
      if (previewDraftId && previewDraftId !== id) await dismissPreview(signal);
      const preview = await client.previewDraft(id, revision, signalFor(signal));
      previewDraftId = preview.draft.id;
      return preview;
    },
    dismissPreview,
    async sendDraft(id, preview, signal) {
      available();
      try { return await client.sendDraft(id, preview, signalFor(signal)); }
      finally { previewDraftId = undefined; }
    },
    async scheduleDraft(id, preview, sendAt, signal) {
      available();
      try { return await client.scheduleDraft(id, preview, sendAt, signalFor(signal)); }
      finally { previewDraftId = undefined; }
    },
    cancelSchedule(id, revision, signal) {
      available();
      return client.cancelSchedule(id, revision, signalFor(signal));
    },
    copyDraft(id, revision, signal) {
      available();
      return client.copyDraft(id, revision, signalFor(signal));
    },
    deleteDraft(id, revision, signal) {
      available();
      return client.deleteDraft(id, revision, signalFor(signal));
    },
    async changeOrganisation(nextOrganisationId) {
      available();
      if (nextOrganisationId === organisationId) return;
      const retired = client;
      const retiredPreview = previewDraftId;
      previewDraftId = undefined;
      context.abort('email-context-changed');
      context = new AbortController();
      organisationId = nextOrganisationId;
      client = clientFactory(nextOrganisationId);
      await retire(retired, retiredPreview);
    },
    async close() {
      if (closed) return;
      closed = true;
      const retired = client;
      const retiredPreview = previewDraftId;
      previewDraftId = undefined;
      context.abort('email-controller-closed');
      await retire(retired, retiredPreview);
    },
  };
}
