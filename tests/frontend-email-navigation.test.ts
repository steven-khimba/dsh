import { describe, expect, it, vi } from 'vitest';
import { confirmDraftDiscard } from '../apps/frontend/src/features/email/EmailPage.js';

describe('email draft navigation', () => {
  it('does not interrupt clean draft transitions', () => {
    const confirm = vi.fn(() => false);

    expect(confirmDraftDiscard(false, 'compose', confirm)).toBe(true);
    expect(confirmDraftDiscard(false, 'inbox', confirm)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([
    ['compose', 'Discard unsaved edits and create a new draft?'],
    ['inbox', 'Discard unsaved edits and open the inbox?'],
  ] as const)('requires explicit confirmation before opening %s from a dirty draft', (destination, message) => {
    const reject = vi.fn(() => false);
    const accept = vi.fn(() => true);

    expect(confirmDraftDiscard(true, destination, reject)).toBe(false);
    expect(reject).toHaveBeenCalledWith(message);
    expect(confirmDraftDiscard(true, destination, accept)).toBe(true);
    expect(accept).toHaveBeenCalledWith(message);
  });
});
