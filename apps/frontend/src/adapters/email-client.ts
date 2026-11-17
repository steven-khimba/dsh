export type EmailUid = number | string;
export interface EmailAddress { readonly name?: string; readonly address?: string }
export interface EmailAccount { readonly name: string; readonly user: string; readonly api: boolean; readonly incoming: 'imap' | 'pop3' | 'agentmail'; readonly trashSupported: boolean }
export interface EmailFolder { readonly name: string; readonly path: string; readonly specialUse: string; readonly subscribed: boolean }
export interface EmailMessageSummary {
  readonly flagsSupported?: boolean;
  readonly uid: EmailUid;
  readonly date: string;
  readonly from: readonly EmailAddress[];
  readonly subject: string;
  readonly seen: boolean;
  readonly flagged: boolean;
  readonly size: number;
  readonly hasAttachments: boolean;
}
export interface EmailMailboxPage {
  readonly account: string;
  readonly folder: string;
  readonly count: number;
  readonly uidValidity?: number;
  readonly messages: readonly EmailMessageSummary[];
  readonly hasMore?: boolean;
  readonly order?: 'relevance';
  readonly searchSource?: 'server' | 'local-headers' | 'local-body' | 'api';
}
export interface EmailMessage {
  readonly uid: EmailUid;
  readonly date: string;
  readonly from: readonly EmailAddress[];
  readonly subject: string;
  readonly account: string;
  readonly folder: string;
  readonly to: readonly EmailAddress[];
  readonly cc: readonly EmailAddress[];
  readonly text: string;
  readonly truncated: boolean;
  readonly uidValidity?: number;
  readonly rich?: EmailMailboxRichBody;
  readonly attachments: readonly { readonly filename: string; readonly contentType: string; readonly size: number; readonly part: string }[];
}
export interface EmailReplySource {
  readonly subject: string;
  readonly from: readonly EmailAddress[];
  readonly to: readonly EmailAddress[];
  readonly date: string;
  readonly text: string;
  readonly truncated: boolean;
}
export type EmailDraftState = 'draft' | 'scheduled' | 'sending' | 'sent' | 'uncertain';
export interface EmailDraft {
  readonly id: string;
  readonly revision: number;
  readonly account: string;
  readonly to: string;
  readonly cc: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly sendAt?: string;
  readonly attachments: readonly { readonly id: string; readonly filename: string }[];
  readonly state: EmailDraftState;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly attemptAt?: string;
  readonly error?: string;
  readonly receipt?: { readonly account: string; readonly messageId: string; readonly accepted: readonly string[]; readonly rejected: readonly string[]; readonly response: string };
  readonly reply?: { readonly uid: EmailUid; readonly folder: string; readonly uidValidity?: number; readonly mode?: 'reply' | 'reply-all' | 'forward' };
}
export interface EmailDraftList { readonly drafts: readonly EmailDraft[]; readonly accounts: readonly string[]; readonly attachmentLimits: Readonly<Record<string, number>>; readonly writable: boolean; readonly schedulerActive: boolean; readonly scheduleError?: string }
export interface EmailMatchRow { readonly field: 'to' | 'cc'; readonly address: string; readonly blocked: boolean; readonly matched: boolean; readonly value: string }
export type EmailRichTag = 'p' | 'div' | 'span' | 'br' | 'hr' | 'strong' | 'b' | 'em' | 'i' | 'u' | 's' | 'del' | 'blockquote' | 'pre' | 'code' | 'ul' | 'ol' | 'li' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'table' | 'thead' | 'tbody' | 'tfoot' | 'tr' | 'td' | 'th' | 'a' | 'img';
export type EmailRichNode = string | { readonly tag: EmailRichTag; readonly children?: readonly EmailRichNode[]; readonly href?: string; readonly image?: number; readonly span?: number; readonly style?: Readonly<Record<string, string>> };
export interface EmailRichBody { readonly nodes: readonly EmailRichNode[]; readonly images: readonly { readonly kind: 'inline' | 'remote'; readonly alt: string; readonly source: string; readonly attachment?: number }[]; readonly limited: boolean }
export interface EmailMailboxRichBody { readonly nodes: readonly EmailRichNode[]; readonly images: readonly { readonly id: string; readonly kind: 'inline' | 'remote'; readonly alt: string }[]; readonly limited: boolean }
export interface EmailDraftPreview {
  readonly id: string;
  readonly draft: EmailDraft;
  readonly body: { readonly text: string; readonly html?: string; readonly rich?: EmailRichBody };
  readonly from: { readonly address: string; readonly name?: string };
  readonly matching: { readonly blocked: boolean; readonly rows: readonly EmailMatchRow[] };
  readonly attachments: readonly { readonly id: string; readonly filename: string; readonly size: number; readonly sha256: string }[];
  readonly expiresAt: number;
}
export interface EmailDraftFields { readonly account: string; readonly to: string; readonly cc: string; readonly subject: string; readonly text: string; readonly html?: string; readonly sendAt?: string }
export interface EmailDraftEdit extends EmailDraftFields { readonly attachments: readonly string[] }
export interface EmailTrashPreview { readonly id: string; readonly expires: number; readonly account: string; readonly folder: string; readonly target: string; readonly uidValidity: number; readonly messages: readonly { readonly uid: number; readonly subject: string }[] }
export interface EmailMoveResult { readonly count: number; readonly target: string; readonly undo?: string; readonly undoExpires?: number }
export type EmailFolderOperation = 'delete' | 'purge';
export interface EmailFolderPreview { readonly receipt: string; readonly expires: number; readonly account: string; readonly path: string; readonly operation: EmailFolderOperation; readonly count: number }
export type EmailFolderResult = { readonly ok: true; readonly action: 'create'; readonly path: string }
  | { readonly ok: true; readonly action: 'rename'; readonly path: string; readonly newName: string }
  | { readonly ok: true; readonly action: 'delete'; readonly path: string }
  | { readonly ok: true; readonly action: 'purge'; readonly path: string; readonly count: number };

