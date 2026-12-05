import type { OfficeClient } from './office-client.js';
import { createAuditClient, type AuditCursor, type AuditPage } from './audit-client.js';

export type PartyKind = 'person' | 'organisation' | 'party_group';
export type RelationshipRecordKind = PartyKind | 'property' | 'instruction' | 'sale_transaction' | 'letting_transaction';

export interface StaffMember {
  readonly id: string;
  readonly name: string;
  readonly email: string | null;
  readonly phone: string | null;
  readonly roles: readonly string[];
}

export interface ContactProvenance {
  readonly source: string;
  readonly sourceReference: string | null;
  readonly verificationStatus: string;
  readonly verifiedBy: string | null;
  readonly verifiedAt: string | null;
}

export interface ContactPoint {
  readonly value: string;
  readonly label: string | null;
  readonly preferred: boolean;
  readonly provenance: ContactProvenance | null;
}

export interface PostalAddress {
  readonly lines: readonly string[];
  readonly localityOrTownland: string | null;
  readonly townOrCity: string | null;
  readonly countyOrRegion: string | null;
  readonly postalCode: string | null;
  readonly countryCode: string;
}

export interface PersonData {
  readonly displayName: string;
  readonly givenName: string | null;
  readonly familyName: string | null;
  readonly assignedStaffId: string | null;
  readonly preferredChannel: string | null;
  readonly emails: readonly ContactPoint[];
  readonly telephones: readonly ContactPoint[];
  readonly addresses: readonly PostalAddress[];
  readonly source: string | null;
  readonly aliases: readonly string[];
  readonly externalSourceIds: Readonly<Record<string, string>>;
  readonly objections: readonly string[];
  readonly processingPurposes: readonly string[];
  readonly consentEvidenceDocumentIds: readonly string[];
}

export interface OrganisationData {
  readonly legalName: string;
  readonly tradingName: string | null;
  readonly entityType: string;
  readonly registrationJurisdiction: string | null;
  readonly registrationNumber: string | null;
  readonly emails: readonly ContactPoint[];
  readonly telephones: readonly ContactPoint[];
  readonly addresses: readonly PostalAddress[];
  readonly associatedPersonIds: readonly string[];
}

export interface GroupData {
  readonly name: string;
  readonly purpose: string;
  readonly memberPartyIds: readonly string[];
}

export type PartyData = PersonData | OrganisationData | GroupData;

export interface PartyRecord {
  readonly id: string;
  readonly kind: PartyKind;
  readonly revision: number;
  readonly name: string;
  readonly archivedAt?: string;
  readonly data: PartyData;
}

