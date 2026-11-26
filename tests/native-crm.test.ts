import { expect, it, vi } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { issueNativeSession } from '../apps/gateway/src/native-sessions.js';
import { environment } from './helpers.js';

it('shares CRM ownership with the web gateway and limits access to reviewed operations', async () => {
  const { env, db } = await environment();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  const crm = vi.fn(async (request: Request) => {
    expect(request.headers.get('x-crm-agency-id')).toBe('org-a');
    expect(request.headers.get('x-crm-user-id')).toBe('alice');
    expect(request.headers.get('authorization')).toBeNull();
    expect(request.headers.get('x-crm-human-confirmation')).toBeNull();
    expect(await request.json()).toEqual({ input: { query: 'Main Street', limit: 20 } });
    return Response.json({ result: { properties: [{ id: 'property-1', revision: 3 }], next: null } });
  });
  env.CRM = { fetch: crm } as unknown as Fetcher;
  const pair = await issueNativeSession(env, 'alice');
  const request = (operation: string, organisation = 'org-a') => app.fetch(new Request(
    `${env.APP_ORIGIN}/api/mobile/v1/crm/operations/${operation}`, { method: 'POST',
      headers: { Authorization: `Bearer ${pair.accessToken}`, 'X-Office-Organisation': organisation, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: { query: 'Main Street', limit: 20 } }), },
  ), env);

  expect((await request('person.merge.confirm')).status).toBe(404);
  expect((await request('property.catalogue.list', 'org-b')).status).toBe(409);
  expect(crm).not.toHaveBeenCalled();
  const response = await request('property.catalogue.list');
  expect(response.status).toBe(200);
  expect(response.headers.get('X-Office-Organisation')).toBe('org-a');
  expect(await response.json()).toMatchObject({ result: { properties: [{ id: 'property-1', revision: 3 }] } });
  expect(crm).toHaveBeenCalledOnce();

  db.raw.exec("UPDATE memberships SET status='inactive' WHERE user_id='alice' AND organisation_id='org-a'");
  expect((await request('property.catalogue.list')).status).toBe(401);
  expect(crm).toHaveBeenCalledOnce();
});
