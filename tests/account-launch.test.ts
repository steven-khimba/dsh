import { describe, expect, it } from 'vitest';
import { accountLaunchDestination } from '../apps/gateway/src/account-launch.js';

describe('account launch destinations', () => {
  it('accepts canonical property and deep marketing routes', () => {
    expect(accountLaunchDestination('properties', '#properties/org-a/prop-1')).toEqual({ organisationId: 'org-a' });
    expect(accountLaunchDestination('properties', '#properties/org-a/prop-1/marketing/video')).toEqual({ organisationId: 'org-a' });
    expect(accountLaunchDestination('properties', '#properties/org-a/prop-1/instructions/ins-1/marketing')).toEqual({ organisationId: 'org-a' });
  });
  it('rejects non-canonical or cross-section routes', () => {
    expect(accountLaunchDestination('properties', '#properties/org-a/prop-1/marketing/unknown')).toBeNull();
    expect(accountLaunchDestination('today', '#properties/org-a')).toBeNull();
    expect(accountLaunchDestination('people', '#people/org-a/person-1/extra')).toBeNull();
  });
  it('requires Full CRM for prospect and valuation routes and binds their detail links to the agency', () => {
    expect(accountLaunchDestination('properties', '#properties/prospects')).toEqual({ fullCrm: true });
    expect(accountLaunchDestination('properties', '#properties/valuations/new')).toEqual({ fullCrm: true });
    expect(accountLaunchDestination('properties', '#properties/prospects/new/019aa333-3333-4333-8333-333333333333')).toEqual({ fullCrm: true });
    expect(accountLaunchDestination('properties', '#properties/prospects/new/not-a-ticket')).toBeNull();
    expect(accountLaunchDestination('properties', '#properties/valuations/org-a/case-1')).toEqual({ organisationId: 'org-a', fullCrm: true });
    expect(accountLaunchDestination('properties', '#properties/prospects/org-a/%2Fbad')).toBeNull();
  });
});