export interface LinkedRecord {
  readonly id: string;
  readonly kind: RelationshipRecordKind;
  readonly name: string;
  readonly archivedAt?: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface PartyDetail {
  readonly record: PartyRecord;
  readonly linkedParties: readonly LinkedRecord[];
  readonly archiveBlockedReason?: string | null;
}

export interface DirectoryPage {
  readonly records: readonly PartyRecord[];
  readonly nextCursor?: string;
}

export interface RelationshipData {
  readonly fromPartyId: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly role: string;
  readonly effectiveFrom: string | null;
  readonly effectiveTo: string | null;
  readonly capacity: string | null;
  readonly authorityEvidenceDocumentIds: readonly string[];
  readonly ownershipShareBasisPoints: number | null;
}

export interface RelationshipRecord {
  readonly id: string;
  readonly revision: number;
  readonly data: RelationshipData;
}

export interface RelationshipItem {
  readonly relationship: RelationshipRecord;
  readonly party: LinkedRecord;
  readonly target: LinkedRecord;
}

export interface RelationshipPage {
  readonly records: readonly RelationshipItem[];
  readonly nextCursor?: string;
}

export interface ActivityItem {
  readonly id: string;
  readonly type: string;
  readonly summary: string;
  readonly createdAt: string;
  readonly createdBy?: string;
}

export interface ActivityPage {
  readonly activities: readonly ActivityItem[];
  readonly next?: string;
}

export interface MergeProposal {
  readonly proposalId: string;
  readonly expiresAt?: string;
  readonly preview: {
    readonly survivor: { readonly displayName: string };
    readonly merged: { readonly displayName: string };
    readonly result?: Partial<PersonData>;
    readonly affectedCount: number;
  };
}

export interface PrivacyReceipt {
  readonly operationId: string;
  readonly status: string;
  readonly restrictions: readonly { readonly reason: string }[];
  readonly result?: { readonly exportDocuments?: readonly { readonly id: string; readonly filename: string }[] };
}

export interface PeopleClient {
  reviewPortalEmail(input: { readonly personId: string; readonly expectedRevision: number; readonly email: string;
    readonly decision: 'confirmed' | 'disputed'; readonly reason: string }, idempotencyKey: string): Promise<PartyRecord>;
  list(kind: PartyKind, input: { readonly query?: string; readonly archivedOnly?: boolean; readonly after?: string; readonly limit: number }, signal?: AbortSignal): Promise<DirectoryPage>;
  detail(id: string, signal?: AbortSignal): Promise<PartyDetail>;
  prefetchDetail(id: string): void;
  cancelPrefetches(): void;
  searchParties(query: string, limit: number, signal?: AbortSignal): Promise<readonly PartyRecord[]>;
  searchPeople(query: string, limit: number, signal?: AbortSignal): Promise<readonly PartyRecord[]>;
  save(kind: PartyKind, input: { readonly id?: string; readonly expectedRevision?: number; readonly data: PartyData }, idempotencyKey: string, signal?: AbortSignal): Promise<PartyRecord>;
  archivePerson(id: string, expectedRevision: number, idempotencyKey: string, signal?: AbortSignal): Promise<PartyRecord>;
  staff(signal?: AbortSignal): Promise<readonly StaffMember[]>;
  consentDocuments(id: string, signal?: AbortSignal): Promise<readonly { readonly id: string; readonly filename: string }[]>;
  listRelationships(kind: PartyKind, id: string, after?: string, signal?: AbortSignal): Promise<RelationshipPage>;
  searchProperties(query: string, signal?: AbortSignal): Promise<readonly LinkedRecord[]>;
  saveRelationship(input: { readonly id?: string; readonly expectedRevision?: number; readonly data: RelationshipData }, idempotencyKey: string, signal?: AbortSignal): Promise<void>;
  listActivity(record: PartyRecord, after?: string, signal?: AbortSignal): Promise<ActivityPage>;
  addNote(record: PartyRecord, text: string, idempotencyKey: string, signal?: AbortSignal): Promise<void>;
  roleBadges(id: string, onDate: string, signal?: AbortSignal): Promise<readonly string[]>;
  proposeMerge(survivor: PartyRecord, merged: PartyRecord, idempotencyKey: string, signal?: AbortSignal): Promise<MergeProposal>;
  confirmMerge(proposalId: string, idempotencyKey: string, signal?: AbortSignal): Promise<{ readonly survivor: PartyRecord }>;
  proposePrivacy(input: { readonly operation: string; readonly subjectKind: PartyKind; readonly subjectId: string; readonly reason: string }, idempotencyKey: string, signal?: AbortSignal): Promise<{ readonly proposalId: string }>;
  confirmPrivacy(proposalId: string, idempotencyKey: string, signal?: AbortSignal): Promise<PrivacyReceipt>;
  privacyStatus(operationId: string, signal?: AbortSignal): Promise<PrivacyReceipt>;
  documentContent(documentId: string, signal?: AbortSignal): Promise<{ readonly filename: string; readonly contentType: string; readonly contentBase64: string }>;
  history(record: PartyRecord, before?: AuditCursor, signal?: AbortSignal): Promise<AuditPage>;
}

const object = (value: unknown, message = 'The CRM response was not valid.'): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
};
const string = (value: unknown, fallback = ''): string => typeof value === 'string' ? value : fallback;
const nullableString = (value: unknown): string | null => typeof value === 'string' ? value : null;
const strings = (value: unknown): readonly string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
const optionalString = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const invalidEditableDetails = (): never => { throw new Error('The CRM returned incomplete editable People details.'); };
const requiredString = (value: unknown): string => typeof value === 'string' ? value : invalidEditableDetails();
const requiredNullableString = (value: unknown): string | null => value === null || typeof value === 'string' ? value : invalidEditableDetails();
const requiredStrings = (value: unknown): readonly string[] => Array.isArray(value) && value.every((item): item is string => typeof item === 'string')
  ? value : invalidEditableDetails();

