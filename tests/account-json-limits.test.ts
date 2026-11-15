import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { environment } from './helpers.js';

const maximumAccountJsonBytes = 64 * 1024;

function streamedAccountRequest(path: string, method: string): Request {
  const prefix = new TextEncoder().encode('{"padding":"');
  const padding = new Uint8Array(maximumAccountJsonBytes);
  padding.fill(0x61);
  const suffix = new TextEncoder().encode('"}');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(prefix);
      controller.enqueue(padding);
      controller.enqueue(suffix);
      controller.close();
    },
  });
  return new Request(`https://office.example.com${path}`, {
    method,
    headers: {
      cookie: '__Host-office_session=alice',
      origin: 'https://office.example.com',
      'content-type': 'application/json',
      'x-office-organisation': 'org-a',
    },
    body,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
}

afterEach(() => vi.restoreAllMocks());

describe('account JSON request limits', () => {
  it.each([
    ['POST', '/api/preferences/theme'],
    ['POST', '/api/organisation'],
    ['POST', '/api/workspace/launch'],
    ['POST', '/api/invitations'],
    ['POST', '/connections/google/connect'],
    ['PUT', '/api/agency-email-addresses'],
    ['POST', '/api/document-previews'],
  ])('rejects the actual streamed body before handling %s %s', async (method, path) => {
    const { env, db, stub } = await environment();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const response = await app.fetch(streamedAccountRequest(path, method), env);

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'File or response is too large' });
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM invitations').get()).toEqual({ count: 0 });
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM oauth_states').get()).toEqual({ count: 0 });
    expect(stub.launch).not.toHaveBeenCalled();
  });
});
