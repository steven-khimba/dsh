import type { EmailTrashPreview, EmailUid } from '../../adapters/email-client.js';

export interface MailboxSelection {
  readonly account: string;
  readonly folder: string;
  readonly uidValidity: number;
  readonly messages: readonly { readonly uid: EmailUid; readonly subject: string }[];
}

export function sameMailboxScope(selection: MailboxSelection | undefined, account: string, folder: string, uidValidity: number): boolean {
  return selection !== undefined && selection.account === account && selection.folder === folder && selection.uidValidity === uidValidity;
}

export function toggleMailboxSelection(
  selection: MailboxSelection | undefined,
  scope: Omit<MailboxSelection, 'messages'>,
  message: { readonly uid: EmailUid; readonly subject: string },
  checked: boolean,
): MailboxSelection | undefined {
  const current = selection !== undefined && sameMailboxScope(selection, scope.account, scope.folder, scope.uidValidity) ? selection.messages : [];
  const messages = checked ? [...current.filter(item => item.uid !== message.uid), message] : current.filter(item => item.uid !== message.uid);
  return messages.length === 0 ? undefined : { ...scope, messages };
}

export function selectionMatchesPreview(selection: MailboxSelection, preview: EmailTrashPreview): boolean {
  if (selection.account !== preview.account || selection.folder !== preview.folder || selection.uidValidity !== preview.uidValidity
    || selection.messages.length !== preview.messages.length) return false;
  const reviewed = new Map(preview.messages.map(message => [String(message.uid), message.subject]));
  return selection.messages.every(message => reviewed.get(String(message.uid)) === message.subject);
}