function contact(value: unknown): ContactPoint {
  const item = object(value);
  const provenanceValue = item['provenance'];
  let provenance: ContactProvenance | null = null;
  if (provenanceValue !== null && provenanceValue !== undefined) {
    const source = object(provenanceValue);
    provenance = {
      source: string(source['source']), sourceReference: nullableString(source['sourceReference']),
      verificationStatus: string(source['verificationStatus'], 'unverified'), verifiedBy: nullableString(source['verifiedBy']),
      verifiedAt: nullableString(source['verifiedAt']),
    };
  }
  return { value: string(item['value']), label: nullableString(item['label']), preferred: item['preferred'] === true, provenance };
}

function contacts(value: unknown): readonly ContactPoint[] {
  return Array.isArray(value) ? value.map(contact) : [];
}

function editableContact(value: unknown): ContactPoint {
  const item = object(value, 'The CRM returned incomplete editable People details.');
  const provenanceValue = item['provenance'];
  let provenance: ContactProvenance | null;
  if (provenanceValue === null) provenance = null;
  else {
    const source = object(provenanceValue, 'The CRM returned incomplete editable People details.');
    provenance = {
      source: requiredString(source['source']), sourceReference: requiredNullableString(source['sourceReference']),
      verificationStatus: requiredString(source['verificationStatus']), verifiedBy: requiredNullableString(source['verifiedBy']),
      verifiedAt: requiredNullableString(source['verifiedAt']),
    };
  }
  if (typeof item['preferred'] !== 'boolean') return invalidEditableDetails();
  return {
    value: requiredString(item['value']), label: requiredNullableString(item['label']), preferred: item['preferred'], provenance,
  };
}

function editableContacts(value: unknown): readonly ContactPoint[] {
  return Array.isArray(value) ? value.map(editableContact) : invalidEditableDetails();
}

function address(value: unknown): PostalAddress {
  const item = object(value);
  return {
    lines: strings(item['lines']), localityOrTownland: nullableString(item['localityOrTownland']),
    townOrCity: nullableString(item['townOrCity']), countyOrRegion: nullableString(item['countyOrRegion']),
    postalCode: nullableString(item['postalCode']), countryCode: string(item['countryCode'], 'IE'),
  };
}

function addresses(value: unknown): readonly PostalAddress[] {
  return Array.isArray(value) ? value.map(address) : [];
}

function editableAddress(value: unknown): PostalAddress {
  const item = object(value, 'The CRM returned incomplete editable People details.');
  return {
    lines: requiredStrings(item['lines']), localityOrTownland: requiredNullableString(item['localityOrTownland']),
    townOrCity: requiredNullableString(item['townOrCity']), countyOrRegion: requiredNullableString(item['countyOrRegion']),
    postalCode: requiredNullableString(item['postalCode']), countryCode: requiredString(item['countryCode']),
  };
}

function editableAddresses(value: unknown): readonly PostalAddress[] {
  return Array.isArray(value) ? value.map(editableAddress) : invalidEditableDetails();
}

function stringMap(value: unknown): Readonly<Record<string, string>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

function editableStringMap(value: unknown): Readonly<Record<string, string>> {
  const map = object(value, 'The CRM returned incomplete editable People details.');
  return Object.values(map).every(item => typeof item === 'string') ? map as Readonly<Record<string, string>> : invalidEditableDetails();
}

function partyData(kind: PartyKind, value: unknown): PartyData {
  const data = object(value);
  if (kind === 'person') return {
    displayName: string(data['displayName']), givenName: nullableString(data['givenName']), familyName: nullableString(data['familyName']),
    assignedStaffId: nullableString(data['assignedStaffId']), preferredChannel: nullableString(data['preferredChannel']),
    emails: contacts(data['emails']), telephones: contacts(data['telephones']), addresses: addresses(data['addresses']),
    source: nullableString(data['source']), aliases: strings(data['aliases']), externalSourceIds: stringMap(data['externalSourceIds']),
    objections: strings(data['objections']), processingPurposes: strings(data['processingPurposes']),
    consentEvidenceDocumentIds: strings(data['consentEvidenceDocumentIds']),
  };
  if (kind === 'organisation') return {
    legalName: string(data['legalName']), tradingName: nullableString(data['tradingName']), entityType: string(data['entityType'], 'company'),
    registrationJurisdiction: nullableString(data['registrationJurisdiction']), registrationNumber: nullableString(data['registrationNumber']),
    emails: contacts(data['emails']), telephones: contacts(data['telephones']), addresses: addresses(data['addresses']),
    associatedPersonIds: strings(data['associatedPersonIds']),
  };
  return { name: string(data['name']), purpose: string(data['purpose'], 'purchasers'), memberPartyIds: strings(data['memberPartyIds']) };
}

