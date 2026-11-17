import { afterEach, describe, expect, it, vi } from 'vitest';
import { todoMessagePage } from '../packages/hosted-office/src/client/todo-message-capture.js';

afterEach(() => { vi.unstubAllGlobals(); });

describe('conversation message capture', () => {
  it('requests one bounded owner page and retains exact cursor and message identity', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ messages: [{ sequence: 91, label: 'You: Call the vendor' }], nextBefore: 80 })));
    vi.stubGlobal('fetch', fetcher);
    const signal = new AbortController().signal;
    await expect(todoMessagePage('session/one', 100, signal)).resolves.toEqual({ messages: [{ sequence: 91, label: 'You: Call the vendor' }], nextBefore: 80 });
    expect(fetcher).toHaveBeenCalledWith('/office-todo/messages?sessionId=session%2Fone&before=100', expect.objectContaining({ credentials: 'same-origin', signal }));
  });

  it('rejects a malformed page or cursor instead of offering a wrong message', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ messages: [{ sequence: 101, label: 'You: wrong' }], nextBefore: 80 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [], nextBefore: 100 })));
    vi.stubGlobal('fetch', fetcher);
    await expect(todoMessagePage('session', 100, new AbortController().signal)).rejects.toThrow('Messages are unavailable');
    await expect(todoMessagePage('session', 100, new AbortController().signal)).rejects.toThrow('Messages are unavailable');
  });
});
