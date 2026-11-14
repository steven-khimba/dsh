import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { OfficeClient } from '../apps/frontend/src/adapters/office-client.js';
import type { AuthenticatedOfficeProfile } from '../apps/frontend/src/contracts/account.js';
import { SettingsPage } from '../apps/frontend/src/features/settings/SettingsPage.js';
import { canRemoveMember, connectionCapabilities } from '../apps/frontend/src/features/settings/model.js';

const member = { id: 'member-1', email: 'member@example.com', role: 'member' as const, status: 'active' as const };

describe('frontend settings gates', () => {
  it('offers Microsoft shared-calendar access and limits SharePoint to elevated roles', () => {
    expect(connectionCapabilities('google', true).map(item => item.id)).toEqual(['mail', 'calendar', 'calendar-write', 'files']);
    expect(connectionCapabilities('microsoft', false).map(item => item.id)).toEqual(['mail', 'calendar', 'calendar-write', 'files', 'calendar-shared-write']);
    expect(connectionCapabilities('microsoft', true).map(item => item.id)).toContain('sharepoint');
  });

  it('matches the current member-removal role boundary', () => {
    expect(canRemoveMember('admin', member)).toBe(true);
    expect(canRemoveMember('admin', { ...member, role: 'admin' })).toBe(false);
    expect(canRemoveMember('owner', { ...member, role: 'admin' })).toBe(true);
    expect(canRemoveMember('owner', { ...member, role: 'owner' })).toBe(false);
  });

  it('renders owner-only CRM and agency controls without exposing them to members', () => {
    const client: OfficeClient = { request: vi.fn(), cancelPending: vi.fn(), dispose: vi.fn() };
    const base: AuthenticatedOfficeProfile = {
      authenticated: true, user: { id: 'user-1', email: 'owner@example.com' }, organisationId: 'org-1',
      organisations: [{ id: 'org-1', name: 'Estate Office', role: 'owner' }], agencyExperience: true, crmScope: 'full',
      providers: { google: true, microsoft: true }, estateAgents: { enabled: true, voiceEnabled: true }, officeLogoURL: '/api/logo',
      theme: { appearance: 'system' },
    };
    const props = { client, hash: '#settings', onNavigate: vi.fn(), onLaunch: vi.fn(async () => undefined), onProfileChange: vi.fn(async () => undefined), onLinkChat: vi.fn(async () => undefined) };
    const owner = renderToStaticMarkup(createElement(SettingsPage, { ...props, profile: base }));
    expect(owner.match(/<dialog/g)).toHaveLength(2);
    expect(owner).not.toContain('settings-dialog-backdrop');
    expect(owner).toContain('Brochure style');
    expect(owner).toContain('Voice notes');
    expect(owner).toContain('Email addresses');
    expect(owner).toContain('Your team');
    expect(owner).toContain('Office logo');
    const ordinary = renderToStaticMarkup(createElement(SettingsPage, { ...props, profile: { ...base, crmScope: null, agencyExperience: false, officeLogoURL: null, organisations: [{ id: 'org-1', name: 'Estate Office', role: 'member' }] } }));
    expect(ordinary).not.toContain('Brochure style');
    expect(ordinary).not.toContain('Voice notes');
    expect(ordinary).not.toContain('Email addresses');
    expect(ordinary).not.toContain('Your team');
    expect(ordinary).not.toContain('Office logo');
    expect(ordinary).toContain('Delete workspace data');
  });
});