function editablePartyData(kind: PartyKind, value: unknown): PartyData {
  const data = object(value, 'The CRM returned incomplete editable People details.');
  if (kind === 'person') return {
    displayName: requiredString(data['displayName']), givenName: requiredNullableString(data['givenName']),
    familyName: requiredNullableString(data['familyName']), assignedStaffId: requiredNullableString(data['assignedStaffId']),
    preferredChannel: requiredNullableString(data['preferredChannel']), emails: editableContacts(data['emails']),
    telephones: editableContacts(data['telephones']), addresses: editableAddresses(data['addresses']), source: requiredNullableString(data['source']),
    aliases: requiredStrings(data['aliases']), externalSourceIds: editableStringMap(data['externalSourceIds']),
    objections: requiredStrings(data['objections']), processingPurposes: requiredStrings(data['processingPurposes']),
    consentEvidenceDocumentIds: requiredStrings(data['consentEvidenceDocumentIds']),
  };
  if (kind === 'organisation') return {
    legalName: requiredString(data['legalName']), tradingName: requiredNullableString(data['tradingName']),
    entityType: requiredString(data['entityType']), registrationJurisdiction: requiredNullableString(data['registrationJurisdiction']),
    registrationNumber: requiredNullableString(data['registrationNumber']), emails: editableContacts(data['emails']),
    telephones: editableContacts(data['telephones']), addresses: editableAddresses(data['addresses']),
    associatedPersonIds: requiredStrings(data['associatedPersonIds']),
  };
  return {
    name: requiredString(data['name']), purpose: requiredString(data['purpose']), memberPartyIds: requiredStrings(data['memberPartyIds']),
  };
}

function parseParty(value: unknown, editable = false): PartyRecord {
  const record = object(value);
  const kind = record['kind'];
  if (kind !== 'person' && kind !== 'organisation' && kind !== 'party_group') throw new Error('The CRM returned an unsupported People record.');
  if (typeof record['id'] !== 'string' || !Number.isSafeInteger(record['revision']) || (record['revision'] as number) < 1) throw new Error('The CRM returned an incomplete People record.');
  const archivedAt = optionalString(record['archivedAt']);
  return {
    id: record['id'], kind, revision: record['revision'] as number, name: string(record['name']),
    data: editable ? editablePartyData(kind, record['data']) : partyData(kind, record['data']),
    ...(archivedAt === undefined ? {} : { archivedAt }),
  };
}

function linked(value: unknown): LinkedRecord {
  const record = object(value);
  if (typeof record['id'] !== 'string') throw new Error('The CRM returned an incomplete linked record.');
  const kind = record['kind'];
  if (kind !== 'person' && kind !== 'organisation' && kind !== 'party_group' && kind !== 'property'
    && kind !== 'instruction' && kind !== 'sale_transaction' && kind !== 'letting_transaction') {
    throw new Error('The CRM returned an unsupported linked record.');
  }
  const dataValue = record['data'];
  const data = typeof dataValue === 'object' && dataValue !== null && !Array.isArray(dataValue) ? dataValue as Readonly<Record<string, unknown>> : undefined;
  const archivedAt = optionalString(record['archivedAt']);
  return { id: record['id'], kind, name: string(record['name']), ...(archivedAt === undefined ? {} : { archivedAt }), ...(data === undefined ? {} : { data }) };
}

function propertyCandidate(value: unknown): LinkedRecord {
  const record = object(value);
  if (typeof record['id'] !== 'string') throw new Error('The CRM returned an incomplete property result.');
  const nestedValue = record['data'];
  const nested = typeof nestedValue === 'object' && nestedValue !== null && !Array.isArray(nestedValue) ? nestedValue as Readonly<Record<string, unknown>> : undefined;
  const name = string(record['name']) || string(record['title']) || string(record['address'])
    || (nested === undefined ? '' : string(nested['displayName']) || string(nested['title']) || string(nested['address']));
  const archivedAt = optionalString(record['archivedAt']);
  return { id: record['id'], kind: 'property', name: name || 'Untitled property', data: nested ?? record,
    ...(archivedAt === undefined ? {} : { archivedAt }) };
}

