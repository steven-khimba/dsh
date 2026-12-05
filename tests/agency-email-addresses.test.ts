import { describe, expect, it } from 'vitest';
import { app } from '../apps/gateway/src/index.js';
import { hash, now } from '../apps/gateway/src/security.js';
import { accountRequest, environment } from './helpers.js';

describe('agency email address settings', () => {
  it('lets the owner save addresses and active agency members read them', async () => {
    const { env, db } = await environment();
    db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,1,?,?)').run('org-a', now(), 'alice');
    db.raw.prepare('INSERT INTO users VALUES(?,?,?,?)').run('agent', 'agent@example.com', 'Agent', now());
    db.raw.prepare('INSERT INTO memberships(organisation_id,user_id,role,status) VALUES(?,?,?,?)').run('org-a', 'agent', 'member', 'active');
    db.raw.prepare('INSERT INTO sessions(token_hash,user_id,organisation_id,expires_at,created_at) VALUES(?,?,?,?,?)').run(await hash('agent'), 'agent', 'org-a', now() + 3600, now());

    const addresses = [
      { id: 'info', label: 'Info', address: 'info@coonan.example' },
      { id: 'naas', label: 'Naas', address: 'naas@coonan.example' },
      { id: 'maynooth', label: 'Maynooth', address: 'maynooth@coonan.example' },
    ];
    const saved = await app.fetch(accountRequest('/api/agency-email-addresses', 'PUT', { addresses }), env);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ organisationId: 'org-a', addresses });

    const visible = await app.fetch(accountRequest('/api/agency-email-addresses', 'GET', undefined, 'agent', 'org-a'), env);
    expect(visible.status).toBe(200);
    expect(await visible.json()).toEqual({ organisationId: 'org-a', addresses });
    expect(db.raw.prepare("SELECT action,target_id FROM audit_events WHERE action='agency.email-addresses.updated'").get())
      .toEqual({ action: 'agency.email-addresses.updated', target_id: 'agency-email-addresses' });
  });

  it('keeps writes owner-only, validates duplicates and isolates organisations', async () => {
    const { env, db } = await environment();
    db.raw.prepare('INSERT INTO estate_settings(organisation_id,enabled,enabled_at,enabled_by) VALUES(?,1,?,?)').run('org-a', now(), 'alice');
    db.raw.prepare("UPDATE memberships SET role='admin' WHERE organisation_id='org-a' AND user_id='alice'").run();
    const address = { id: 'info', label: 'Info', address: 'info@example.com' };
    expect((await app.fetch(accountRequest('/api/agency-email-addresses', 'PUT', { addresses: [address] }), env)).status).toBe(403);

    db.raw.prepare("UPDATE memberships SET role='owner' WHERE organisation_id='org-a' AND user_id='alice'").run();
    expect((await app.fetch(accountRequest('/api/agency-email-addresses', 'PUT', { addresses: [address, address] }), env)).status).toBe(400);

    const other = await app.fetch(accountRequest('/api/agency-email-addresses', 'GET', undefined, 'bob', 'org-b'), env);
    expect(await other.json()).toEqual({ organisationId: 'org-b', addresses: [] });
  });
});
