import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { now } from '../apps/gateway/src/security.js';
import type { Env } from '../apps/gateway/src/types.js';
import { reconcileWebsiteMedia } from '../apps/gateway/src/website-media.js';
import { accountRequest, environment } from './helpers.js';

const png = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2uoAAAAASUVORK5CYII=',
  'base64',
));
const publicHeaders = { 'x-crm-site-id': 'site-a', authorization: `Bearer ${'a'.repeat(32)}` };

function attachCrm(env: Env) {
  env.CRM = { fetch: vi.fn(async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === '/crm/v1/operations/website.site.configuration.get') {
      return Response.json({ result: { siteId: request.headers.get('x-crm-agency-id') === 'org-b' ? 'site-b' : 'site-a' } });
    }
    if (path === '/crm/v1/website/catalogue/site') {
      if (request.headers.get('x-crm-site-id') !== 'site-a'
        || request.headers.get('authorization') !== `Bearer ${'a'.repeat(32)}`) {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }
      return Response.json({ result: { siteId: 'site-a', name: 'Coonan Property',
        offices: [{ id: 'maynooth', name: 'Maynooth', address: 'Main Street, Maynooth' }] } });
    }
    return Response.json({ error: 'Unexpected CRM route' }, { status: 404 });
  }) } as unknown as Env['CRM'];
}

interface StoredObject {
  bytes: Uint8Array;
  contentType: string;
  metadata: Record<string, string>;
}

function attachMediaBindings(env: Env) {
  const objects = new Map<string, StoredObject>();
  env.WEBSITE_MEDIA_MAX_STORAGE_BYTES = String(2 * 1024 * 1024);
  const info = vi.fn(async (stream: ReadableStream<Uint8Array>) => {
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    return { format: 'image/png', fileSize: bytes.length, width: 1, height: 1 };
  });
  const input = vi.fn((stream: ReadableStream<Uint8Array>) => ({ transform: () => ({ output: async () => {
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    return { contentType: () => 'image/png', response: () => new Response(bytes) };
  } }) }));
  env.ESTATE_IMAGES = { info, input } as unknown as ImagesBinding;
  const object = (key: string, stored: StoredObject, body: boolean) => ({
    key,
    size: stored.bytes.length,
    etag: 'etag',
    httpEtag: '"etag"',
    uploaded: new Date(),
    checksums: {},
    httpMetadata: { contentType: stored.contentType },
    customMetadata: stored.metadata,
    range: { offset: 0, length: stored.bytes.length },
    storageClass: 'Standard',
    ...(body ? { body: new Response(stored.bytes).body! } : {}),
  });
  const put = vi.fn(async (key: string, bytes: Uint8Array, options: R2PutOptions) => {
    objects.set(key, {
      bytes: new Uint8Array(bytes),
      contentType: options.httpMetadata && 'contentType' in options.httpMetadata ? options.httpMetadata.contentType ?? '' : '',
      metadata: options.customMetadata ?? {},
    });
    return object(key, objects.get(key)!, false);
  });
  const head = vi.fn(async (key: string) => {
    const stored = objects.get(key);
    return stored ? object(key, stored, false) : null;
  });
  const get = vi.fn(async (key: string) => {
    const stored = objects.get(key);
    return stored ? object(key, stored, true) : null;
  });
  const remove = vi.fn(async (key: string) => { objects.delete(key); });
  env.FILES = { put, head, get, delete: remove } as unknown as R2Bucket;
  return { objects, info, input, put, head, get, remove };
}

function uploadRequest(key: string, bytes: Uint8Array = png, user = 'alice', siteId = 'site-a') {
  const base = accountRequest('/api/website-pages/news/media', 'POST', undefined, user);
  const headers = new Headers(base.headers);
  headers.set('content-type', 'image/png');
  headers.set('x-idempotency-key', key);
  headers.set('x-website-site-id', siteId);
  return new Request(base, { headers, body: bytes });
}

function mutation(path: string, body: unknown, key = crypto.randomUUID()) {
  const request = accountRequest(path, 'POST', body);
  request.headers.set('x-idempotency-key', key);
  return request;
}

