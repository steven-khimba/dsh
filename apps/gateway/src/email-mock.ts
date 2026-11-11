/**
 * Sole owner of demo email: the fictional corpus below backs both the /mock
 * routes (mounted by email.ts) and estateDemoMail for the workspace runtime
 * (via runtime/email-demo-transport.mjs). No provider calls, no persistence.
 */
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { membership } from './db.js';
import type { AppBindings } from './types.js';

// Fictional, immutable correspondence only. These are not CRM property or People records.
const examples = [
  {
    id: 'mock-viewing-request', subject: 'Viewing request — 18 Willow Park, Maynooth',
    from: 'Aoife Byrne <aoife.byrne@example.com>', date: '2026-11-11T10:45:00Z', unread: true,
    text: 'Hi,\n\nWe spotted the three-bedroom house at 18 Willow Park and would love to arrange a viewing. Would Thursday after 5pm or Saturday morning suit?\n\nWe are first-time buyers with mortgage approval in principle and no property to sell. Please let us know the available times.\n\nThanks,\nAoife',
  },
  {
    id: 'mock-offer', subject: 'Offer of €425,000 — 7 Ash Grove, Celbridge',
    from: 'Conor Walsh <conor.walsh@example.com>', date: '2026-11-11T10:20:00Z', unread: true,
    text: 'Hi Emma,\n\nFollowing yesterday’s viewing, we would like to offer €425,000 for 7 Ash Grove, subject to contract and survey. Our mortgage approval is in place and we can provide proof of funds securely if required.\n\nPlease put the offer to the vendor and let us know their response.\n\nKind regards,\nConor',
  },
  {
    id: 'mock-vendor-update', subject: 'Any feedback from Saturday’s viewings?',
    from: 'Niamh Doyle <niamh.doyle@example.com>', date: '2026-11-11T09:55:00Z', unread: true,
    text: 'Hi Emma,\n\nHave you had any feedback from the viewings at 18 Willow Park on Saturday? We would also appreciate an update on enquiries and whether anyone would like a second viewing.\n\nWe can make the house available this weekend if needed.\n\nThanks,\nNiamh',
  },
  {
    id: 'mock-solicitor-contracts', subject: 'Contracts issued — 42 Orchard Walk, Leixlip',
    from: 'Orla Keane <orla.keane@example.com>', date: '2026-11-11T09:30:00Z', unread: true,
    text: 'Dear Emma,\n\nWe have issued the draft contracts for 42 Orchard Walk to the purchaser’s solicitor. Please confirm the agreed contents list with the vendor and forward it when available.\n\nWe will update you once the initial enquiries have been received. No completion date has been agreed at this stage.\n\nRegards,\nOrla Keane\nExample Conveyancing',
  },
  {
    id: 'mock-rental-enquiry', subject: 'Rental enquiry — Apartment 6, River Court',
    from: 'Daniel O’Brien <daniel.obrien@example.com>', date: '2026-11-11T09:05:00Z', unread: false,
    text: 'Hello,\n\nIs the two-bedroom apartment at River Court still available? We are two adults hoping to move in early December and would like to attend a viewing.\n\nCould you confirm the monthly rent, lease term and whether parking is included?\n\nMany thanks,\nDaniel',
  },
  {
    id: 'mock-maintenance', subject: 'Heating issue — 12 Mill Lane',
    from: 'Sarah Nolan <sarah.nolan@example.com>', date: '2026-11-11T08:40:00Z', unread: true,
    text: 'Hi Emma,\n\nThe heating at 12 Mill Lane stopped working last night. The boiler display is showing an error and there is no hot water this morning.\n\nCould you arrange for someone to take a look? I will be at home until 1pm and can also provide access after 5pm. Please confirm a time before sending a contractor.\n\nThanks,\nSarah',
  },
  {
    id: 'mock-landlord-renewal', subject: 'Lease renewal discussion — Apartment 14, River Court',
    from: 'Patrick Ryan <patrick.ryan@example.com>', date: '2026-11-10T16:35:00Z', unread: false,
    text: 'Hi Emma,\n\nCould we arrange a call about the upcoming tenancy review for Apartment 14 at River Court? Please send me a summary of the current tenancy dates, recent maintenance and any matters we need to consider before contacting the tenants.\n\nI am free tomorrow between 11am and noon.\n\nRegards,\nPatrick',
  },
  {
    id: 'mock-photography', subject: 'Photography booking — 23 Hawthorn Avenue',
    from: 'Jamie Kelly <jamie.kelly@example.com>', date: '2026-11-10T15:50:00Z', unread: false,
    text: 'Hi Emma,\n\nI can photograph 23 Hawthorn Avenue on Friday at 10am. Please confirm who will meet me with the keys and whether the vendor would also like a floor plan.\n\nThe edited photographs should be ready for review the following working day.\n\nThanks,\nJamie\nExample Property Photography',
  },
  {
    id: 'mock-ber', subject: 'BER assessment appointment — 23 Hawthorn Avenue',
    from: 'Eimear Flynn <eimear.flynn@example.com>', date: '2026-11-10T14:20:00Z', unread: false,
    text: 'Hello Emma,\n\nThe BER assessment is booked for Thursday at 2pm. Please ask the owner to have any available insulation and heating-system documentation ready.\n\nI will confirm the result after the assessment has been completed. Please do not publish an estimated rating in the meantime.\n\nKind regards,\nEimear',
  },
  {
    id: 'mock-valuation', subject: 'Request for a sales valuation in Maynooth',
    from: 'Ronan Murphy <ronan.murphy@example.com>', date: '2026-11-10T12:15:00Z', unread: false,
    text: 'Hi,\n\nWe are considering selling our four-bedroom house at 9 Meadow Close early next year and would like to arrange a valuation.\n\nCould you explain the next steps, your fees and what we should have ready for the appointment? Tuesday or Wednesday afternoon would suit us.\n\nThanks,\nRonan',
  },
  {
    id: 'mock-survey-access', subject: 'Survey access — 31 Brookfield, Celbridge',
    from: 'Alex Reid <alex.reid@example.com>', date: '2026-11-10T11:00:00Z', unread: false,
    text: 'Dear Emma,\n\nOur client has asked us to arrange a survey at 31 Brookfield. Would the vendor be able to provide access next Tuesday at 9:30am? We expect to be on site for around two hours.\n\nPlease confirm the access arrangements before we finalise the booking.\n\nRegards,\nAlex Reid\nExample Building Surveys',
  },
  {
    id: 'mock-key-collection', subject: 'Key collection arrangements — 42 Orchard Walk',
    from: 'Laura Brennan <laura.brennan@example.com>', date: '2026-11-10T10:10:00Z', unread: false,
    text: 'Hi Emma,\n\nOnce our solicitor confirms the sale has completed, can we collect the keys from your office? Please let us know the opening hours and what identification we should bring.\n\nWe understand the keys cannot be released until completion is confirmed.\n\nMany thanks,\nLaura',
  },
] as const;

