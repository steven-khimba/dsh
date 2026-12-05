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

it('forwards only assigned inspection operations with the native staff and agency identity', async () => {
  const { env } = await environment();
  env.NATIVE_IOS_ORGANISATIONS = 'org-a';
  const crm = vi.fn(async (request: Request) => {
    expect(request.headers.get('x-crm-agency-id')).toBe('org-a');
    expect(request.headers.get('x-crm-user-id')).toBe('alice');
    expect(request.headers.get('x-crm-human-confirmation')).toBe('1');
    expect(request.headers.get('authorization')).toBeNull();
    return Response.json({ result: await request.json() });
  });
  env.CRM = { fetch: crm } as unknown as Fetcher;
  const pair = await issueNativeSession(env, 'alice');
  const request = (operation: string, body: unknown) => app.fetch(new Request(
    `${env.APP_ORIGIN}/api/mobile/v1/crm/operations/${operation}`, {
      method: 'POST', headers: {
        Authorization: `Bearer ${pair.accessToken}`, 'X-Office-Organisation': 'org-a',
        'Content-Type': 'application/json', 'X-CRM-User-Id': 'other-inspector',
      }, body: JSON.stringify(body),
    }), env);
  expect((await request('managed_tenancy.cases.list', { input: {} })).status).toBe(404);
  expect((await request('managed_tenancy.cases.assign_inspector', { input: {} })).status).toBe(404);
  expect(crm).not.toHaveBeenCalled();
  expect((await request('managed_tenancy.inspections.mine', { input: { limit: 24 } })).status).toBe(200);
  const input = { id: 'case-1', expectedRevision: 3, occurredOn: '2026-12-04', note: 'Follow-up recorded.',
    checklist: { condition: 'satisfactory', safetyConcerns: 'not_checked', repairs: 'follow_up' } };
  const payload = { input, idempotencyKey: 'inspection-outcome-test' };
  expect(await (await request('managed_tenancy.inspections.submit', payload)).json()).toEqual({ result: payload });
  expect((await request('document.content', { input: { documentId: 'private-inspection-photo' } })).status).toBe(404);
  for (const action of ['list', 'upload', 'content']) {
    const body = { input: { caseId: 'inspection-case-1' } };
    expect(await (await request('managed_tenancy.inspections.photo.' + action, body)).json()).toEqual({ result: body });
  }
  expect(crm).toHaveBeenCalledTimes(5);
});
