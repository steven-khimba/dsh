import { describe, expect, it, vi } from 'vitest';
import { AgentMailClient, EmailService, resolveEmailSettings } from 'dsh-email';
import { hostedEmailConfig } from '../packages/hosted-office/src/hosted-email.js';
import { createEstateDemoFetch, estateDemoTransport } from '../runtime/email-demo-transport.mjs';

const message = {
  inbox_id: estateDemoTransport.user,
  message_id: 'mock-viewing-request',
  from: 'Aoife Byrne <aoife.byrne@example.com>',
  to: [estateDemoTransport.user],
  subject: 'Viewing request',
  timestamp: '2026-11-11T10:45:00Z',
  text: 'Could we arrange a viewing?',
  labels: ['received', 'unread'],
  attachments: [],
};

function fixture() {
  const upstream = vi.fn<typeof fetch>(async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== 'http://office.internal') return Response.json({ passthrough: true });
    if (url.pathname.endsWith('/messages')) return Response.json({ inbox_id: estateDemoTransport.user, messages: [message] });
    if (url.pathname.endsWith(`/messages/${message.message_id}`)) return Response.json(message);
    return Response.json({ inbox_id: estateDemoTransport.user, display_name: 'Estate agency demo — fictional mail' });
  });
  const fetcher = createEstateDemoFetch(upstream, 'http://office.internal');
  const settings = resolveEmailSettings({
    provider: 'agentmail', user: estateDemoTransport.user, password: estateDemoTransport.token,
  });
  return { upstream, client: new AgentMailClient(settings, fetcher), fetcher };
}

describe('native dsh-email estate demo transport', () => {
  it('runs the stock AgentMail account, inbox and message contracts through the private gateway', async () => {
    const { client, upstream } = fixture();
    await expect(client.test('default')).resolves.toMatchObject({ inbox_id: estateDemoTransport.user });
    await expect(client.list('default', 'INBOX', 20, 0, false)).resolves.toMatchObject({
      count: 1, messages: [{ uid: message.message_id, subject: message.subject, seen: false }],
    });
    await expect(client.read('default', message.message_id, 'INBOX')).resolves.toMatchObject({
      uid: message.message_id, subject: message.subject, text: message.text,
    });
    expect(upstream).toHaveBeenCalledTimes(3);
    for (const [input, init] of upstream.mock.calls) {
      expect(new URL(input instanceof Request ? input.url : String(input)).origin).toBe('http://office.internal');
      expect(init?.headers).not.toHaveProperty('authorization');
    }
  });

  it('blocks mutations and never lets the fictional bearer escape to another URL', async () => {
    const { client, fetcher, upstream } = fixture();
    await expect(client.send('default', 'buyer@example.com', 'Subject', 'Body', '', [])).rejects.toThrow(/HTTP 405/);
    expect(upstream).not.toHaveBeenCalled();

    const escaped = await fetcher('https://example.com/private', {
      headers: { authorization: `Bearer ${estateDemoTransport.token}` },
    });
    expect(escaped.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('opens an unread demo message without attempting a provider mutation', async () => {
    const { fetcher } = fixture();
    const fetch = vi.fn(fetcher);
    const service = new EmailService(resolveEmailSettings(hostedEmailConfig), { fetch });
    await expect(service.read(undefined, message.message_id, 'INBOX')).resolves.toMatchObject({
      uid: message.message_id, seen: false,
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[1]?.method ?? 'GET').toBe('GET');
  });

  it('leaves unrelated fetches unchanged', async () => {
    const { fetcher, upstream } = fixture();
    const response = await fetcher('https://example.com/public');
    expect(await response.json()).toEqual({ passthrough: true });
    expect(upstream).toHaveBeenCalledOnce();
  });
});
