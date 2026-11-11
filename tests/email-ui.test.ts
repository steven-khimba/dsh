import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error The account UI is shipped as a browser-native JavaScript module.
import { createEmailController } from '../apps/gateway/public/email.js';

const connection = { provider: 'google', email: 'member@example.com', status: 'connected', scopes: ['https://www.googleapis.com/auth/gmail.readonly'] };
const message = { id: 'one', subject: '<img src=x onerror=alert(1)>', from: 'Sender <sender@example.com>', date: '2026-11-11T10:00:00Z', snippet: 'Private message', unread: true };
function fixture(api: ReturnType<typeof vi.fn>) {
  const handlers = new Map<string, (event?: unknown) => void>();
  const button = (key: string) => ({ dataset: { emailMessage: 'one' }, addEventListener: (_: string, handler: (event?: unknown) => void) => handlers.set(key, handler), focus: vi.fn() });
  const root = {
    innerHTML: '', isConnected: true, setAttribute: vi.fn(),
    querySelector: (key: string) => button(key),
    querySelectorAll: () => [button('message')],
  };
  const element = { querySelector: () => root };
  const controller = createEmailController({ api, isCurrent: () => true });
  controller.bind(element, { organisationId: 'org-a' });
  return { root, handlers, element, controller };
}

describe('Email inbox UI', () => {
  it('shows scoped inbox messages, escapes sender content and opens a message', async () => {
    const api = vi.fn(async (path: string) => path === '/connections' ? { connections: [connection] }
      : path.endsWith('/inbox') ? { messages: [message] } : { message: { ...message, text: '<script>private text</script>' } });
    const { root, handlers } = fixture(api);
    await vi.waitFor(() => expect(root.innerHTML).toContain('&lt;img'));
    expect(root.innerHTML).not.toContain('<img');
    expect(api.mock.calls[1]).toEqual(['/api/email/google/inbox', expect.objectContaining({ organisationId: 'org-a' })]);
    handlers.get('message')!();
    await vi.waitFor(() => expect(root.innerHTML).toContain('&lt;script&gt;private text'));
    expect(root.innerHTML).toContain('Back to inbox');
  });
  it('ignores an old connection response after switching organisation', async () => {
    let resolveOld!: (value: unknown) => void;
    const api = vi.fn().mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValueOnce({ connections: [] })
      .mockResolvedValue({ mock: true, messages: [] });
    const { root, element, controller } = fixture(api);
    controller.bind(element, { organisationId: 'org-b' });
    await vi.waitFor(() => expect(root.innerHTML).toContain('Your inbox is empty.'));
    resolveOld({ connections: [connection] });
    await new Promise(resolve => { setTimeout(resolve, 0); });
    expect(api).toHaveBeenCalledTimes(3);
    expect(api.mock.calls[2]).toEqual(['/api/email/mock/inbox', expect.objectContaining({ organisationId: 'org-b' })]);
    expect(root.innerHTML).not.toContain(connection.email);
  });
  it('drops pending inbox data after leaving the page', async () => {
    let resolveInbox!: (value: unknown) => void;
    const api = vi.fn().mockResolvedValueOnce({ connections: [connection] })
      .mockImplementationOnce(() => new Promise(resolve => { resolveInbox = resolve; }));
    const { root, controller } = fixture(api);
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(2));
    controller.reset();
    resolveInbox({ messages: [message] });
    await new Promise(resolve => { setTimeout(resolve, 0); });
    expect(root.innerHTML).toBe('');
  });
  it('opens the labelled demo when no account has email permission', async () => {
    const api = vi.fn().mockResolvedValueOnce({ connections: [{ ...connection, scopes: [] }, { ...connection, status: 'needs_auth' }] })
      .mockResolvedValue({ mock: true, messages: [message] });
    const { root } = fixture(api);
    await vi.waitFor(() => expect(root.innerHTML).toContain('Private message'));
    expect(root.innerHTML).toContain('These are fictional emails');
    expect(api.mock.calls[1]?.[0]).toBe('/api/email/mock/inbox');
    expect(root.innerHTML).not.toContain(connection.email);
  });
  it('switches from a real mailbox to demo messages and opens their bodies', async () => {
    const api = vi.fn(async (path: string) => path === '/connections' ? { connections: [connection] }
      : path.includes('/messages/') ? { mock: true, message: { ...message, text: 'Fictional viewing request' } }
      : { messages: [message] });
    const { root, handlers } = fixture(api);
    await vi.waitFor(() => expect(root.innerHTML).toContain('Private message'));
    handlers.get('#email-account')!({ target: { value: 'mock' } });
    await vi.waitFor(() => expect(api.mock.calls.some(([path]) => path === '/api/email/mock/inbox')).toBe(true));
    await vi.waitFor(() => expect(root.innerHTML).toContain('Private message'));
    handlers.get('message')!();
    await vi.waitFor(() => expect(root.innerHTML).toContain('Fictional viewing request'));
    expect(root.innerHTML).toContain('These are fictional emails');
    expect(api.mock.calls.at(-1)?.[0]).toBe('/api/email/mock/messages/one');
  });
  it('clears previously loaded messages when reading is denied', async () => {
    const api = vi.fn().mockResolvedValueOnce({ connections: [connection] })
      .mockResolvedValueOnce({ messages: [message] })
      .mockRejectedValueOnce(Object.assign(new Error('Reconnect your email account'), { status: 403 }));
    const { root, handlers } = fixture(api);
    await vi.waitFor(() => expect(root.innerHTML).toContain('Private message'));
    handlers.get('message')!();
    await vi.waitFor(() => expect(root.innerHTML).toContain('Reconnect your email account'));
    expect(root.innerHTML).not.toContain('Private message');
    expect(root.innerHTML).not.toContain('These are fictional emails');
    expect(api.mock.calls.some(([path]) => String(path).includes('/mock/'))).toBe(false);
  });
});
