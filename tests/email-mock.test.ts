import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { accountRequest, environment } from './helpers.js';
import { estateDemoMail } from '../apps/gateway/src/email-mock.js';

type Inbox = { mock: boolean; messages: { id: string; subject: string; from: string; date: string; text?: string }[]; nextCursor?: string };

describe('native email plugin demo transport', () => {
  const base = 'http://office.internal/email-demo/v0/inboxes/inbox%40estate-demo.example.com';
  const get = (suffix = '') => estateDemoMail(new Request(base + suffix));
  it('supplies the plugin account, paginated messages, search, dates and message body', async () => {
    expect(await get().json()).toMatchObject({ inbox_id: 'inbox@estate-demo.example.com' });
    const first = await get('/messages?limit=10').json() as any;
    expect(first.messages).toHaveLength(10);
    expect(first.next_page_token).toBe('10');
    const last = await get('/messages?limit=10&page_token=10').json() as any;
    expect(last.messages).toHaveLength(2);
    expect(last.next_page_token).toBeUndefined();
    const message = await get('/messages/mock-viewing-request').json() as any;
    expect(message).toMatchObject({ message_id: 'mock-viewing-request', labels: ['received', 'unread'], attachments: [] });
    expect(message.text).toContain('Thursday after 5pm');
    const search = await get('/messages/search?q=heating').json() as any;
    expect(search.messages.map((m: any) => m.message_id)).toEqual(['mock-maintenance', 'mock-ber']);
    const dated = await get('/messages?after=2026-11-11T10:00:00Z').json() as any;
    expect(dated.messages).toHaveLength(2);
    expect((await get('/messages?labels=sent').json() as any).messages).toEqual([]);
  });
  it('rejects unknown accounts, invalid filters and every mailbox mutation', async () => {
    expect(estateDemoMail(new Request(base.replace('inbox%40', 'other%40'))).status).toBe(404);
    expect(get('/messages/missing').status).toBe(404);
    for (const suffix of ['/messages?limit=0', '/messages?page_token=oops', '/messages?after=oops']) expect(get(suffix).status).toBe(400);
    for (const method of ['POST', 'PATCH', 'DELETE']) expect(estateDemoMail(new Request(base + '/messages/send', { method })).status).toBe(405);
  });
});

describe('estate agency mock inbox', () => {
  it('lists, paginates and reads fictional mail without a provider connection or writes', async () => {
    const { env, db, grants } = await environment();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const changes = db.raw.prepare('SELECT total_changes() AS count').get()?.count;
    const response = await app.fetch(accountRequest('/api/email/mock/inbox'), env);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-office-organisation')).toBe('org-a');
    const first = await response.json() as Inbox;
    expect(first.mock).toBe(true);
    expect(first.messages).toHaveLength(10);
    expect(first.nextCursor).toBeDefined();
    expect(first.messages.every(message => message.from.endsWith('@example.com>') && !message.text)).toBe(true);
    expect(first.messages.map(message => message.date)).toEqual(first.messages.map(message => message.date).sort().reverse());
    const next = await app.fetch(accountRequest(`/api/email/mock/inbox?cursor=${first.nextCursor}`), env);
    const second = await next.json() as Inbox;
    expect(next.status).toBe(200);
    expect(second.messages).toHaveLength(2);
    expect(second.nextCursor).toBeUndefined();
    const all = [...first.messages, ...second.messages];
    expect(new Set(all.map(message => message.id)).size).toBe(12);
    for (const summary of all) {
      const detail = await app.fetch(accountRequest(`/api/email/mock/messages/${summary.id}`), env);
      expect(detail.status).toBe(200);
      expect(await detail.json()).toMatchObject({ mock: true, message: { ...summary, text: expect.any(String) } });
    }
    expect(await (await app.fetch(accountRequest('/api/email/mock/inbox'), env)).json()).toEqual(first);
    expect(fetch).not.toHaveBeenCalled();
    expect(grants.access).not.toHaveBeenCalled();
    expect(db.raw.prepare('SELECT total_changes() AS count').get()?.count).toBe(changes);
  });

  it('requires a signed-in member of the selected organisation', async () => {
    const { env, db } = await environment();
    for (const path of ['/api/email/mock/inbox', '/api/email/mock/messages/mock-viewing-request']) {
      expect((await app.fetch(new Request(`${env.APP_ORIGIN}${path}`), env)).status).toBe(401);
    }
    const foreign = accountRequest('/api/email/mock/inbox');
    foreign.headers.set('x-office-organisation', 'org-b');
    expect((await app.fetch(foreign, env)).status).toBe(409);
    db.raw.exec("UPDATE memberships SET status='inactive' WHERE user_id='alice'");
    expect((await app.fetch(accountRequest('/api/email/mock/inbox'), env)).status).toBe(403);
  });

  it.each(['0', '-10', '1', '20', '10oops', 'https://example.com', ''])('rejects invalid pagination cursor %j', async cursor => {
    const { env } = await environment();
    expect((await app.fetch(accountRequest(`/api/email/mock/inbox?cursor=${encodeURIComponent(cursor)}`), env)).status).toBe(400);
  });

  it('returns 404 for unknown message IDs and preserves live-account permission checks', async () => {
    const { env } = await environment();
    expect((await app.fetch(accountRequest('/api/email/mock/messages/not-a-message'), env)).status).toBe(404);
    expect((await app.fetch(accountRequest('/api/email/google/inbox'), env)).status).toBe(403);
    expect((await app.fetch(accountRequest('/api/email/microsoft/inbox'), env)).status).toBe(403);
  });
});
