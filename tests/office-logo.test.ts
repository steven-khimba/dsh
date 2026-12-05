import { describe, expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import type { Env } from '../apps/gateway/src/types.js';
import { accountRequest, environment } from './helpers.js';

const path = '/api/office-logo';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2uoAAAAASUVORK5CYII=', 'base64');
const webp = Uint8Array.from([1, 2, 3]);

function upload(body: BodyInit = new Uint8Array(png), contentType = 'image/png') {
  const request = accountRequest(path, 'PUT');
  request.headers.set('content-type', contentType);
  return new Request(request, { body });
}

function mockImages(env: Env) {
  const output = vi.fn(async () => ({ contentType: () => 'image/webp', response: () => new Response(webp) }));
  env.ESTATE_IMAGES = { input: () => ({ transform: () => ({ output }) }) } as unknown as Env['ESTATE_IMAGES'];
  return output;
}

describe('office logo', () => {
  it('persists, replaces and removes a private logo for the selected organisation', async () => {
    const { env, db } = await environment();
    env.WORKSPACE_ROUTING = 'shared';
    mockImages(env);
  db.raw.exec("INSERT INTO memberships(organisation_id,user_id,role,status) VALUES ('org-a','bob','member','active')");

    const save = await app.fetch(upload(), env);
    expect(save.status).toBe(200);
    const { officeLogoURL } = await save.json() as { officeLogoURL: string };
    expect(await (await app.fetch(accountRequest('/api/me'), env)).json()).toMatchObject({ officeLogoURL });
    expect(await (await app.fetch(accountRequest('/api/me', 'GET', undefined, 'bob'), env)).json()).toMatchObject({ officeLogoURL: null });
    expect((await app.fetch(accountRequest(officeLogoURL, 'GET', undefined, 'bob'), env)).status).toBe(404);
    expect((await app.fetch(new Request(`${env.APP_ORIGIN}${officeLogoURL}`), env)).status).toBe(401);

    db.raw.exec("UPDATE sessions SET organisation_id='org-a' WHERE user_id='bob'");
    const logo = await app.fetch(accountRequest(officeLogoURL, 'GET', undefined, 'bob'), env);
    expect(logo.headers.get('content-type')).toBe('image/webp');
    expect(logo.headers.get('cache-control')).toBe('no-store');
    expect(new Uint8Array(await logo.arrayBuffer())).toEqual(webp);
    expect((await app.fetch(accountRequest(path, 'DELETE', undefined, 'bob', 'org-a'), env)).status).toBe(403);

    const replaced = await (await app.fetch(upload(), env)).json() as { officeLogoURL: string };
    expect(replaced.officeLogoURL).not.toBe(officeLogoURL);
    expect((await app.fetch(accountRequest(officeLogoURL), env)).status).toBe(404);
    expect((await app.fetch(accountRequest(path, 'DELETE'), env)).status).toBe(200);
    expect((await app.fetch(accountRequest(replaced.officeLogoURL), env)).status).toBe(404);
    expect(await (await app.fetch(accountRequest('/api/me'), env)).json()).toMatchObject({ officeLogoURL: null });
  });

  it('rejects invalid images and a role revoked while processing', async () => {
    const { env, db } = await environment();
    const output = mockImages(env);
    expect((await app.fetch(upload('<svg/>', 'image/svg+xml'), env)).status).toBe(415);
    expect((await app.fetch(upload('<svg/>'), env)).status).toBe(415);
    expect((await app.fetch(upload(new Uint8Array(2 * 1024 * 1024 + 1)), env)).status).toBe(413);
    expect(output).not.toHaveBeenCalled();
    output.mockRejectedValueOnce(new Error('invalid image'));
    expect((await app.fetch(upload(), env)).status).toBe(422);
    output.mockImplementationOnce(async () => {
      db.raw.exec("UPDATE memberships SET role='member' WHERE user_id='alice'");
      return { contentType: () => 'image/webp', response: () => new Response(webp) };
    });
    expect((await app.fetch(upload(), env)).status).toBe(403);
    expect((await app.fetch(upload(), env)).status).toBe(403);
    expect(await (await app.fetch(accountRequest('/api/me'), env)).json()).toMatchObject({ officeLogoURL: null });
  });
});
