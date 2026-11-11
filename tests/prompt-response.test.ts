import { describe, expect, it } from 'vitest';
import { promptResponse } from '../runtime/prompt-response.js';

describe('native prompt response classification', () => {
  it('releases a receipt only for an explicit native rejection', () => {
    expect(promptResponse('{"result":{"ok":false,"error":{"code":"invalid"}}}').disposition).toBe('rejected');
    expect(promptResponse('{"result":{"ok":true,"value":{"accepted":true}}}').disposition).toBe('accepted');
  });

  it.each([
    ['lost or empty response', ''],
    ['malformed response', '{"result":'],
    ['raw HTTP failure', '<html>Bad gateway</html>'],
    ['non-protocol JSON', '{"error":"upstream failed"}'],
  ])('keeps the receipt pending for an ambiguous %s', (_name, body) => {
    expect(promptResponse(body).disposition).toBe('ambiguous');
  });
});