function relationshipData(value: unknown): RelationshipData {
  const data = object(value);
  return {
    fromPartyId: string(data['fromPartyId']), targetKind: string(data['targetKind']), targetId: string(data['targetId']), role: string(data['role']),
    effectiveFrom: nullableString(data['effectiveFrom']), effectiveTo: nullableString(data['effectiveTo']), capacity: nullableString(data['capacity']),
    authorityEvidenceDocumentIds: strings(data['authorityEvidenceDocumentIds']),
    ownershipShareBasisPoints: typeof data['ownershipShareBasisPoints'] === 'number' ? data['ownershipShareBasisPoints'] : null,
  };
}

function parseRelationshipItem(value: unknown): RelationshipItem {
  const item = object(value);
  const record = object(item['relationship']);
  if (typeof record['id'] !== 'string' || typeof record['revision'] !== 'number') throw new Error('The CRM returned an incomplete relationship.');
  return { relationship: { id: record['id'], revision: record['revision'], data: relationshipData(record['data']) }, party: linked(item['party']), target: linked(item['target']) };
}

function parsePrivacyReceipt(value: unknown): PrivacyReceipt {
  const receipt = object(value);
  if (typeof receipt['operationId'] !== 'string' || typeof receipt['status'] !== 'string') throw new Error('The CRM returned an incomplete privacy receipt.');
  const restrictions = Array.isArray(receipt['restrictions']) ? receipt['restrictions'].map(value => ({ reason: string(object(value)['reason']) })) : [];
  const resultValue = receipt['result'];
  if (typeof resultValue !== 'object' || resultValue === null || Array.isArray(resultValue)) return { operationId: receipt['operationId'], status: receipt['status'], restrictions };
  const result = resultValue as Record<string, unknown>;
  const exportDocuments = Array.isArray(result['exportDocuments']) ? result['exportDocuments'].map(value => {
    const file = object(value);
    return { id: string(file['id']), filename: string(file['filename']) };
  }) : undefined;
  return { operationId: receipt['operationId'], status: receipt['status'], restrictions, ...(exportDocuments === undefined ? {} : { result: { exportDocuments } }) };
}