const messages = examples.map(message => ({
  ...message,
  to: 'Emma <inbox@estate-demo.example.com>',
  snippet: message.text.split('\n\n')[1] ?? '',
}));
const pageSize = 10;
const demoUser = 'inbox@estate-demo.example.com';
// The corpus is immutable: precompute response rows, parsed timestamps and
// lowercase search text once instead of on every list/search request.
const demoRows = messages.map(message => ({
  row: {
    inbox_id: demoUser, message_id: message.id, from: message.from,
    to: [message.to], subject: message.subject, timestamp: message.date,
    text: message.text, preview: message.snippet,
    labels: ['received', ...(message.unread ? ['unread'] : [])],
    size: new TextEncoder().encode(message.text).length, attachments: [] as never[],
  },
  at: Date.parse(message.date),
  search: `${message.from}\n${message.subject}\n${message.text}`.toLocaleLowerCase('en'),
}));

/** AgentMail-compatible, fictional transport for the native dsh-email plugin.
 * Only the authenticated workspace runtime mounts this handler. It never calls
 * an email provider or persists mailbox state.
 */
export function estateDemoMail(request: Request): Response {
  const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } });
  if (request.method !== 'GET') return reply({ error: 'The estate agency demo is read-only. No email was sent or changed.' }, 405);
  const url = new URL(request.url);
  const user = demoUser;
  const base = '/email-demo/v0/inboxes/';
  if (!url.pathname.startsWith(base)) return reply({ error: 'Demo mailbox not found.' }, 404);
  let path: string[];
  try { path = url.pathname.slice(base.length).split('/').map(decodeURIComponent); }
  catch { return reply({ error: 'Invalid demo mailbox path.' }, 400); }
  if (path[0] !== user) return reply({ error: 'Demo mailbox not found.' }, 404);
  if (path.length === 1) return reply({ inbox_id: user, display_name: 'Estate agency demo — fictional mail' });
  if (path[1] !== 'messages') return reply({ error: 'Demo mailbox operation not found.' }, 404);
  if (path.length === 2 || (path.length === 3 && path[2] === 'search')) {
    const cursor = url.searchParams.get('page_token');
    const limit = url.searchParams.get('limit') ?? '100';
    if ((cursor !== null && !/^(0|[1-9][0-9]{0,3})$/.test(cursor)) || !/^[1-9][0-9]{0,2}$/.test(limit)) return reply({ error: 'Invalid demo pagination.' }, 400);
    const offset = Number(cursor ?? 0), count = Math.min(Number(limit), 100);
    const after = url.searchParams.get('after'), before = url.searchParams.get('before');
    if ([after, before].some(value => value !== null && !Number.isFinite(Date.parse(value)))) return reply({ error: 'Invalid demo date filter.' }, 400);
    const query = (url.searchParams.get('q') ?? '').toLocaleLowerCase('en');
    const labels = url.searchParams.getAll('labels');
    const afterAt = after ? Date.parse(after) : undefined, beforeAt = before ? Date.parse(before) : undefined;
    const filtered = demoRows.filter(entry => labels.every(label => entry.row.labels.includes(label))
      && (afterAt === undefined || entry.at >= afterAt)
      && (beforeAt === undefined || entry.at <= beforeAt)
      && (!query || entry.search.includes(query)));
    return reply({ inbox_id: user, messages: filtered.slice(offset, offset + count).map(entry => entry.row),
      ...(offset + count < filtered.length ? { next_page_token: String(offset + count) } : {}) });
  }
  if (path.length === 3) {
    const entry = demoRows.find(candidate => candidate.row.message_id === path[2]);
    return entry ? reply(entry.row) : reply({ error: 'Demo email not found.' }, 404);
  }
  return reply({ error: 'Demo mailbox operation not found.' }, 404);
}

export const mockEmail = new Hono<AppBindings>();
// The parent email router supplies authentication and the organisation context.
mockEmail.use('*', async (c, next) => { await membership(c.env, c.get('principal')); await next(); });
mockEmail.get('/inbox', c => {
  const cursor = z.string().regex(/^[1-9][0-9]{0,3}$/).optional().parse(c.req.query('cursor'));
  const offset = cursor === undefined ? 0 : Number(cursor);
  if (offset >= messages.length || offset % pageSize !== 0) throw new HTTPException(400, { message: 'Invalid demo inbox cursor.' });
  const next = offset + pageSize;
  return c.json({
    mock: true,
    messages: messages.slice(offset, next).map(({ id, subject, from, to, date, snippet, unread }) => ({ id, subject, from, to, date, snippet, unread })),
    ...(next < messages.length ? { nextCursor: String(next) } : {}),
  });
});
mockEmail.get('/messages/:id', c => {
  const message = messages.find(message => message.id === c.req.param('id'));
  if (!message) throw new HTTPException(404, { message: 'Demo email not found.' });
  return c.json({ mock: true, message });
});
