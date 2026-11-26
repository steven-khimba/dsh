import type { Handler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { agencyExperienceEnabled } from './account-profile.js';
import { membership, privateWorkspace } from './db.js';
import { listPrivateDrafts } from './drafts.js';
import { estateTodayAttention } from './estate-workflow.js';
import { ServerTiming } from './server-timing.js';
import type { AppBindings } from './types.js';

export const today: Handler<AppBindings> = async c => {
  const timing = new ServerTiming();
  const principal = c.get('principal');
  await timing.measure('today_membership', () => membership(c.env, principal));
  const organisationId = principal.organisationId!;
  const enabled = agencyExperienceEnabled(c.env, organisationId)
    && await timing.measure('today_config', () => c.env.DB.prepare('SELECT 1 FROM estate_settings WHERE organisation_id=? AND enabled=1')
      .bind(organisationId).first());
  if (!enabled) throw new HTTPException(404, { message: 'Today is unavailable for this agency' });
  const section = z.enum(['attention', 'work', 'schedule']).parse(c.req.query('section'));
  const updatedAt = new Date().toISOString();
  if (section === 'attention') {
    const preview = await estateTodayAttention(c.env, organisationId, principal.userId, timing);
    c.header('Server-Timing', timing.header());
    return c.json({ section, updatedAt, items: preview.items,
      attentionIncomplete: preview.incomplete, attentionScanned: preview.scanned });
  }
  const workspace = await timing.measure('today_workspace', () => privateWorkspace(c.env, principal));
  const stub = c.env.WORKSPACES.getByName(workspace.id);
  await timing.measure('today_init', () => stub.initialise(workspace.id));
  if (section === 'schedule') {
    const items = await timing.measure('today_schedule', () => stub.todaySchedule());
    c.header('Server-Timing', timing.header());
    return c.json({ section, updatedAt, items });
  }
  const [items, privateDrafts] = await Promise.all([
    timing.measure('today_work', () => stub.todayWork()),
    timing.measure('today_drafts', () => listPrivateDrafts(c.env, principal, 5)),
  ]);
  c.header('Server-Timing', timing.header());
  return c.json({ section, updatedAt, items, ...privateDrafts });
};
