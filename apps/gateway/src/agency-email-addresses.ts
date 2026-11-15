import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { audit, membership } from './db.js';
import { boundedJson } from './security.js';
import type { AppBindings } from './types.js';

const emailAddress = z.object({
  id: z.string().min(1).max(40).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  label: z.string().trim().min(1).max(80),
  address: z.string().trim().toLowerCase().max(254).pipe(z.email()),
}).strict();

const emailAddresses = z.array(emailAddress).max(20).superRefine((addresses, context) => {
  const ids = new Set<string>();
  const values = new Set<string>();
  for (const [index, item] of addresses.entries()) {
    if (ids.has(item.id)) context.addIssue({ code: 'custom', path: [index, 'id'], message: 'Email address IDs must be unique.' });
    if (values.has(item.address)) context.addIssue({ code: 'custom', path: [index, 'address'], message: 'Email addresses must be unique.' });
    ids.add(item.id);
    values.add(item.address);
  }
});

const update = z.object({ addresses: emailAddresses }).strict();
const emailAddressesJsonMaximumBytes = 64 * 1024;
export type AgencyEmailAddress = z.infer<typeof emailAddress>;

export function parseAgencyEmailAddresses(value: string): readonly AgencyEmailAddress[] {
  let decoded: unknown;
  try { decoded = JSON.parse(value); }
  catch { throw new HTTPException(500, { message: 'The agency email address settings are invalid.' }); }
  const parsed = emailAddresses.safeParse(decoded);
  if (!parsed.success) throw new HTTPException(500, { message: 'The agency email address settings are invalid.' });
  return parsed.data;
}

export const agencyEmailAddresses = new Hono<AppBindings>();

agencyEmailAddresses.get('/', async c => {
  const principal = c.get('principal');
  await membership(c.env, principal);
  const row = await c.env.DB.prepare('SELECT email_addresses_json FROM estate_settings WHERE organisation_id=?')
    .bind(principal.organisationId).first<{ email_addresses_json: string }>();
  return c.json({ organisationId: principal.organisationId, addresses: row ? parseAgencyEmailAddresses(row.email_addresses_json) : [] });
});

agencyEmailAddresses.put('/', async c => {
  const principal = c.get('principal');
  await membership(c.env, principal, ['owner']);
  const input = update.parse(await boundedJson(c.req.raw, emailAddressesJsonMaximumBytes));
  const saved = await c.env.DB.prepare(`UPDATE estate_settings SET email_addresses_json=?
    WHERE organisation_id=? RETURNING email_addresses_json`)
    .bind(JSON.stringify(input.addresses), principal.organisationId).first<{ email_addresses_json: string }>();
  if (!saved) throw new HTTPException(404, { message: 'Agency settings are not available for this organisation.' });
  await audit(c.env, 'agency.email-addresses.updated', 'success', principal, 'agency-email-addresses');
  return c.json({ organisationId: principal.organisationId, addresses: parseAgencyEmailAddresses(saved.email_addresses_json) });
});