function articleContent(mediaId: string) {
  return {
    kind: 'news',
    title: 'A local market update',
    summary: 'A concise update from our local property team.',
    sourcePublishedAt: now() - 86_400,
    blocks: [{ type: 'paragraph', text: 'Demand remained steady across the local market.' }],
    heroImage: { mediaId, alt: 'Exterior view of a detached house in Kildare' },
  };
}

describe('DSH-managed News media', () => {
  it('uploads idempotently and serves only the exact currently published reference', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    const r2 = attachMediaBindings(env);
    const operation = crypto.randomUUID();
    const uploaded = await app.fetch(uploadRequest(operation), env);
    expect(uploaded.status).toBe(201);
    const uploadBody = await uploaded.json() as { media: { id: string; state: string; bytes: number }; replayed: boolean };
    expect(uploadBody).toMatchObject({ replayed: false, media: { state: 'ready', bytes: png.length } });
    expect((await app.fetch(uploadRequest(operation), env)).status).toBe(200);
    expect(r2.put).toHaveBeenCalledTimes(1);
    const different = png.slice(); different[40] = different[40]! ^ 1;
    expect((await app.fetch(uploadRequest(operation, different), env)).status).toBe(409);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='website.news.media.uploaded'").get())
      .toEqual({ count: 1 });

    const staffMediaPath = `/api/website-pages/news/media/${uploadBody.media.id}`;
    const staffMedia = await app.fetch(accountRequest(staffMediaPath), env);
    expect(staffMedia.status).toBe(200);
    expect(staffMedia.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await staffMedia.arrayBuffer())).toEqual(png);
    const staffHead = await app.fetch(accountRequest(staffMediaPath, 'HEAD'), env);
    expect(staffHead.status).toBe(200);
    expect((await staffHead.arrayBuffer()).byteLength).toBe(0);

    const draftRequest = accountRequest('/api/website-pages/news/image-update/draft', 'PUT', {
      siteId: 'site-a', expectedRevision: null, content: articleContent(uploadBody.media.id),
    });
    draftRequest.headers.set('x-idempotency-key', crypto.randomUUID());
    const draft = await app.fetch(draftRequest, env);
    expect(draft.status).toBe(201);
    const article = (await draft.json() as { article: { id: string; revision: number; latestVersion: { id: string } } }).article;
    const publish = await app.fetch(mutation(`/api/website-pages/${article.id}/publish`, {
      expectedRevision: article.revision, versionId: article.latestVersion.id, confirmed: true,
    }), env);
    expect(publish.status).toBe(200);
    const mediaPath = `/website/v1/public/news/image-update/media/${uploadBody.media.id}`;
    const get = await app.fetch(new Request(`https://office.example.com${mediaPath}`, { headers: publicHeaders }), env);
    expect(get.status, await get.clone().text()).toBe(200);
    expect(get.headers.get('content-type')).toBe('image/png');
    expect(get.headers.get('content-length')).toBe(String(png.length));
    expect(get.headers.get('cache-control')).toBe('no-store');
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(png);
    const head = await app.fetch(new Request(`https://office.example.com${mediaPath}`, { method: 'HEAD', headers: publicHeaders }), env);
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String(png.length));
    expect((await head.arrayBuffer()).byteLength).toBe(0);
    expect((await app.fetch(new Request(`https://office.example.com/website/v1/public/news/wrong/media/${uploadBody.media.id}`, {
      headers: publicHeaders,
    }), env)).status).toBe(404);
    expect((await app.fetch(new Request(`https://office.example.com/website/v1/public/news/image-update/media/${crypto.randomUUID()}`, {
      headers: publicHeaders,
    }), env)).status).toBe(404);
    expect((await app.fetch(new Request(`https://office.example.com${mediaPath}`, { headers: {
      ...publicHeaders, authorization: `Bearer ${'b'.repeat(32)}`,
    } }), env)).status).toBe(403);
    const index = await (await app.fetch(new Request('https://office.example.com/website/v1/public/news', {
      headers: publicHeaders,
    }), env)).json();
    expect(index).toMatchObject({ articles: [{ heroImage: articleContent(uploadBody.media.id).heroImage }] });
    const storage = db.raw.prepare('SELECT storage_key,digest FROM estate_website_media WHERE id=?')
      .get(uploadBody.media.id) as { storage_key: string; digest: string };
    const stored = r2.objects.get(storage.storage_key);
    if (!stored) throw new Error('Expected the uploaded R2 object.');
    stored.metadata.sha256 = '0'.repeat(64);
    expect((await app.fetch(new Request(`https://office.example.com${mediaPath}`, { headers: publicHeaders }), env)).status).toBe(404);
    stored.metadata.sha256 = storage.digest;

    const publishedArticle = (await publish.json() as { article: { id: string; revision: number } }).article;
    expect((await app.fetch(mutation(`/api/website-pages/news/${publishedArticle.id}/unpublish`, {
      expectedRevision: publishedArticle.revision, confirmed: true,
    }), env)).status).toBe(200);
    expect((await app.fetch(new Request(`https://office.example.com${mediaPath}`, { headers: publicHeaders }), env)).status).toBe(404);
  });

  it('fails closed for invalid images, access, quota, attachment and object verification', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    const r2 = attachMediaBindings(env);
    const validImages = env.ESTATE_IMAGES;
    delete env.WEBSITE_MEDIA_MAX_STORAGE_BYTES;
    expect((await app.fetch(uploadRequest(crypto.randomUUID()), env)).status).toBe(503);
    env.WEBSITE_MEDIA_MAX_STORAGE_BYTES = String(2 * 1024 * 1024);
    const wrongSite = await app.fetch(uploadRequest(crypto.randomUUID(), png, 'alice', 'site-b'), env);
    expect(wrongSite.status).toBe(403);
    db.raw.prepare("UPDATE memberships SET role='member' WHERE organisation_id='org-b' AND user_id='bob'").run();
    expect((await app.fetch(uploadRequest(crypto.randomUUID(), png, 'bob', 'site-b'), env)).status).toBe(403);
    db.raw.prepare("UPDATE memberships SET role='owner' WHERE organisation_id='org-b' AND user_id='bob'").run();
    const oversized = new Uint8Array(2 * 1024 * 1024 + 1); oversized.set(png.subarray(0, 8));
    expect((await app.fetch(uploadRequest(crypto.randomUUID(), oversized), env)).status).toBe(413);
    const svg = new TextEncoder().encode('<svg/>');
    expect((await app.fetch(uploadRequest(crypto.randomUUID(), svg), env)).status).toBe(415);
    const polyglot = new Uint8Array(png.length + 4); polyglot.set(png); polyglot.set([0x50, 0x4b, 0x03, 0x04], png.length);
    expect((await app.fetch(uploadRequest(crypto.randomUUID(), polyglot), env)).status).toBe(415);
    env.ESTATE_IMAGES = { info: vi.fn(async () => ({ format: 'image/png', fileSize: png.length, width: 4_000, height: 1 })) } as unknown as ImagesBinding;
    expect((await app.fetch(uploadRequest(crypto.randomUUID()), env)).status).toBe(422);
    env.ESTATE_IMAGES = validImages;
    env.WEBSITE_MEDIA_MAX_STORAGE_BYTES = String(png.length - 1);
    expect((await app.fetch(uploadRequest(crypto.randomUUID()), env)).status).toBe(409);
    env.WEBSITE_MEDIA_MAX_STORAGE_BYTES = String(2 * 1024 * 1024);
    const uploaded = await app.fetch(uploadRequest(crypto.randomUUID()), env);
    const mediaId = (await uploaded.json() as { media: { id: string } }).media.id;
    expect((await app.fetch(accountRequest(`/api/website-pages/news/media/${mediaId}`, 'GET', undefined, 'bob'), env)).status).toBe(404);
    const row = db.raw.prepare('SELECT storage_key FROM estate_website_media WHERE id=?').get(mediaId) as { storage_key: string };
    r2.objects.get(row.storage_key)!.metadata.sha256 = '0'.repeat(64);
    const draftRequest = accountRequest('/api/website-pages/news/verification-update/draft', 'PUT', {
      siteId: 'site-a', expectedRevision: null, content: articleContent(mediaId),
    });
    draftRequest.headers.set('x-idempotency-key', crypto.randomUUID());
    const draft = await app.fetch(draftRequest, env);
    expect(draft.status).toBe(201);
    const article = (await draft.json() as { article: { id: string; revision: number; latestVersion: { id: string } } }).article;
    expect((await app.fetch(mutation(`/api/website-pages/${article.id}/publish`, {
      expectedRevision: article.revision, versionId: article.latestVersion.id, confirmed: true,
    }), env)).status).toBe(409);
    const foreign = accountRequest('/api/website-pages/news/foreign-image/draft', 'PUT', {
      siteId: 'site-b', expectedRevision: null, content: articleContent(mediaId),
    }, 'bob');
    foreign.headers.set('x-idempotency-key', crypto.randomUUID());
    expect((await app.fetch(foreign, env)).status).toBe(409);
  });

  it('does not attach media reclaimed after the readiness check', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    attachMediaBindings(env);
    const uploaded = await app.fetch(uploadRequest(crypto.randomUUID()), env);
    const mediaId = (await uploaded.json() as { media: { id: string } }).media.id;
    const originalBatch = env.DB.batch.bind(env.DB);
    let reclaimed = false;
    env.DB.batch = (statements => {
      if (!reclaimed) {
        reclaimed = true;
        db.raw.prepare("UPDATE estate_website_media SET state='delete_pending',delete_requested_at=? WHERE id=? AND state='ready'")
          .run(now(), mediaId);
      }
      return originalBatch(statements);
    }) as typeof env.DB.batch;

    const draftRequest = accountRequest('/api/website-pages/news/reclaimed-image/draft', 'PUT', {
      siteId: 'site-a', expectedRevision: null, content: articleContent(mediaId),
    });
    draftRequest.headers.set('x-idempotency-key', crypto.randomUUID());
    const draft = await app.fetch(draftRequest, env);

    expect(draft.status).toBe(409);
    expect(db.raw.prepare("SELECT state FROM estate_website_media WHERE id=?").get(mediaId))
      .toEqual({ state: 'delete_pending' });
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_website_pages WHERE slug='reclaimed-image'").get())
      .toEqual({ count: 0 });
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_website_page_versions').get()).toEqual({ count: 0 });
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_operation_receipts').get()).toEqual({ count: 0 });
  });

  it('keeps an existing article unchanged when its newly selected media is reclaimed', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    attachMediaBindings(env);
    const uploaded = await app.fetch(uploadRequest(crypto.randomUUID()), env);
    const mediaId = (await uploaded.json() as { media: { id: string } }).media.id;
    const { heroImage: _heroImage, ...withoutImage } = articleContent(mediaId);
    const initialRequest = accountRequest('/api/website-pages/news/existing-article/draft', 'PUT', {
      siteId: 'site-a', expectedRevision: null, content: withoutImage,
    });
    initialRequest.headers.set('x-idempotency-key', crypto.randomUUID());
    const initial = await app.fetch(initialRequest, env);
    expect(initial.status).toBe(201);
    const article = (await initial.json() as { article: { revision: number } }).article;

    const originalBatch = env.DB.batch.bind(env.DB);
    let reclaimed = false;
    env.DB.batch = (statements => {
      if (!reclaimed) {
        reclaimed = true;
        db.raw.prepare("UPDATE estate_website_media SET state='delete_pending',delete_requested_at=? WHERE id=? AND state='ready'")
          .run(now(), mediaId);
      }
      return originalBatch(statements);
    }) as typeof env.DB.batch;
    const updateRequest = accountRequest('/api/website-pages/news/existing-article/draft', 'PUT', {
      siteId: 'site-a', expectedRevision: article.revision, content: articleContent(mediaId),
    });
    updateRequest.headers.set('x-idempotency-key', crypto.randomUUID());
    const update = await app.fetch(updateRequest, env);

    expect(update.status).toBe(409);
    expect(db.raw.prepare("SELECT revision FROM estate_website_pages WHERE slug='existing-article'").get())
      .toEqual({ revision: 1 });
    expect(db.raw.prepare(`SELECT COUNT(*) AS count FROM estate_website_page_versions version
      JOIN estate_website_pages page ON page.id=version.page_id WHERE page.slug='existing-article'`).get())
      .toEqual({ count: 1 });
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_operation_receipts').get()).toEqual({ count: 1 });
  });

  it('stores only the decoded and re-encoded image output', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    const r2 = attachMediaBindings(env);
    const source = new Uint8Array(png.length + 4);
    source.set(png.subarray(0, png.length - 12));
    source.set([0x50, 0x4b, 0x03, 0x04], png.length - 12);
    source.set(png.subarray(png.length - 12), png.length - 8);
    r2.input.mockImplementationOnce((_stream: ReadableStream<Uint8Array>) => ({ transform: () => ({ output: async () => ({
      contentType: () => 'image/png', response: () => new Response(png),
    }) }) }));
    const response = await app.fetch(uploadRequest(crypto.randomUUID(), source), env);
    expect(response.status, await response.clone().text()).toBe(201);
    const mediaId = (await response.json() as { media: { id: string; bytes: number } }).media.id;
    const row = db.raw.prepare('SELECT storage_key,bytes FROM estate_website_media WHERE id=?')
      .get(mediaId) as { storage_key: string; bytes: number };
    expect(row.bytes).toBe(png.length);
    expect(r2.objects.get(row.storage_key)?.bytes).toEqual(png);
    expect(r2.objects.get(row.storage_key)?.bytes).not.toEqual(source);
  });

  it('serialises quota reservations, recovers ambiguous writes and refuses expired retries', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    const r2 = attachMediaBindings(env);
    env.WEBSITE_MEDIA_MAX_STORAGE_BYTES = String(png.length);
    const competing = await Promise.all([
      app.fetch(uploadRequest(crypto.randomUUID()), env),
      app.fetch(uploadRequest(crypto.randomUUID()), env),
    ]);
    expect(competing.map(response => response.status).sort()).toEqual([201, 409]);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM estate_website_media WHERE state IN ('pending','ready','delete_pending')").get())
      .toEqual({ count: 1 });

    db.raw.exec('DELETE FROM estate_website_media');
    r2.objects.clear();
    const ambiguous = crypto.randomUUID();
    r2.put.mockImplementationOnce(async (key: string, bytes: Uint8Array, options: R2PutOptions) => {
      r2.objects.set(key, { bytes: new Uint8Array(bytes),
        contentType: options.httpMetadata && 'contentType' in options.httpMetadata ? options.httpMetadata.contentType ?? '' : '',
        metadata: options.customMetadata ?? {} });
      throw new Error('Ambiguous R2 timeout');
    });
    expect((await app.fetch(uploadRequest(ambiguous), env)).status).toBe(201);
    expect(db.raw.prepare('SELECT state FROM estate_website_media WHERE upload_operation_id=?').get(ambiguous))
      .toEqual({ state: 'ready' });

    db.raw.exec('DELETE FROM estate_website_media');
    r2.objects.clear();
    const expired = crypto.randomUUID();
    r2.put.mockRejectedValueOnce(new Error('R2 unavailable'));
    expect((await app.fetch(uploadRequest(expired), env)).status).toBe(503);
    db.raw.prepare('UPDATE estate_website_media SET created_at=?,reservation_expires_at=? WHERE upload_operation_id=?')
      .run(now() - 2, now() - 1, expired);
    expect((await app.fetch(uploadRequest(expired), env)).status).toBe(409);
  });

  it('coalesces simultaneous identical uploads when quota has room for only one reservation', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    attachMediaBindings(env);
    env.WEBSITE_MEDIA_MAX_STORAGE_BYTES = String(png.length);
    const operation = crypto.randomUUID();
    const responses = await Promise.all([
      app.fetch(uploadRequest(operation), env),
      app.fetch(uploadRequest(operation), env),
    ]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 201]);
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_website_media WHERE upload_operation_id=?')
      .get(operation)).toEqual({ count: 1 });
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE action='website.news.media.uploaded'").get())
      .toEqual({ count: 1 });
  });

  it('refuses to overwrite a concurrent pending upload if normalisation output changes', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    const r2 = attachMediaBindings(env);
    const changed = png.slice(); changed[40] = changed[40]! ^ 1;
    let calls = 0;
    let release = () => {};
    const bothNormalised = new Promise<void>(resolve => { release = resolve; });
    r2.input.mockImplementation((_stream: ReadableStream<Uint8Array>) => {
      const call = ++calls;
      if (calls === 2) release();
      return { transform: () => ({ output: async () => {
        await bothNormalised;
        const bytes = call === 1 ? png : changed;
        return { contentType: () => 'image/png', response: () => new Response(bytes) };
      } }) };
    });
    const operation = crypto.randomUUID();
    const responses = await Promise.all([
      app.fetch(uploadRequest(operation), env),
      app.fetch(uploadRequest(operation), env),
    ]);
    expect(responses.map(response => response.status).sort()).toEqual([201, 503]);
    expect(db.raw.prepare('SELECT COUNT(*) AS count FROM estate_website_media WHERE upload_operation_id=?')
      .get(operation)).toEqual({ count: 1 });
    expect(r2.put).toHaveBeenCalledTimes(1);
  });

  it('leases expired uploads and retries deletion without losing the tombstone', async () => {
    const { env, db } = await environment();
    const r2 = attachMediaBindings(env);
    const id = crypto.randomUUID();
    const key = `website-news/v1/org-a/${id}/${'a'.repeat(64)}`;
    db.raw.prepare(`INSERT INTO estate_website_media(
      id,organisation_id,kind,storage_key,digest,content_type,bytes,width,height,state,
      upload_operation_id,upload_fingerprint,reservation_expires_at,created_by,created_at
    ) VALUES(?,?,?,?,?,'image/png',?,1,1,'pending',?,?,?,'alice',?)`).run(
      id, 'org-a', 'news_hero', key, 'a'.repeat(64), png.length, crypto.randomUUID(), 'fingerprint', now() - 1, now() - 86_400,
    );
    r2.objects.set(key, { bytes: png, contentType: 'image/png', metadata: {
      mediaId: id, organisationId: 'org-a', sha256: 'a'.repeat(64),
    } });
    r2.remove.mockRejectedValueOnce(new Error('R2 unavailable'));
    await reconcileWebsiteMedia(env);
    expect(db.raw.prepare('SELECT state,last_error_code,lease_token FROM estate_website_media WHERE id=?').get(id))
      .toEqual({ state: 'delete_pending', last_error_code: 'storage_delete_failed', lease_token: null });
    await reconcileWebsiteMedia(env);
    expect(db.raw.prepare('SELECT state,deleted_at,lease_token FROM estate_website_media WHERE id=?').get(id))
      .toEqual({ state: 'deleted', deleted_at: expect.any(Number), lease_token: null });
    expect(r2.objects.has(key)).toBe(false);
  });

  it('retains media referenced by any immutable version until that history is removed', async () => {
    const { env, db } = await environment();
    attachCrm(env);
    attachMediaBindings(env);
    const uploaded = await app.fetch(uploadRequest(crypto.randomUUID()), env);
    const mediaId = (await uploaded.json() as { media: { id: string } }).media.id;
    db.raw.prepare(`INSERT INTO estate_website_pages(
      id,organisation_id,site_id,page_type,slug,revision,created_by,created_at,updated_by,updated_at
    ) VALUES('page-history','org-a','site-a','standard','history',1,'alice',1,'alice',1)`).run();
    db.raw.prepare(`INSERT INTO estate_website_page_versions(
      id,organisation_id,page_id,version,content_json,created_by,created_at
    ) VALUES('version-history','org-a','page-history',1,?,'alice',1)`).run(JSON.stringify(articleContent(mediaId)));
    db.raw.prepare('UPDATE estate_website_media SET created_at=? WHERE id=?').run(now() - 8 * 86_400, mediaId);
    await reconcileWebsiteMedia(env);
    expect(db.raw.prepare('SELECT state FROM estate_website_media WHERE id=?').get(mediaId)).toEqual({ state: 'ready' });
    db.raw.prepare("DELETE FROM estate_website_pages WHERE id='page-history'").run();
    await reconcileWebsiteMedia(env);
    expect(db.raw.prepare('SELECT state FROM estate_website_media WHERE id=?').get(mediaId)).toEqual({ state: 'deleted' });
  });
});
