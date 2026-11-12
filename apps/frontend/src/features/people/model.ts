import type { AuthenticatedOfficeProfile } from '../../contracts/account.js';
import type { GroupData, LinkedRecord, OrganisationData, PartyKind, PersonData } from '../../adapters/people-client.js';

const identifier = '[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}';
const recordRoute = new RegExp(`^#people/(${identifier})/(${identifier})$`, 'u');

export type PeopleRoute = { readonly screen: 'directory' } | { readonly screen: 'record'; readonly organisationId: string; readonly id: string };

export function parsePeopleRoute(hash: string): PeopleRoute {
  const match = recordRoute.exec(hash);
  return match?.[1] !== undefined && match[2] !== undefined
    ? { screen: 'record', organisationId: match[1], id: match[2] }
    : { screen: 'directory' };
}

export const peopleRecordHash = (organisationId: string, id: string): string => `#people/${encodeURIComponent(organisationId)}/${encodeURIComponent(id)}`;

export function linkedRecordHash(organisationId: string, record: Pick<LinkedRecord, 'id' | 'kind'>): string | undefined {
  if (record.kind === 'property') return `#properties/${encodeURIComponent(organisationId)}/${encodeURIComponent(record.id)}`;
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