export class EmailClientError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = 'EmailClientError';
  }
}

export interface EmailClient {
  accounts(signal?: AbortSignal): Promise<{ readonly accounts: readonly EmailAccount[]; readonly defaultAccount: string }>;
  folders(account: string, signal?: AbortSignal): Promise<{ readonly account: string; readonly folders: readonly EmailFolder[] }>;
  createFolder(account: string, path: string, signal?: AbortSignal): Promise<EmailFolderResult>;
  renameFolder(account: string, path: string, newName: string, signal?: AbortSignal): Promise<EmailFolderResult>;
  previewFolder(account: string, path: string, operation: EmailFolderOperation, signal?: AbortSignal): Promise<EmailFolderPreview>;
  confirmFolder(account: string, path: string, operation: EmailFolderOperation, receipt: string, signal?: AbortSignal): Promise<EmailFolderResult>;
  list(input: { readonly account: string; readonly folder: string; readonly offset?: number; readonly query?: string; readonly unreadOnly?: boolean }, signal?: AbortSignal): Promise<EmailMailboxPage>;
  read(input: { readonly account: string; readonly folder: string; readonly uid: EmailUid }, signal?: AbortSignal): Promise<EmailMessage>;
  loadImage(input: { readonly account: string; readonly folder: string; readonly uid: EmailUid; readonly image: string; readonly allowRemote: boolean }, signal?: AbortSignal): Promise<Blob>;
  mark(input: { readonly account: string; readonly folder: string; readonly uid: EmailUid; readonly mark: 'read' | 'unread' | 'star' | 'unstar' }, signal?: AbortSignal): Promise<void>;
  proposeReply(input: EmailReplySource, signal?: AbortSignal): Promise<string>;
  replyDraft(input: { readonly account: string; readonly folder: string; readonly uid: EmailUid; readonly replyAll: boolean }, signal?: AbortSignal): Promise<EmailDraft>;
  downloadAttachment(input: { readonly account: string; readonly folder: string; readonly uid: EmailUid; readonly index: number }, signal?: AbortSignal): Promise<Blob>;
  previewTrash(input: { readonly account: string; readonly folder: string; readonly uids: readonly EmailUid[]; readonly uidValidity: number }, signal?: AbortSignal): Promise<EmailTrashPreview>;
  confirmTrash(input: { readonly account: string; readonly folder: string; readonly receipt: string }, signal?: AbortSignal): Promise<EmailMoveResult>;
  undoTrash(input: { readonly account: string; readonly folder: string; readonly receipt: string }, signal?: AbortSignal): Promise<EmailMoveResult>;
  listDrafts(signal?: AbortSignal): Promise<EmailDraftList>;
  createDraft(fields: EmailDraftFields, signal?: AbortSignal): Promise<EmailDraft>;
  getDraft(id: string, signal?: AbortSignal): Promise<EmailDraft>;
  updateDraft(id: string, revision: number, fields: EmailDraftEdit, signal?: AbortSignal): Promise<EmailDraft>;
  uploadAttachment(id: string, revision: number, file: File, signal?: AbortSignal): Promise<EmailDraft>;
  previewDraft(id: string, revision: number, signal?: AbortSignal): Promise<EmailDraftPreview>;
  cancelPreview(id: string, signal?: AbortSignal): Promise<void>;
  sendDraft(id: string, preview: string, signal?: AbortSignal): Promise<EmailDraft>;
  scheduleDraft(id: string, preview: string, sendAt: string, signal?: AbortSignal): Promise<EmailDraft>;
  cancelSchedule(id: string, revision: number, signal?: AbortSignal): Promise<EmailDraft>;
  copyDraft(id: string, revision: number, signal?: AbortSignal): Promise<EmailDraft>;
  deleteDraft(id: string, revision: number, signal?: AbortSignal): Promise<void>;
  changeOrganisation(organisationId: string): void;
  dispose(): void;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const string = (value: unknown): value is string => typeof value === 'string';
const address = (value: unknown): value is EmailAddress => {
  const item = record(value);
  return item !== undefined && (item['name'] === undefined || string(item['name'])) && (item['address'] === undefined || string(item['address']));
};
const summary = (value: unknown): value is EmailMessageSummary => {
  const item = record(value);
  return item !== undefined && (string(item['uid']) || typeof item['uid'] === 'number') && string(item['date'])
    && Array.isArray(item['from']) && item['from'].every(address) && string(item['subject'])
    && typeof item['seen'] === 'boolean' && typeof item['flagged'] === 'boolean'
    && typeof item['size'] === 'number' && typeof item['hasAttachments'] === 'boolean';
};
const draft = (value: unknown): value is EmailDraft => {
  const item = record(value);
  if (!item || !string(item['id']) || typeof item['revision'] !== 'number' || !string(item['account'])
    || !string(item['to']) || !string(item['cc']) || !string(item['subject']) || !string(item['text'])
    || !(item['html'] === undefined || string(item['html'])) || !Array.isArray(item['attachments'])
    || !(item['sendAt'] === undefined || string(item['sendAt']))
    || !(item['attemptAt'] === undefined || string(item['attemptAt']))
    || !(item['error'] === undefined || string(item['error']))
    || !['draft', 'scheduled', 'sending', 'sent', 'uncertain'].includes(String(item['state']))
    || !string(item['createdAt']) || !string(item['updatedAt'])) return false;
  const receipt = record(item['receipt']), reply = record(item['reply']);
  if (item['receipt'] !== undefined && (receipt === undefined || !string(receipt['account']) || !string(receipt['messageId'])
    || !Array.isArray(receipt['accepted']) || !receipt['accepted'].every(string) || !Array.isArray(receipt['rejected'])
    || !receipt['rejected'].every(string) || !string(receipt['response']))) return false;
  if (item['reply'] !== undefined && (reply === undefined || !(string(reply['uid']) || typeof reply['uid'] === 'number')
    || !string(reply['folder']) || !(reply['uidValidity'] === undefined || typeof reply['uidValidity'] === 'number')
    || !(reply['mode'] === undefined || reply['mode'] === 'reply' || reply['mode'] === 'reply-all' || reply['mode'] === 'forward'))) return false;
  return item['attachments'].every(value => {
    const attachment = record(value);
    return attachment !== undefined && string(attachment['id']) && string(attachment['filename']);
  });
};

function isAccounts(value: unknown): value is { accounts: EmailAccount[]; defaultAccount: string } {
  const item = record(value);
  return item !== undefined && string(item['defaultAccount']) && Array.isArray(item['accounts']) && item['accounts'].every(value => {
    const account = record(value);
    return account !== undefined && string(account['name']) && string(account['user']) && typeof account['api'] === 'boolean'
      && ['imap', 'pop3', 'agentmail'].includes(String(account['incoming'])) && typeof account['trashSupported'] === 'boolean';
  });
}
function isFolders(value: unknown): value is { account: string; folders: EmailFolder[] } {
  const item = record(value);
  return item !== undefined && string(item['account']) && Array.isArray(item['folders']) && item['folders'].every(value => {
    const folder = record(value);
    return folder !== undefined && string(folder['name']) && string(folder['path']) && string(folder['specialUse']) && typeof folder['subscribed'] === 'boolean';
  });
}
function isPage(value: unknown): value is EmailMailboxPage {
  const item = record(value);
  return item !== undefined && string(item['account']) && string(item['folder']) && typeof item['count'] === 'number'
    && (item['uidValidity'] === undefined || typeof item['uidValidity'] === 'number') && Array.isArray(item['messages']) && item['messages'].every(summary)
    && (item['hasMore'] === undefined || typeof item['hasMore'] === 'boolean');
}
function isMessage(value: unknown): value is EmailMessage {
  const item = record(value);
  return item !== undefined && (string(item['uid']) || typeof item['uid'] === 'number') && string(item['date'])
    && Array.isArray(item['from']) && item['from'].every(address) && string(item['subject'])
    && string(item['account']) && string(item['folder'])
    && Array.isArray(item['to']) && item['to'].every(address) && Array.isArray(item['cc']) && item['cc'].every(address)
    && string(item['text']) && typeof item['truncated'] === 'boolean'
    && (item['uidValidity'] === undefined || typeof item['uidValidity'] === 'number')
    && (item['rich'] === undefined || isMailboxRichBody(item['rich'])) && Array.isArray(item['attachments'])
    && item['attachments'].every(value => {
      const attachment = record(value);
      return attachment !== undefined && string(attachment['filename']) && string(attachment['contentType'])
        && typeof attachment['size'] === 'number' && string(attachment['part']);
    });
}

function isDraftList(value: unknown): value is EmailDraftList {
  const item = record(value);
  const limits = record(item?.['attachmentLimits']);
  return item !== undefined && Array.isArray(item['drafts']) && item['drafts'].every(draft)
    && Array.isArray(item['accounts']) && item['accounts'].every(string) && limits !== undefined
    && Object.values(limits).every(value => typeof value === 'number') && typeof item['writable'] === 'boolean'
    && typeof item['schedulerActive'] === 'boolean' && (item['scheduleError'] === undefined || string(item['scheduleError']));
}
function isPreview(value: unknown): value is EmailDraftPreview {
  const item = record(value), body = record(item?.['body']), from = record(item?.['from']), matching = record(item?.['matching']);
  return item !== undefined && string(item['id']) && draft(item['draft']) && body !== undefined && string(body['text'])
    && (body['html'] === undefined || string(body['html'])) && (body['rich'] === undefined || isRichBody(body['rich']))
    && from !== undefined && string(from['address']) && (from['name'] === undefined || string(from['name']))
    && matching !== undefined && typeof matching['blocked'] === 'boolean' && Array.isArray(matching['rows'])
    && matching['rows'].every(value => {
      const row = record(value);
      return row !== undefined && (row['field'] === 'to' || row['field'] === 'cc') && string(row['address'])
        && typeof row['blocked'] === 'boolean' && typeof row['matched'] === 'boolean' && string(row['value']);
    })
    && Array.isArray(item['attachments']) && item['attachments'].every(value => {
      const attachment = record(value);
      return attachment !== undefined && string(attachment['id']) && string(attachment['filename'])
        && typeof attachment['size'] === 'number' && string(attachment['sha256']);
    }) && typeof item['expiresAt'] === 'number';
}

const richTags: ReadonlySet<string> = new Set(['p', 'div', 'span', 'br', 'hr', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'blockquote', 'pre', 'code', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'a', 'img']);
const richStyleNames = new Set(['color', 'backgroundColor', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'textDecoration', 'textAlign', 'lineHeight', 'width', 'maxWidth', 'height', 'padding', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'margin', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'border', 'borderTop', 'borderRight', 'borderBottom', 'borderLeft', 'borderCollapse', 'verticalAlign', 'whiteSpace']);
const safeHref = (value: string) => {
  if (value.length > 4096) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return false;
  }
  try {
    const url = new URL(value);
    return ['https:', 'http:', 'mailto:'].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
};
const safeRichStyle = (value: unknown) => {
  const styles = record(value);
  return styles !== undefined && Object.entries(styles).every(([name, content]) => richStyleNames.has(name) && string(content)
    && content.length <= 120 && /^[a-z0-9#.,%() +/"-]+$/iu.test(content) && !/url|expression|behavior|javascript|var\s*\(|!important/iu.test(content));
};
function isRichNode(value: unknown, budget: { count: number }, depth = 0): value is EmailRichNode {
  if (string(value)) return value.length <= 100_000;
  const node = record(value);
  if (node === undefined || depth > 32 || ++budget.count > 5000 || !string(node['tag']) || !richTags.has(node['tag'])) return false;
  if (node['children'] !== undefined && (!Array.isArray(node['children']) || !node['children'].every(child => isRichNode(child, budget, depth + 1)))) return false;
  if (node['href'] !== undefined && (!string(node['href']) || !safeHref(node['href']))) return false;
  if (node['image'] !== undefined && (!Number.isInteger(node['image']) || Number(node['image']) < 0 || Number(node['image']) >= 40)) return false;
  if (node['span'] !== undefined && (!Number.isInteger(node['span']) || Number(node['span']) < 2 || Number(node['span']) > 20)) return false;
  return node['style'] === undefined || safeRichStyle(node['style']);
}
function isRichBody(value: unknown): value is EmailRichBody {
  const body = record(value), budget = { count: 0 };
  if (body === undefined || !Array.isArray(body['nodes']) || !Array.isArray(body['images']) || typeof body['limited'] !== 'boolean'
    || body['images'].length > 40 || !body['nodes'].every(node => isRichNode(node, budget))) return false;
  return body['images'].every(value => {
    const image = record(value);
    return image !== undefined && (image['kind'] === 'inline' || image['kind'] === 'remote') && string(image['alt'])
      && image['alt'].length <= 300 && string(image['source'])
      && (image['attachment'] === undefined || Number.isInteger(image['attachment']) && Number(image['attachment']) >= 0);
  });
}

function isMailboxRichBody(value: unknown): value is EmailMailboxRichBody {
  const body = record(value), budget = { count: 0 };
  if (body === undefined || !Array.isArray(body['nodes']) || !Array.isArray(body['images']) || typeof body['limited'] !== 'boolean'
    || body['images'].length > 40 || !body['nodes'].every(node => isRichNode(node, budget))) return false;
  return body['images'].every(value => {
    const image = record(value);
    return image !== undefined && string(image['id']) && image['id'].length <= 200
      && (image['kind'] === 'inline' || image['kind'] === 'remote') && string(image['alt']) && image['alt'].length <= 300;
  });
}

const isDraftResult = (value: unknown): value is { draft: EmailDraft } => draft(record(value)?.['draft']);
const isRemoved = (value: unknown): value is { removed: true } => record(value)?.['removed'] === true;
function isTrashPreview(value: unknown): value is EmailTrashPreview {
  const item = record(value);
  return item !== undefined && string(item['id']) && typeof item['expires'] === 'number' && string(item['account'])
    && string(item['folder']) && string(item['target']) && typeof item['uidValidity'] === 'number' && Array.isArray(item['messages'])
    && item['messages'].every(value => {
      const message = record(value);
      return message !== undefined && typeof message['uid'] === 'number' && string(message['subject']);
    });
}
function isMoveResult(value: unknown): value is EmailMoveResult {
  const item = record(value);
  return item !== undefined && typeof item['count'] === 'number' && string(item['target'])
    && (item['undo'] === undefined || string(item['undo'])) && (item['undoExpires'] === undefined || typeof item['undoExpires'] === 'number');
}
function isFolderPreview(value: unknown): value is EmailFolderPreview {
  const item = record(value);
  return item !== undefined && string(item['receipt']) && typeof item['expires'] === 'number' && string(item['account'])
    && string(item['path']) && (item['operation'] === 'delete' || item['operation'] === 'purge') && typeof item['count'] === 'number';
}
function isFolderResult(value: unknown): value is EmailFolderResult {
  const item = record(value);
  if (item === undefined || item['ok'] !== true || !string(item['path'])) return false;
  if (item['action'] === 'create' || item['action'] === 'delete') return true;
  if (item['action'] === 'rename') return string(item['newName']);
  return item['action'] === 'purge' && typeof item['count'] === 'number';
}

export function emailPreviewAttachmentUrl(workspaceId: string, preview: string, attachment: string): string {
  return `/api/dsh-email/drafts?${new URLSearchParams({ workspace: workspaceId, preview, attachment }).toString()}`;
}

export function createEmailClient(options: { readonly organisationId: string; readonly workspaceId: string; readonly fetchImpl?: typeof fetch }): EmailClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const workspaceId = options.workspaceId;
  const active = new Set<AbortController>();
  let organisationId = options.organisationId;
  let generation = 0;
  let disposed = false;
  const abort = () => {
    generation += 1;
    for (const controller of active) controller.abort('email-context-changed');
    active.clear();
  };
  const action = async (route: 'mailbox' | 'drafts', body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
    if (disposed) throw new EmailClientError('The email client has been closed.', 0, 'client_closed');
    const requestGeneration = generation;
    const controller = new AbortController();
    const relay = () => { controller.abort(signal?.reason); };
    if (signal?.aborted) relay(); else signal?.addEventListener('abort', relay, { once: true });
    active.add(controller);
    try {
      const response = await fetchImpl(`/api/dsh-email/${route}`, {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { 'content-type': 'application/json', 'x-office-organisation': organisationId, 'x-office-workspace-id': workspaceId, [route === 'mailbox' ? 'x-dsh-email-mailbox' : 'x-dsh-email-draft']: '1' },
        body: JSON.stringify(body),
      });
      const result = record(await response.json().catch(() => ({})));
      if (!response.ok || result?.['ok'] !== true) {
        const error = record(result?.['error']);
        throw new EmailClientError(string(error?.['message']) ? error['message'] : 'Email action failed.', response.status, string(error?.['code']) ? error['code'] : undefined);
      }
      if (generation !== requestGeneration) throw new EmailClientError('The organisation changed while email was loading.', 409, 'organisation_changed');
      return result['value'];
    } finally {
      active.delete(controller);
      signal?.removeEventListener('abort', relay);
    }
  };
  const binary = async (path: string, headers: HeadersInit, body: BodyInit, signal?: AbortSignal): Promise<Response> => {
    if (disposed) throw new EmailClientError('The email client has been closed.', 0, 'client_closed');
    const requestGeneration = generation;
    const controller = new AbortController();
    const relay = () => { controller.abort(signal?.reason); };
    if (signal?.aborted) relay(); else signal?.addEventListener('abort', relay, { once: true });
    active.add(controller);
    try {
      const requestHeaders = new Headers(headers);
      requestHeaders.set('x-office-organisation', organisationId);
      requestHeaders.set('x-office-workspace-id', workspaceId);
      const response = await fetchImpl(path, { method: 'POST', credentials: 'same-origin', signal: controller.signal, headers: requestHeaders, body });
      if (!response.ok) {
        const result = record(await response.clone().json().catch(() => ({})));
        const error = record(result?.['error']);
        throw new EmailClientError(string(error?.['message']) ? error['message'] : 'Email attachment action failed.', response.status, string(error?.['code']) ? error['code'] : undefined);
      }
      if (generation !== requestGeneration) throw new EmailClientError('The organisation changed while email was loading.', 409, 'organisation_changed');
      return response;
    } finally {
      active.delete(controller);
      signal?.removeEventListener('abort', relay);
    }
  };
  const checked = async <T>(promise: Promise<unknown>, guard: (value: unknown) => value is T): Promise<T> => {
    const value = await promise;
    if (!guard(value)) throw new EmailClientError('The email service returned an invalid response.', 502, 'invalid_response');
    return value;
  };
  const proposeReply = async (input: EmailReplySource, signal?: AbortSignal): Promise<string> => {
    if (disposed) throw new EmailClientError('The email client has been closed.', 0, 'client_closed');
    const requestGeneration = generation;
    const controller = new AbortController();
    const relay = () => { controller.abort(signal?.reason); };
    if (signal?.aborted) relay(); else signal?.addEventListener('abort', relay, { once: true });
    active.add(controller);
    try {
      const response = await fetchImpl('/api/email/ai-reply', {
        method: 'POST', credentials: 'same-origin', signal: controller.signal,
        headers: { 'content-type': 'application/json', 'x-office-organisation': organisationId },
        body: JSON.stringify(input),
      });
      const result = record(await response.json().catch(() => ({})));
      if (!response.ok) {
        throw new EmailClientError(string(result?.['error']) ? result['error'] : 'AI reply drafting failed.', response.status, 'ai_reply_failed');
      }
      if (generation !== requestGeneration) throw new EmailClientError('The organisation changed while email was loading.', 409, 'organisation_changed');
      if (!string(result?.['text']) || !result['text'].trim()) {
        throw new EmailClientError('The email service returned an invalid AI draft.', 502, 'invalid_response');
      }
      return result['text'];
    } finally {
      active.delete(controller);
      signal?.removeEventListener('abort', relay);
    }
  };
  return {
    accounts: signal => checked(action('mailbox', { action: 'accounts' }, signal), isAccounts),
    folders: (account, signal) => checked(action('mailbox', { action: 'folders', account }, signal), isFolders),
    createFolder: (account, path, signal) => checked(action('mailbox', { action: 'folderCreate', account, path }, signal), isFolderResult),
    renameFolder: (account, path, newName, signal) => checked(action('mailbox', { action: 'folderRename', account, path, newName }, signal), isFolderResult),
    previewFolder: (account, path, operation, signal) => checked(action('mailbox', { action: 'folderPreview', account, path, operation }, signal), isFolderPreview),
    confirmFolder: (account, path, operation, receipt, signal) => checked(action('mailbox', { action: operation === 'delete' ? 'folderDelete' : 'folderPurge', account, path, receipt, confirmed: true }, signal), isFolderResult),
    list: (input, signal) => checked(action('mailbox', { action: 'list', limit: 20, ...input }, signal), isPage),
    read: (input, signal) => checked(action('mailbox', { action: 'read', ...input }, signal), isMessage),
    async loadImage(input, signal) {
      const response = await binary('/api/dsh-email/mailbox', { 'content-type': 'application/json', 'x-dsh-email-mailbox': '1' }, JSON.stringify({ action: 'image', ...input }), signal);
      return response.blob();
    },
    async mark(input, signal) { await action('mailbox', { action: 'mark', ...input }, signal); },
    proposeReply,
    replyDraft: (input, signal) => checked(action('mailbox', { action: 'replyDraft', ...input }, signal), draft),
    async downloadAttachment(input, signal) {
      const response = await binary('/api/dsh-email/mailbox', { 'content-type': 'application/json', 'x-dsh-email-mailbox': '1' }, JSON.stringify({ action: 'download', ...input }), signal);
      return response.blob();
    },
    previewTrash: (input, signal) => checked(action('mailbox', { action: 'trashPreview', ...input }, signal), isTrashPreview),
    confirmTrash: (input, signal) => checked(action('mailbox', { action: 'trashConfirm', ...input, confirmed: true }, signal), isMoveResult),
    undoTrash: (input, signal) => checked(action('mailbox', { action: 'undoTrash', ...input, confirmed: true }, signal), isMoveResult),
    listDrafts: signal => checked(action('drafts', { action: 'list' }, signal), isDraftList),
    createDraft: (fields, signal) => checked(action('drafts', { action: 'create', ...fields }, signal), draft),
    getDraft: (id, signal) => checked(action('drafts', { action: 'get', id }, signal), draft),
    updateDraft: (id, revision, fields, signal) => checked(action('drafts', { action: 'update', id, revision, ...fields }, signal), draft),
    async uploadAttachment(id, revision, file, signal) {
      const response = await binary('/api/dsh-email/drafts/upload', {
        'content-type': 'application/octet-stream', 'x-dsh-email-draft': '1', 'x-dsh-draft-id': id,
        'x-dsh-draft-revision': String(revision), 'x-dsh-draft-filename': encodeURIComponent(file.name),
      }, file, signal);
      const result = record(await response.json().catch(() => ({})));
      if (result?.['ok'] !== true || !draft(result['value'])) throw new EmailClientError('The email service returned an invalid response.', 502, 'invalid_response');
      return result['value'];
    },
    previewDraft: (id, revision, signal) => checked(action('drafts', { action: 'preview', id, revision }, signal), isPreview),
    async cancelPreview(id, signal) {
      const value = record(await action('drafts', { action: 'cancelPreview', id }, signal));
      if (value?.['cancelled'] !== true) throw new EmailClientError('The email service returned an invalid response.', 502, 'invalid_response');
    },
    async sendDraft(id, preview, signal) { return (await checked(action('drafts', { action: 'send', id, preview, confirmed: true }, signal), isDraftResult)).draft; },
    async scheduleDraft(id, preview, sendAt, signal) { return (await checked(action('drafts', { action: 'schedule', id, preview, sendAt, confirmed: true }, signal), isDraftResult)).draft; },
    cancelSchedule: (id, revision, signal) => checked(action('drafts', { action: 'cancelSchedule', id, revision }, signal), draft),
    copyDraft: (id, revision, signal) => checked(action('drafts', { action: 'copy', id, revision, confirmed: true }, signal), draft),
    async deleteDraft(id, revision, signal) { await checked(action('drafts', { action: 'delete', id, revision, confirmed: true }, signal), isRemoved); },
    changeOrganisation(next) { if (next !== organisationId) { abort(); organisationId = next; } },
    dispose() { if (!disposed) { disposed = true; abort(); } },
  };
}
