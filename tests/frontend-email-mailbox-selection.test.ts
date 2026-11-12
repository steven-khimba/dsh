import { describe, expect, it } from 'vitest';
import { sameMailboxScope, selectionMatchesPreview, toggleMailboxSelection } from '../apps/frontend/src/features/email/mailbox-selection.js';

describe('email mailbox selection scope', () => {
  it('does not carry a selected UID into another account with the same UID', () => {
    const oldSelection = toggleMailboxSelection(undefined, { account: 'old-account', folder: 'INBOX', uidValidity: 7 }, { uid: 42, subject: 'Old account message' }, true);
    expect(oldSelection).toBeDefined();
    expect(sameMailboxScope(oldSelection, 'new-account', 'INBOX', 7)).toBe(false);

    const newSelection = toggleMailboxSelection(oldSelection, { account: 'new-account', folder: 'INBOX', uidValidity: 7 }, { uid: 42, subject: 'New account message' }, true);
    expect(newSelection).toEqual({ account: 'new-account', folder: 'INBOX', uidValidity: 7, messages: [{ uid: 42, subject: 'New account message' }] });
    expect(selectionMatchesPreview(oldSelection!, {
      id: 'new-preview', expires: Date.now() + 60_000, account: 'new-account', folder: 'INBOX', target: 'Trash', uidValidity: 7,
      messages: [{ uid: 42, subject: 'New account message' }],
    })).toBe(false);
  });

  it('requires the provider preview to match every reviewed message identity', () => {
    const selection = { account: 'account', folder: 'INBOX', uidValidity: 9, messages: [{ uid: 3, subject: 'Original subject' }] } as const;
    expect(selectionMatchesPreview(selection, {
      id: 'preview', expires: Date.now() + 60_000, account: 'account', folder: 'INBOX', target: 'Trash', uidValidity: 9,
      messages: [{ uid: 3, subject: 'Changed subject' }],
    })).toBe(false);
  });
});
