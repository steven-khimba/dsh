import { describe, expect, it } from 'vitest';
import { discardUnsavedDraftMessage } from '../apps/frontend/src/features/email/EmailPage.js';

describe('email draft navigation', () => {
  it.each([
    ['compose', 'Discard unsaved edits and create a new draft?'],
    ['inbox', 'Discard unsaved edits and open the inbox?'],
  ] as const)('requires explicit confirmation before opening %s from a dirty draft', (destination, message) => {
    expect(discardUnsavedDraftMessage(destination)).toBe(message);
  });
});
