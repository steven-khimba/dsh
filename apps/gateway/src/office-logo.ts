import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { membership } from './db.js';
import { boundedBody, now } from './security.js';
import type { AppBindings } from './types.js';

export const officeLogo = new Hono<AppBindings>();

const maxUploadBytes = 2 * 1024 * 1024;
const maxLogoBytes = 256 * 1024;
const logoTypes = ['image/png', 'image/jpeg', 'image/webp'];
const canEditLogo = `SELECT o.id FROM organisations o
  JOIN memberships m ON m.organisation_id=o.id
  JOIN sessions s ON s.organisation_id=o.id AND s.user_id=m.user_id
  WHERE o.id=? AND s.token_hash=? AND s.expires_at>? AND o.deleted_at IS NULL
    AND m.status='active' AND m.role IN ('owner','admin')`;

export function officeLogoURL(organisationId: string, version: string): string {
  return `/api/office-logo/${encodeURIComponent(organisationId)}/${version}`;
}

officeLogo.get('/:organisationId/:version', async c => {
  const p = c.get('principal');
  const { organisationId, version } = c.req.param();
  if (organisationId !== p.organisationId) return c.notFound();
  await membership(c.env, p);
  const logo = await c.env.DB.prepare('SELECT image FROM organisation_logos WHERE organisation_id=? AND version=?')
    .bind(organisationId, version).first<{ image: number[] }>();
  if (!logo) return c.notFound();
  return new Response(new Uint8Array(logo.image), { headers: { 'content-type': 'image/webp' } });
});

officeLogo.put('/', async c => {
  const p = c.get('principal');
  await membership(c.env, p, ['owner', 'admin']);
  const images = c.env.ESTATE_IMAGES;
  if (!images) throw new HTTPException(503, { message: 'Logo uploads are temporarily unavailable.' });
  const contentType = c.req.header('content-type') ?? '';
  const unsupported = 'Choose a valid PNG, JPEG or WebP image.';
  if (!logoTypes.includes(contentType)) throw new HTTPException(415, { message: unsupported });
  const source = await boundedBody(c.req.raw, maxUploadBytes);
  const signature = new TextDecoder().decode(source.subarray(0, 12));
  const matchesType = contentType === 'image/png' ? source[0] === 0x89 && signature.slice(1, 4) === 'PNG'
    : contentType === 'image/jpeg' ? source[0] === 0xff && source[1] === 0xd8 && source[2] === 0xff
      : signature.startsWith('RIFF') && signature.slice(8) === 'WEBP';
  if (!matchesType) throw new HTTPException(415, { message: unsupported });

  let bytes;
  try {
    const logo = await images.input(new Blob([source]).stream() as ReadableStream<Uint8Array>)
      .transform({ width: 640, height: 240, fit: 'scale-down' })
      .output({ format: 'image/webp', quality: 90, anim: false });
    const response = logo.response();
    if (!response.ok || logo.contentType() !== 'image/webp') throw new Error('Invalid logo output');
    bytes = await boundedBody(response, maxLogoBytes);
    if (!bytes.length) throw new Error('Empty logo output');
  } catch {
    throw new HTTPException(422, { message: 'This image could not be used. Try a different PNG, JPEG or WebP.' });
  }

  const version = crypto.randomUUID();
  const saved = await c.env.DB.prepare(`INSERT INTO organisation_logos(organisation_id,version,image)
    SELECT id,?,? FROM (${canEditLogo}) WHERE true
    ON CONFLICT(organisation_id) DO UPDATE SET version=excluded.version,image=excluded.image RETURNING organisation_id`)
    .bind(version, bytes, p.organisationId, p.sessionHash, now()).first();
  if (!saved) throw new HTTPException(403, { message: 'Organisation access is not permitted' });
  return c.json({ officeLogoURL: officeLogoURL(p.organisationId!, version) });
});

officeLogo.delete('/', async c => {
  const p = c.get('principal');
  await membership(c.env, p, ['owner', 'admin']);
  await c.env.DB.prepare(`DELETE FROM organisation_logos WHERE organisation_id IN (${canEditLogo})`)
    .bind(p.organisationId, p.sessionHash, now()).run();
  return c.json({ officeLogoURL: null });
});
