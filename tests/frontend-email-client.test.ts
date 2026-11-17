import { describe, expect, it, vi } from 'vitest';
import { createEmailClient, emailPreviewAttachmentUrl } from '../apps/frontend/src/adapters/email-client.js';

const ok = (value: unknown) => Response.json({ ok: true, value });

describe('frontend email client', () => {
  it('uses only the native mailbox route and required carrier headers', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_path, init) => {
      const body = JSON.parse(String(init?.body)) as { action: string };
      expect(body.action).toBe('accounts');
      return ok({ accounts: [{ name: 'default', user: 'agent@example.test', api: true, incoming: 'agentmail', trashSupported: false }], defaultAccount: 'default' });
    });
    const client = createEmailClient({ organisationId: 'org-a', workspaceId: 'workspace-a', fetchImpl });
    await expect(client.accounts()).resolves.toMatchObject({ defaultAccount: 'default' });
    expect(fetchImpl).toHaveBeenCalledWith('/api/dsh-email/mailbox', expect.objectContaining({ method: 'POST', credentials: 'same-origin' }));
    const headers = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers);
    expect(headers.get('x-dsh-email-mailbox')).toBe('1');
    expect(headers.get('x-office-organisation')).toBe('org-a');
    expect(headers.get('x-office-workspace-id')).toBe('workspace-a');
    expect('send' in client).toBe(false);
  });

  it('retains workspace and receipt identities on ordinary attachment links', () => {
    const url = new URL(emailPreviewAttachmentUrl('workspace-a', 'preview&1', 'file=2'), 'https://office.example.com');
    expect(url.pathname).toBe('/api/dsh-email/drafts');
    expect(Object.fromEntries(url.searchParams)).toEqual({ workspace: 'workspace-a', preview: 'preview&1', attachment: 'file=2' });
  });

  it('requests a bounded same-origin AI proposal without creating or sending a draft', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (path, init) => {
      expect(path).toBe('/api/email/ai-reply');
      expect(JSON.parse(String(init?.body))).toMatchObject({ subject: 'Viewing request', text: 'Could we arrange a viewing?', truncated: false });
      return Response.json({ text: 'Hi Aoife,\n\nI will confirm the available times shortly.' }, { headers: { 'cache-control': 'no-store' } });
    });
    const client = createEmailClient({ organisationId: 'org-a', workspaceId: 'workspace-a', fetchImpl });
    await expect(client.proposeReply({
      subject: 'Viewing request', from: [{ address: 'aoife@example.test' }], to: [{ address: 'agent@example.test' }],
      date: '2026-11-15T09:00:00.000Z', text: 'Could we arrange a viewing?', truncated: false,
    })).resolves.toContain('confirm the available times');
    expect(fetchImpl).toHaveBeenCalledWith('/api/email/ai-reply', expect.objectContaining({ method: 'POST', credentials: 'same-origin' }));
    const headers = new Headers(fetchImpl.mock.calls[0]?.[1]?.headers);
    expect(headers.get('x-office-organisation')).toBe('org-a');
  });

  it('exposes draft creation and preview without exposing send or rules', async () => {
    const draft = { id: 'draft-1', revision: 1, account: 'default', to: 'buyer@example.test', cc: '', subject: 'Viewing', text: 'Thursday works.', attachments: [], state: 'draft', createdAt: '2026-11-12T10:00:00.000Z', updatedAt: '2026-11-12T10:00:00.000Z' };
    const actions: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_path, init) => {
      const body = JSON.parse(String(init?.body)) as { action: string };
      actions.push(body.action);
      if (body.action === 'create') return ok(draft);
      return ok({ id: 'preview-1', draft, body: { text: 'Plain alternative', html: '<p><strong>Formatted version</strong></p>', rich: { nodes: [{ tag: 'p', children: [{ tag: 'strong', children: ['Formatted version'] }] }], images: [], limited: false } }, from: { address: 'agent@example.test' }, matching: { blocked: false, rows: [] }, attachments: [], expiresAt: Date.now() + 60_000 });
    });
    const client = createEmailClient({ organisationId: 'org-a', workspaceId: 'workspace-a', fetchImpl });
    const created = await client.createDraft({ account: 'default', to: draft.to, cc: '', subject: draft.subject, text: draft.text });
    await expect(client.previewDraft(created.id, created.revision)).resolves.toMatchObject({ id: 'preview-1', body: { text: 'Plain alternative', rich: { nodes: [{ tag: 'p' }] } } });
    expect(actions).toEqual(['create', 'preview']);
    expect('rules' in client).toBe(false);
  });

  it('rejects executable tags in a malformed rich preview contract', async () => {
    const draft = { id: 'draft-1', revision: 1, account: 'default', to: 'buyer@example.test', cc: '', subject: 'Viewing', text: 'Plain', attachments: [], state: 'draft', createdAt: '2026-11-12T10:00:00.000Z', updatedAt: '2026-11-12T10:00:00.000Z' };
    const fetchImpl = vi.fn<typeof fetch>(async () => ok({ id: 'preview-1', draft, body: { text: 'Plain', rich: { nodes: [{ tag: 'script', children: ['alert(1)'] }], images: [], limited: false } }, from: { address: 'agent@example.test' }, matching: { blocked: false, rows: [] }, attachments: [], expiresAt: Date.now() + 60_000 }));
    const client = createEmailClient({ organisationId: 'org-a', workspaceId: 'workspace-a', fetchImpl });
    await expect(client.previewDraft(draft.id, draft.revision)).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('aborts an in-flight mailbox request when organisation identity changes', async () => {
    const fetchImpl = vi.fn<typeof fetch>((_path, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => { reject(init.signal?.reason); }, { once: true });
    }));
    const client = createEmailClient({ organisationId: 'org-a', workspaceId: 'workspace-a', fetchImpl });
    const request = client.list({ account: 'default', folder: 'INBOX' });
    client.changeOrganisation('org-b');
    await expect(request).rejects.toBeDefined();
  });

  it('keeps mailbox search, flags, replies and attachment download on allowlisted actions', async () => {
    const actions: string[] = [];
    const draft = { id: 'draft-1', revision: 3, account: 'default', to: 'buyer@example.test', cc: '', subject: 'Re: Viewing', text: 'Reply', attachments: [], state: 'draft', createdAt: '2026-11-12T10:00:00.000Z', updatedAt: '2026-11-12T10:05:00.000Z' };
    const fetchImpl = vi.fn<typeof fetch>(async (_path, init) => {
      const body = JSON.parse(String(init?.body)) as { action: string };
      actions.push(body.action);
      if (body.action === 'list') return ok({ account: 'default', folder: 'INBOX', count: 0, uidValidity: 1, messages: [], hasMore: false });
      if (body.action === 'mark') return ok({ account: 'default', folder: 'INBOX', uid: 1, action: 'read', seen: true, flagged: false });
      if (body.action === 'replyDraft') return ok(draft);
      if (body.action === 'download') return new Response(new Blob(['attachment']));
      throw new Error(`Unexpected action ${body.action}`);
    });
    const client = createEmailClient({ organisationId: 'org-a', workspaceId: 'workspace-a', fetchImpl });
    await client.list({ account: 'default', folder: 'INBOX', query: 'viewing', offset: 20, unreadOnly: false });
    await client.mark({ account: 'default', folder: 'INBOX', uid: 1, mark: 'read' });
    await client.replyDraft({ account: 'default', folder: 'INBOX', uid: 1, replyAll: true });
    await expect(client.downloadAttachment({ account: 'default', folder: 'INBOX', uid: 1, index: 0 })).resolves.toBeInstanceOf(Blob);
    expect(new Headers(fetchImpl.mock.calls.at(-1)?.[1]?.headers).get('x-office-workspace-id')).toBe('workspace-a');
    expect(actions).toEqual(['list', 'mark', 'replyDraft', 'download']);
  });

  it('preserves folder preview receipts and explicit confirmation for destructive actions', async () => {
    const requests: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_path, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(body);
      if (body['action'] === 'folderPreview') return ok({ receipt: 'folder-receipt', expires: Date.now() + 90_000, account: 'default', path: 'Tenders', operation: 'purge', count: 12 });
      if (body['action'] === 'folderPurge') return ok({ ok: true, action: 'purge', path: 'Tenders', count: 12 });
      if (body['action'] === 'folderCreate') return ok({ ok: true, action: 'create', path: 'Tenders' });
      if (body['action'] === 'folderRename') return ok({ ok: true, action: 'rename', path: 'Tenders', newName: 'Offers' });
      throw new Error(`Unexpected action ${String(body['action'])}`);
    });
    const client = createEmailClient({ organisationId: 'org-a', workspaceId: 'workspace-a', fetchImpl });
    await client.createFolder('default', 'Tenders');
    await client.renameFolder('default', 'Tenders', 'Offers');
    const preview = await client.previewFolder('default', 'Tenders', 'purge');
    await client.confirmFolder(preview.account, preview.path, preview.operation, preview.receipt);
    expect(requests).toEqual([
      { action: 'folderCreate', account: 'default', path: 'Tenders' },
      { action: 'folderRename', account: 'default', path: 'Tenders', newName: 'Offers' },
      { action: 'folderPreview', account: 'default', path: 'Tenders', operation: 'purge' },
      { action: 'folderPurge', account: 'default', path: 'Tenders', receipt: 'folder-receipt', confirmed: true },
    ]);
  });

  it('loads mailbox images only through opaque same-origin tickets', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_path, init) => {
      expect(JSON.parse(String(init?.body))).toEqual({ action: 'image', account: 'default', folder: 'INBOX', uid: 4, image: 'opaque-ticket', allowRemote: true });
      return new Response(new Blob(['image'], { type: 'image/png' }));
    });
    const client = createEmailClient({ organisationId: 'org-a', workspaceId: 'workspace-a', fetchImpl });
    await expect(client.loadImage({ account: 'default', folder: 'INBOX', uid: 4, image: 'opaque-ticket', allowRemote: true })).resolves.toBeInstanceOf(Blob);
    expect(fetchImpl).toHaveBeenCalledWith('/api/dsh-email/mailbox', expect.objectContaining({ credentials: 'same-origin' }));
  });

  it('preserves draft revisions and explicit confirmations through every delivery transition', async () => {
    const draft = { id: 'draft-1', revision: 4, account: 'default', to: 'buyer@example.test', cc: '', subject: 'Viewing', text: 'Thursday works.', attachments: [], state: 'draft', createdAt: '2026-11-12T10:00:00.000Z', updatedAt: '2026-11-12T10:05:00.000Z' };
    const requests: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (path, init) => {
      if (String(path).endsWith('/upload')) return ok({ ...draft, revision: 5, attachments: [{ id: 'file-1', filename: 'terms.pdf' }] });
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(body);
      if (body['action'] === 'delete') return ok({ removed: true });
      if (body['action'] === 'send' || body['action'] === 'schedule') return ok({ draft });
      return ok(draft);
    });
    const client = createEmailClient({ organisationId: 'org-a', workspaceId: 'workspace-a', fetchImpl });
    await client.updateDraft(draft.id, draft.revision, { account: draft.account, to: draft.to, cc: '', subject: draft.subject, text: draft.text, attachments: [] });
    await client.copyDraft(draft.id, draft.revision);
    await client.sendDraft(draft.id, 'preview-1');
    await client.scheduleDraft(draft.id, 'preview-2', '2026-11-13T10:00:00.000Z');
    await client.cancelSchedule(draft.id, draft.revision);
    await client.deleteDraft(draft.id, draft.revision);
    await client.uploadAttachment(draft.id, draft.revision, new File(['terms'], 'terms.pdf'));
    expect(requests.map(request => request['action'])).toEqual(['update', 'copy', 'send', 'schedule', 'cancelSchedule', 'delete']);
    expect(requests.slice(1, 4).every(request => request['confirmed'] === true)).toBe(true);
    expect(requests[0]?.['revision']).toBe(4);
    const uploadHeaders = new Headers(fetchImpl.mock.calls.at(-1)?.[1]?.headers);
    expect(uploadHeaders.get('x-office-workspace-id')).toBe('workspace-a');
    expect(uploadHeaders.get('x-dsh-draft-revision')).toBe('4');
    expect(uploadHeaders.get('x-dsh-draft-filename')).toBe('terms.pdf');
  });
});
