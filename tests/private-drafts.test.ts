import { describe, expect, it } from 'vitest';
import app from '../apps/gateway/src/index.js';
import { purgeExpiredDrafts } from '../apps/gateway/src/drafts.js';
import { now } from '../apps/gateway/src/security.js';
import { accountRequest, environment } from './helpers.js';

const path = '/api/drafts/chat:first';
const draft = (data: string, revision: string | null = null, writeId = crypto.randomUUID()) => ({
  kind: 'chat', resourceId: 'first', baseRevision: null, revision, writeId, data: { text: data },
});

describe('private draft revisions', () => {
  it('recovers a lost response without overwriting another device and deletes only the committed revision', async () => {
    const { env } = await environment();
    const first = draft('Initial text');
    const put = (input: ReturnType<typeof draft>) => app.fetch(accountRequest(path, 'PUT', input), env);
    const response = await put(first);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ draft: { revision: first.writeId, data: first.data } });
    expect(await (await put(first)).json()).toMatchObject({ draft: { revision: first.writeId } });
    expect((await put({ ...first, data: { text: 'Changed request' } })).status).toBe(409);

    const newer = draft('A second device edited this', first.writeId);
    expect((await put(newer)).status).toBe(200);
    expect(await (await put(draft('The first device continued editing', first.writeId))).json()).toMatchObject({
      code: 'draft_conflict', current: { revision: newer.writeId, data: newer.data },
    });
    const deletion = accountRequest(path, 'DELETE');
    deletion.headers.set('if-match', first.writeId);
    expect((await app.fetch(deletion, env)).status).toBe(409);
    const freshDeletion = accountRequest(path, 'DELETE');
    freshDeletion.headers.set('if-match', newer.writeId);
    expect((await app.fetch(freshDeletion, env)).status).toBe(204);
    expect((await app.fetch(accountRequest(path), env)).status).toBe(404);
  });

  it('keeps drafts private even from another administrator in the same organisation', async () => {
    const { env, db } = await environment();
    db.raw.prepare("INSERT INTO memberships VALUES ('org-a','bob','admin','active')").run();
    db.raw.prepare("UPDATE sessions SET organisation_id='org-a' WHERE user_id='bob'").run();
    expect((await app.fetch(accountRequest(path, 'PUT', draft('Alice private text')), env)).status).toBe(200);
    expect((await app.fetch(accountRequest(path, 'GET', undefined, 'bob'), env)).status).toBe(404);
    const bobList = await app.fetch(accountRequest('/api/drafts', 'GET', undefined, 'bob'), env);
    expect(await bobList.json()).toEqual({ drafts: [] });
    expect(await (await app.fetch(accountRequest('/api/drafts'), env)).json()).toMatchObject({ drafts: [{ id: 'chat:first' }] });
    const row = await (await app.fetch(accountRequest('/api/drafts'), env)).json<{ drafts: { data?: unknown }[] }>();
    expect(row.drafts[0]?.data).toBeUndefined();
  });

  it('expires old drafts and removes drafts on revocation', async () => {
    const { env, db } = await environment();
    expect((await app.fetch(accountRequest(path, 'PUT', draft('Temporary text')), env)).status).toBe(200);
    db.raw.prepare('UPDATE office_drafts SET updated_at=?').run(now() - 31 * 86400);
    expect((await app.fetch(accountRequest(path), env)).status).toBe(404);
    await purgeExpiredDrafts(env);
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM office_drafts').get()?.count).toBe(0);
    expect((await app.fetch(accountRequest(path, 'PUT', draft('More temporary text')), env)).status).toBe(200);
    db.raw.prepare("UPDATE memberships SET status='revoked' WHERE user_id='alice'").run();
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM office_drafts').get()?.count).toBe(0);
    expect((await app.fetch(accountRequest(path, 'PUT', draft('Revoked write')), env)).ok).toBe(false);
  });
});
