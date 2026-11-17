import { describe, expect, it, vi } from 'vitest';
import { createEmailController } from '../apps/frontend/src/features/email/controller.js';
import type { EmailClient, EmailDraft } from '../apps/frontend/src/adapters/email-client.js';

const draft: EmailDraft = { id: 'draft-1', revision: 1, account: 'default', to: 'buyer@example.test', cc: '', subject: 'Viewing', text: 'Thursday works.', attachments: [], state: 'draft', createdAt: '2026-11-12T10:00:00.000Z', updatedAt: '2026-11-12T10:00:00.000Z' };

function clientHarness() {
  const client = {
    accounts: vi.fn(async () => ({ accounts: [], defaultAccount: '' })),
    folders: vi.fn(async account => ({ account, folders: [] })),
    createFolder: vi.fn(async (_account, path) => ({ ok: true as const, action: 'create' as const, path })),
    renameFolder: vi.fn(async (_account, path, newName) => ({ ok: true as const, action: 'rename' as const, path, newName })),
    previewFolder: vi.fn(async (account, path, operation) => ({ receipt: 'folder-preview', expires: Date.now() + 90_000, account, path, operation, count: 0 })),
    confirmFolder: vi.fn(async (_account, path, operation) => (operation === 'delete'
      ? { ok: true as const, action: 'delete' as const, path }
      : { ok: true as const, action: 'purge' as const, path, count: 0 })),
    list: vi.fn(async input => ({ ...input, count: 0, uidValidity: 0, messages: [] })),
    read: vi.fn(),
    loadImage: vi.fn(async () => new Blob()),
    mark: vi.fn(async () => undefined),
    proposeReply: vi.fn(async (_input: Parameters<EmailClient['proposeReply']>[0]) => 'Hi,\n\nI will confirm the available viewing times shortly.\n\nKind regards'),
    replyDraft: vi.fn(async () => draft),
    downloadAttachment: vi.fn(async () => new Blob()),
    previewTrash: vi.fn(),
    confirmTrash: vi.fn(),
    undoTrash: vi.fn(),
    listDrafts: vi.fn(async () => ({ drafts: [draft], accounts: ['default'], attachmentLimits: { default: 1024 }, writable: true, schedulerActive: true })),
    createDraft: vi.fn(async () => draft),
    getDraft: vi.fn(async () => draft),
    updateDraft: vi.fn(async (_id: string, _revision: number, _fields: Parameters<EmailClient['updateDraft']>[2]) => draft),
    uploadAttachment: vi.fn(async () => draft),
    previewDraft: vi.fn(async () => ({ id: 'preview-1', draft, body: { text: draft.text }, from: { address: 'agent@example.test' }, matching: { blocked: false, rows: [] }, attachments: [], expiresAt: Date.now() + 60_000 })),
    cancelPreview: vi.fn(async () => undefined),
    sendDraft: vi.fn(async () => draft),
    scheduleDraft: vi.fn(async () => draft),
    cancelSchedule: vi.fn(async () => draft),
    copyDraft: vi.fn(async () => draft),
    deleteDraft: vi.fn(async () => undefined),
    changeOrganisation: vi.fn(),
    dispose: vi.fn(),
  } satisfies EmailClient;
  return client;
}

