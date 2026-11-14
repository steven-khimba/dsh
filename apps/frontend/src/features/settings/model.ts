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

export function grantedConnectionCapabilities(scopes: readonly string[]): ReadonlySet<ConnectionCapability> {
  const granted = new Set<ConnectionCapability>();
  for (const rawScope of scopes) {
    const scope = rawScope.toLowerCase();
    if (scope.endsWith('gmail.readonly') || scope.endsWith('mail.read') || scope.endsWith('mail.read.shared')) granted.add('mail');
    if (scope.endsWith('calendar.events.readonly') || scope.endsWith('calendar.readonly') || scope.endsWith('calendars.read')) granted.add('calendar');
    if (scope.endsWith('calendar.events') || scope.endsWith('calendars.readwrite')) granted.add('calendar-write');
    if (scope.endsWith('calendars.readwrite.shared')) granted.add('calendar-shared-write');
    if (scope.endsWith('drive.readonly') || scope.endsWith('documents.readonly') || scope.endsWith('spreadsheets.readonly')
      || scope.endsWith('presentations.readonly') || scope.endsWith('files.read')) granted.add('files');
    if (scope.endsWith('sites.read.all')) granted.add('sharepoint');
  }
  return granted;
}

export function canRemoveMember(actor: 'owner' | 'admin' | 'member', member: OfficeMember): boolean {
  return member.role !== 'owner' && (actor === 'owner' || actor === 'admin' && member.role === 'member');
}
