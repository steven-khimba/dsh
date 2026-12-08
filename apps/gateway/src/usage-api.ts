import { HTTPException } from 'hono/http-exception';
import { Hono } from 'hono';
import { membership } from './db.js';
import { organisationUsage, usagePeriodSchema } from './model-usage.js';
import type { AppBindings } from './types.js';

/** Administrator-only, organisation-scoped model usage report. */
export const usageApi = new Hono<AppBindings>();

usageApi.get('/', async c => {
  const principal = c.get('principal');
  await membership(c.env, principal, ['owner', 'admin']);
  const organisationId = principal.organisationId;
  if (!organisationId) throw new HTTPException(409, { message: 'Choose an organisation first' });
  const period = usagePeriodSchema.parse(c.req.query('period') ?? 'month');
  return c.json(await organisationUsage(c.env, organisationId, period), 200, { 'cache-control': 'private, no-store' });
});
