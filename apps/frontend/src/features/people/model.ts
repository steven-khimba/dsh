import type { AuthenticatedOfficeProfile } from '../../contracts/account.js';
import type { GroupData, LinkedRecord, OrganisationData, PartyKind, PersonData } from '../../adapters/people-client.js';
import { decodeEntityRouteSegment, encodeEntityRouteSegment } from '../../contracts/entity-route.js';

const recordRoute = /^#people\/([^/]+)\/([^/]+)$/u;

export const directory: Readonly<Record<PartyKind, { readonly tab: string; readonly singular: string; readonly plural: string }>> = {
  person: { tab: 'People', singular: 'person', plural: 'people' },
  organisation: { tab: 'Organisations', singular: 'organisation', plural: 'organisations' },
  party_group: { tab: 'Groups', singular: 'group', plural: 'groups' },
};

export type PeopleRoute = { readonly screen: 'directory'; readonly kind: PartyKind } | { readonly screen: 'staff' } | { readonly screen: 'record'; readonly organisationId: string; readonly id: string };

export const peopleDirectoryHash = (kind: PartyKind): string => kind === 'person' ? '#people' : kind === 'organisation' ? '#people/organisations' : '#people/groups';

export function parsePeopleRoute(hash: string): PeopleRoute {
  if (hash === '#people/staff') return { screen: 'staff' };
  if (hash === '#people/organisations') return { screen: 'directory', kind: 'organisation' };
  if (hash === '#people/groups') return { screen: 'directory', kind: 'party_group' };
  const match = recordRoute.exec(hash);
  const organisationId = match?.[1] ? decodeEntityRouteSegment(match[1]) : undefined;
  const id = match?.[2] ? decodeEntityRouteSegment(match[2]) : undefined;
  return organisationId !== undefined && id !== undefined
    ? { screen: 'record', organisationId, id }
    : { screen: 'directory', kind: 'person' };
}

export const peopleRecordHash = (organisationId: string, id: string): string => `#people/${encodeEntityRouteSegment(organisationId)}/${encodeEntityRouteSegment(id)}`;

export function linkedRecordHash(organisationId: string, record: Pick<LinkedRecord, 'id' | 'kind'>): string | undefined {
  if (record.kind === 'property') return `#properties/${encodeEntityRouteSegment(organisationId)}/${encodeEntityRouteSegment(record.id)}`;
  if (record.kind === 'person' || record.kind === 'organisation' || record.kind === 'party_group') return peopleRecordHash(organisationId, record.id);
  return undefined;
}

export function activeOrganisationRole(profile: AuthenticatedOfficeProfile): 'owner' | 'admin' | 'member' | undefined {
  return profile.organisations.find(item => item.id === profile.organisationId)?.role;
}

export function canManagePeople(profile: AuthenticatedOfficeProfile): boolean {
  const role = activeOrganisationRole(profile);
  return profile.crmScope === 'full' && (role === 'owner' || role === 'admin');
}

export function emptyPerson(): PersonData {
  return { displayName: '', givenName: null, familyName: null, assignedStaffId: null, preferredChannel: null,
    emails: [], telephones: [], addresses: [], source: null, aliases: [], externalSourceIds: {}, objections: [],
    processingPurposes: [], consentEvidenceDocumentIds: [] };
}

export function emptyOrganisation(): OrganisationData {
  return { legalName: '', tradingName: null, entityType: 'company', registrationJurisdiction: null, registrationNumber: null,
    emails: [], telephones: [], addresses: [], associatedPersonIds: [] };
}

export function emptyGroup(): GroupData {
  return { name: '', purpose: 'purchasers', memberPartyIds: [] };
}

export const emptyData = (kind: PartyKind): PersonData | OrganisationData | GroupData => kind === 'person' ? emptyPerson() : kind === 'organisation' ? emptyOrganisation() : emptyGroup();

export const errorMessage = (error: unknown): string => error instanceof Error ? error.message : 'The request failed.';

export function localDateToday(now = new Date()): string {
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function idempotencyFor(previous: { readonly signature: string; readonly key: string } | undefined, value: unknown): { readonly signature: string; readonly key: string } {
  const signature = JSON.stringify(value);
  return previous?.signature === signature ? previous : { signature, key: crypto.randomUUID() };
}