async function operation(client: OfficeClient, name: string, input: Readonly<Record<string, unknown>>, idempotencyKey?: string, signal?: AbortSignal): Promise<unknown> {
  const response = object(await client.request<unknown>(`/api/crm/operations/${encodeURIComponent(name)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, ...(signal === undefined ? {} : { signal }),
    body: JSON.stringify({ input, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) }),
  }));
  if (!Object.hasOwn(response, 'result')) throw new Error('The CRM response did not contain a result.');
  return response['result'];
}

export function createPeopleClient(client: OfficeClient): PeopleClient {
  const audit = createAuditClient(client);
  interface PrefetchEntry {
    readonly controller: AbortController;
    readonly promise: Promise<PartyDetail>;
    readonly startedAt: number;
  }
  const prefetchTtlMs = 12_000;
  const prefetched = new Map<string, PrefetchEntry>();
  let activePrefetches = 0;
  const clearPrefetches = () => {
    for (const entry of prefetched.values()) entry.controller.abort();
    prefetched.clear();
  };
  const loadDetail = async (id: string, signal?: AbortSignal): Promise<PartyDetail> => {
    const result = object(await operation(client, 'party.detail.get', { id }, undefined, signal));
    const record = parseParty(result['record'], true);
    if (record.id !== id) throw new Error('The CRM returned details for a different People record.');
    const blocked = result['archiveBlockedReason'];
    return { record, linkedParties: Array.isArray(result['linkedParties']) ? result['linkedParties'].map(linked) : [],
      ...(blocked === undefined ? {} : { archiveBlockedReason: nullableString(blocked) }) };
  };
  const write = async <T>(request: () => Promise<T>): Promise<T> => {
    clearPrefetches();
    try { return await request(); }
    finally { clearPrefetches(); }
  };
  return {
    async list(kind, input, signal) {
      const name = kind === 'person' ? 'person.directory.list' : 'party.directory.list';
      const result = object(await operation(client, name, { ...(kind === 'person' ? {} : { kind }), ...input }, undefined, signal));
      const records = Array.isArray(result['records']) ? result['records'].map(value => parseParty(value)) : [];
      const nextCursor = optionalString(result['nextCursor']);
      return { records, ...(nextCursor === undefined ? {} : { nextCursor }) };
    },
    async detail(id, signal) {
      const entry = prefetched.get(id);
      if (!entry) return await loadDetail(id, signal);
      prefetched.delete(id);
      if (Date.now() - entry.startedAt >= prefetchTtlMs) {
        entry.controller.abort('prefetch-expired');
        return await loadDetail(id, signal);
      }
      if (signal?.aborted) {
        entry.controller.abort(signal.reason);
        signal.throwIfAborted();
      }
      const abort = () => { entry.controller.abort(signal?.reason); };
      signal?.addEventListener('abort', abort, { once: true });
      try { return await entry.promise; }
      finally { signal?.removeEventListener('abort', abort); }
    },
    prefetchDetail(id) {
      const existing = prefetched.get(id);
      if (existing) {
        if (Date.now() - existing.startedAt >= prefetchTtlMs) {
          prefetched.delete(id);
          existing.controller.abort('prefetch-expired');
        } else {
          prefetched.delete(id);
          prefetched.set(id, existing);
          return;
        }
      }
      if (activePrefetches >= 2) return;
      const controller = new AbortController();
      activePrefetches += 1;
      const promise = loadDetail(id, controller.signal).finally(() => { activePrefetches -= 1; });
      const entry = { controller, promise, startedAt: Date.now() };
      prefetched.set(id, entry);
      promise.catch(() => { if (prefetched.get(id) === entry) prefetched.delete(id); });
      while (prefetched.size > 8) {
        const oldest = prefetched.entries().next().value;
        if (!oldest) break;
        prefetched.delete(oldest[0]);
        oldest[1].controller.abort('prefetch-evicted');
      }
    },
    cancelPrefetches() {
      clearPrefetches();
    },
    async searchParties(query, limit, signal) {
      const result = await operation(client, 'party.search', { query, limit }, undefined, signal);
      return Array.isArray(result) ? result.map(value => parseParty(value)) : [];
    },
    async searchPeople(query, limit, signal) {
      const result = await operation(client, 'person.search', { query, limit }, undefined, signal);
      return Array.isArray(result) ? result.map(value => parseParty(value)) : [];
    },
    save: async (kind, input, key, signal) => await write(async () => parseParty(await operation(client, `${kind}.${input.id === undefined ? 'create' : 'update'}`, { ...input }, key, signal), true)),
    reviewPortalEmail: async (input, key) => await write(async () => parseParty(await operation(client, 'people.contact.email.review', input, key), true)),
    archivePerson: async (id, expectedRevision, key, signal) => await write(async () => parseParty(await operation(client, 'person.archive', { id, expectedRevision }, key, signal), true)),
    async staff(signal) {
      const response = object(await client.request<unknown>('/api/crm/staff', signal === undefined ? {} : { signal }));
      return Array.isArray(response['staff']) ? response['staff'].map(value => {
        const member = object(value); return { id: string(member['id']), name: string(member['name'], string(member['id'])),
          email: nullableString(member['email']), phone: nullableString(member['phone']),
          roles: Array.isArray(member['roles']) ? member['roles'].filter((role): role is string => typeof role === 'string' && role.trim().length > 0) : [],
        };
      }).filter(member => member.id !== '') : [];
    },
    async consentDocuments(id, signal) {
      const result = object(await operation(client, 'person.consentEvidence.list', { id, limit: 100 }, undefined, signal));
      return Array.isArray(result['documents']) ? result['documents'].map(value => {
        const file = object(value); return { id: string(file['id']), filename: string(file['filename']) };
      }) : [];
    },
    async listRelationships(kind, id, after, signal) {
      const result = object(await operation(client, 'relationship.listFor', { kind, id, limit: 100, ...(after === undefined ? {} : { after }) }, undefined, signal));
      const nextCursor = optionalString(result['nextCursor']);
      return { records: Array.isArray(result['records']) ? result['records'].map(parseRelationshipItem) : [], ...(nextCursor === undefined ? {} : { nextCursor }) };
    },
    async searchProperties(query, signal) {
      const result = object(await operation(client, 'property.catalogue.list', { query, limit: 20 }, undefined, signal));
      return Array.isArray(result['properties']) ? result['properties'].map(propertyCandidate) : [];
    },
    async saveRelationship(input, key, signal) {
      const restricted = input.data.targetKind !== 'party' && input.data.targetKind !== 'property';
      const operationName = input.id === undefined ? 'relationship.people.create' : restricted ? 'relationship.update' : 'relationship.people.update';
      await write(async () => { await operation(client, operationName, { ...input }, key, signal); });
    },
    async listActivity(record, after, signal) {
      const result = object(await operation(client, 'party.activity.list', { targetKind: record.kind, targetId: record.id, targetRevision: record.revision, limit: 25, ...(after === undefined ? {} : { after }) }, undefined, signal));
      const activities = Array.isArray(result['activities']) ? result['activities'].map(value => {
        const item = object(value);
        const createdBy = optionalString(item['createdBy']);
        return { id: string(item['id'], `${string(item['createdAt'])}:${string(item['summary'])}`), type: string(item['type']), summary: string(item['summary']), createdAt: string(item['createdAt']), ...(createdBy === undefined ? {} : { createdBy }) };
      }) : [];
      const next = optionalString(result['next']);
      return { activities, ...(next === undefined ? {} : { next }) };
    },
    async history(record, before, signal) { return audit.recordHistory(record.kind, record.id, before, signal); },
    async addNote(record, text, key, signal) { await write(async () => { await operation(client, 'party.note.create', { targetKind: record.kind, targetId: record.id, targetRevision: record.revision, text }, key, signal); }); },
    async roleBadges(id, onDate, signal) {
      const result = await operation(client, 'role.badges', { partyId: id, onDate }, undefined, signal);
      return strings(result);
    },
    async proposeMerge(survivor, merged, key, signal) {
      const proposal = object(await write(async () => await operation(client, 'person.merge.propose', { survivorId: survivor.id, mergedId: merged.id, survivorRevision: survivor.revision, mergedRevision: merged.revision }, key, signal)));
      const preview = object(proposal['preview']);
      const affectedCount = ['affectedRecords', 'affectedDocuments', 'affectedComplianceRecords', 'affectedLedgerMatters', 'affectedIntegrationReviews']
        .reduce((total, field) => total + (Array.isArray(preview[field]) ? preview[field].length : 0), 0);
      const proposalId = string(proposal['proposalId']);
      if (!proposalId) throw new Error('The CRM returned an incomplete merge preview.');
      const survivorPreview = object(preview['survivor']); const mergedPreview = object(preview['merged']);
      const resultValue = preview['result'];
      const result = typeof resultValue === 'object' && resultValue !== null && !Array.isArray(resultValue)
        ? partyData('person', resultValue) as PersonData : undefined;
      const expiresAt = optionalString(proposal['expiresAt']);
      return { proposalId, preview: { survivor: { displayName: string(survivorPreview['displayName']) }, merged: { displayName: string(mergedPreview['displayName']) }, affectedCount, ...(result === undefined ? {} : { result }) }, ...(expiresAt === undefined ? {} : { expiresAt }) };
    },
    async confirmMerge(proposalId, key, signal) {
      const result = object(await write(async () => await operation(client, 'person.merge.confirm', { proposalId }, key, signal)));
      return { survivor: parseParty(result['survivor'], true) };
    },
    async proposePrivacy(input, key, signal) {
      const result = object(await write(async () => await operation(client, 'privacy_operation.propose', { ...input }, key, signal)));
      const proposalId = string(result['proposalId']); if (!proposalId) throw new Error('The CRM returned an incomplete privacy proposal.');
      return { proposalId };
    },
    confirmPrivacy: async (proposalId, key, signal) => await write(async () => parsePrivacyReceipt(await operation(client, 'privacy_operation.confirm', { proposalId }, key, signal))),
    privacyStatus: async (operationId, signal) => parsePrivacyReceipt(await operation(client, 'privacy_operation.status', { operationId }, undefined, signal)),
    async documentContent(documentId, signal) {
      const result = object(await operation(client, 'document.content', { documentId }, undefined, signal));
      const file = object(result['document']);
      return { filename: string(file['filename']), contentType: string(file['contentType'], 'application/octet-stream'), contentBase64: string(result['contentBase64']) };
    },
  };
}

export const peopleRecordName = (record: Pick<PartyRecord, 'kind' | 'name' | 'data'>): string => {
  if (record.kind === 'person') return (record.data as PersonData).displayName || record.name;
  if (record.kind === 'organisation') { const data = record.data as OrganisationData; return data.tradingName || data.legalName || record.name; }
  return (record.data as GroupData).name || record.name;
};
