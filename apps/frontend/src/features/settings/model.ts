import type { ConnectionCapability, ConnectionProvider, OfficeMember } from '../../adapters/settings-client.js';

export interface CapabilityChoice {
  readonly id: ConnectionCapability;
  readonly title: string;
  readonly help: string;
  readonly selected: boolean;
}

export function connectionCapabilities(provider: ConnectionProvider, elevated: boolean): readonly CapabilityChoice[] {
  const common: CapabilityChoice[] = [
    { id: 'mail', title: 'Email', help: 'Search and read messages and their contents.', selected: false },
    { id: 'calendar', title: 'Calendar', help: 'Read events and availability.', selected: false },
    { id: 'calendar-write', title: provider === 'google' ? 'Google Calendar changes for Estate CRM' : 'Microsoft Calendar changes for Estate CRM', help: 'Allow separately confirmed bookings, reschedules and cancellations.', selected: false },
    { id: 'files', title: 'Files', help: 'Search, read and download documents.', selected: true },
  ];
  if (provider === 'microsoft') common.push({ id: 'calendar-shared-write', title: 'Shared Outlook calendar changes for Estate CRM', help: 'Allow confirmed CRM changes in shared calendars you can edit.', selected: false });
  if (provider === 'microsoft' && elevated) common.push({ id: 'sharepoint', title: 'SharePoint', help: 'Read sites and document libraries you can access.', selected: false });
  return common;
}

export function canRemoveMember(actor: 'owner' | 'admin' | 'member', member: OfficeMember): boolean {
  return member.role !== 'owner' && (actor === 'owner' || actor === 'admin' && member.role === 'member');
}