describe('frontend email controller', () => {
  it('loads only mailbox account metadata and local drafts at bootstrap', async () => {
    const client = clientHarness();
    const controller = createEmailController({ organisationId: 'org-a', workspaceId: 'workspace-a', createClient: () => client });
    await expect(controller.bootstrap()).resolves.toMatchObject({ drafts: { writable: true } });
    expect(client.accounts).toHaveBeenCalledOnce();
    expect(client.listDrafts).toHaveBeenCalledOnce();
  });

  it('generates before creating an editable reply draft and never sends it', async () => {
    const client = clientHarness();
    client.read.mockResolvedValueOnce({
      uid: 7, date: '2026-11-15T09:00:00.000Z', from: [{ name: 'Aoife', address: 'aoife@example.test' }],
      to: [{ address: 'agent@example.test' }], cc: [], subject: 'Viewing request', account: 'default', folder: 'INBOX',
      text: 'Could we arrange a viewing?', truncated: false, attachments: [],
    });
    client.updateDraft.mockImplementationOnce(async (_id, _revision, fields) => ({ ...draft, ...fields, attachments: draft.attachments, revision: 2 }));
    const controller = createEmailController({ organisationId: 'org-a', workspaceId: 'workspace-a', createClient: () => client });

    await expect(controller.aiReplyDraft('default', 'INBOX', 7)).resolves.toMatchObject({
      id: 'draft-1', revision: 2, text: expect.stringContaining('confirm the available viewing times'), state: 'draft',
    });
    expect(client.proposeReply).toHaveBeenCalledBefore(client.replyDraft);
    expect(client.updateDraft).toHaveBeenCalledWith('draft-1', 1, expect.objectContaining({
      account: 'default', subject: 'Viewing', attachments: [],
    }), expect.any(AbortSignal));
    expect(client.sendDraft).not.toHaveBeenCalled();
  });

  it('does not create a draft when generation fails and removes a blank draft when saving fails', async () => {
    const client = clientHarness();
    client.read.mockResolvedValue({
      uid: 7, date: '', from: [{ address: 'aoife@example.test' }], to: [], cc: [], subject: 'Viewing',
      account: 'default', folder: 'INBOX', text: 'Viewing?', truncated: false, attachments: [],
    });
    client.proposeReply.mockRejectedValueOnce(new Error('model unavailable'));
    const controller = createEmailController({ organisationId: 'org-a', workspaceId: 'workspace-a', createClient: () => client });
    await expect(controller.aiReplyDraft('default', 'INBOX', 7)).rejects.toThrow('model unavailable');
    expect(client.replyDraft).not.toHaveBeenCalled();

    client.proposeReply.mockResolvedValueOnce('Draft body');
    client.updateDraft.mockRejectedValueOnce(new Error('save failed'));
    await expect(controller.aiReplyDraft('default', 'INBOX', 7)).rejects.toThrow('could not be saved');
    expect(client.deleteDraft).toHaveBeenCalledWith('draft-1', 1, expect.any(AbortSignal));
    expect(client.sendDraft).not.toHaveBeenCalled();
  });

  it('bounds long message text and rejects an HTML-only message before generation', async () => {
    const client = clientHarness();
    client.read.mockResolvedValueOnce({
      uid: 7, date: '', from: [{ address: 'aoife@example.test' }], to: [], cc: [], subject: 'Viewing',
      account: 'default', folder: 'INBOX', text: '💬'.repeat(60_000), truncated: false, attachments: [],
    });
    const controller = createEmailController({ organisationId: 'org-a', workspaceId: 'workspace-a', createClient: () => client });
    await controller.aiReplyDraft('default', 'INBOX', 7);
    const source = client.proposeReply.mock.calls[0]?.[0];
    expect(source?.truncated).toBe(true);
    expect(new TextEncoder().encode(source?.text ?? '').length).toBeLessThanOrEqual(48_000);

    client.read.mockResolvedValueOnce({
      uid: 8, date: '', from: [{ address: 'aoife@example.test' }], to: [], cc: [], subject: 'HTML message',
      account: 'default', folder: 'INBOX', text: '', truncated: false,
      rich: { nodes: [{ tag: 'p', children: ['HTML only'] }], images: [], limited: false }, attachments: [],
    });
    client.proposeReply.mockClear();
    await expect(controller.aiReplyDraft('default', 'INBOX', 8)).rejects.toThrow('plain-text message body');
    expect(client.proposeReply).not.toHaveBeenCalled();
  });

  it('retires the old identity even when preview cleanup fails', async () => {
    const oldClient = clientHarness();
    const nextClient = clientHarness();
    oldClient.cancelPreview.mockRejectedValueOnce(new Error('runtime unavailable'));
    const createClient = vi.fn((organisationId: string) => organisationId === 'org-a' ? oldClient : nextClient);
    const controller = createEmailController({ organisationId: 'org-a', workspaceId: 'workspace-a', createClient });
    await controller.previewDraft(draft.id, draft.revision);
    await controller.changeOrganisation('org-b');
    expect(oldClient.cancelPreview).toHaveBeenCalledWith(draft.id, expect.any(AbortSignal));
    expect(oldClient.dispose).toHaveBeenCalledOnce();
    await controller.bootstrap();
    expect(nextClient.accounts).toHaveBeenCalledOnce();
  });

  it('switches local identity immediately and bounds stalled preview cleanup', async () => {
    vi.useFakeTimers();
    const oldClient = clientHarness();
    const nextClient = clientHarness();
    oldClient.cancelPreview.mockImplementationOnce(() => new Promise(() => { /* Intentionally stalled beyond the cleanup deadline. */ }));
    const createClient = vi.fn((organisationId: string) => organisationId === 'org-a' ? oldClient : nextClient);
    const controller = createEmailController({ organisationId: 'org-a', workspaceId: 'workspace-a', createClient });
    await controller.previewDraft(draft.id, draft.revision);
    const switching = controller.changeOrganisation('org-b');
    await controller.bootstrap();
    expect(nextClient.accounts).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(250);
    await switching;
    expect(oldClient.dispose).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it('blocks new work before close cleanup completes', async () => {
    vi.useFakeTimers();
    const client = clientHarness();
    client.cancelPreview.mockImplementationOnce(() => new Promise(() => { /* Intentionally stalled beyond the cleanup deadline. */ }));
    const createClient = vi.fn(() => client);
    const controller = createEmailController({ organisationId: 'org-a', workspaceId: 'workspace-a', createClient });
    await controller.previewDraft(draft.id, draft.revision);
    const closing = controller.close();
    await expect(controller.bootstrap()).rejects.toThrow('closed');
    await vi.advanceTimersByTimeAsync(250);
    await closing;
    await controller.close();
    expect(createClient).toHaveBeenCalledOnce();
    expect(client.dispose).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
});
