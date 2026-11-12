import { describe, expect, it } from 'vitest';
import { isManagedSystemFolder } from '../apps/frontend/src/features/email/MailFoldersDialog.js';

describe('frontend email folder management', () => {
  it('never offers mutations for provider or conventional system folders', () => {
    expect(isManagedSystemFolder({ name: 'Inbox', path: 'INBOX', specialUse: '', subscribed: true })).toBe(true);
    expect(isManagedSystemFolder({ name: 'Provider sent', path: 'Provider/Sent', specialUse: '\\Sent', subscribed: true })).toBe(true);
    expect(isManagedSystemFolder({ name: 'Tenders', path: 'Tenders', specialUse: '', subscribed: true })).toBe(false);
  });
});
