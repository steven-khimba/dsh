import { describe, expect, it, vi } from 'vitest';
import { createPeopleClient, type OrganisationData, type PersonData, type RelationshipData } from '../apps/frontend/src/adapters/people-client.js';
import { OfficeRequestError, type OfficeClient } from '../apps/frontend/src/adapters/office-client.js';

interface CapturedRequest { readonly path: string; readonly init?: RequestInit }

function officeResponding(values: readonly unknown[]): { readonly client: OfficeClient; readonly requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  let index = 0;
  const client: OfficeClient = {
    async request<T>(path: string, init?: RequestInit): Promise<T> {
      requests.push({ path, ...(init === undefined ? {} : { init }) });
      const value = values[index]; index += 1;
      return value as T;
    },
    cancelPending() { /* owned by the application client */ },
    dispose() { /* owned by the application client */ },
  };
  return { client, requests };
}

const completePersonData = {
  displayName: 'Ada Lovelace', givenName: 'Ada', familyName: 'Lovelace', assignedStaffId: null, preferredChannel: 'email',
  emails: [{ value: 'ada@example.test', label: 'Work', preferred: true, provenance: {
    source: 'manual', sourceReference: null, verificationStatus: 'confirmed', verifiedBy: 'staff-1', verifiedAt: '2026-11-13T09:00:00.000Z',
  } }], telephones: [], addresses: [{ lines: ['1 Main Street'], localityOrTownland: null, townOrCity: 'Dublin', countyOrRegion: 'Dublin', postalCode: 'D01 TEST', countryCode: 'IE' }],
  source: 'Referral', aliases: ['Augusta Ada King'], externalSourceIds: { legacy: 'ada-1' }, objections: ['No post'],
  processingPurposes: ['Sales'], consentEvidenceDocumentIds: ['document-1'],
};
const personData: PersonData = {
  displayName: 'Ada Lovelace', givenName: 'Ada', familyName: 'Lovelace', assignedStaffId: null,
  preferredChannel: null, emails: [], telephones: [], addresses: [], source: null, aliases: [],
  externalSourceIds: {}, objections: [], processingPurposes: [], consentEvidenceDocumentIds: [],
};
const person = { id: 'person-1', kind: 'person', revision: 4, name: 'Ada Lovelace', data: personData };

describe('frontend People client', () => {
  it('reads staff contact details and all recorded organisation roles', async () => {
    const { client, requests } = officeResponding([{ staff: [
      { id: 'staff-1', name: 'Ada', email: 'ada@example.test', phone: null, roles: ['admin', 'sales'] },
      { id: 'staff-2', name: 'Grace', email: null, phone: '01 234 5678', roles: [] },
    ] }]);
    expect(await createPeopleClient(client).staff()).toEqual([
      { id: 'staff-1', name: 'Ada', email: 'ada@example.test', phone: null, roles: ['admin', 'sales'] },
      { id: 'staff-2', name: 'Grace', email: null, phone: '01 234 5678', roles: [] },
    ]);
    expect(requests[0]?.path).toBe('/api/crm/staff');
  });

  it('reuses one bounded prefetched detail read and consumes it once', async () => {
    let detailRequests = 0;
    const detail = { record: person, linkedParties: [], archiveBlockedReason: null };
    const client: OfficeClient = {
      async request<T>(path: string): Promise<T> {
        if (path.endsWith('/party.detail.get')) {
          detailRequests += 1;
          return { result: detail } as T;
        }
        throw new Error(`Unexpected request ${path}`);
      },
      cancelPending() { /* owned by the application client */ },
      dispose() { /* owned by the application client */ },
    };
    const people = createPeopleClient(client);
    people.prefetchDetail('person-1');
    people.prefetchDetail('person-1');
    await expect(people.detail('person-1')).resolves.toMatchObject({ record: { id: 'person-1' } });
    expect(detailRequests).toBe(1);
    await people.detail('person-1');
    expect(detailRequests).toBe(2);
  });

  it('expires a prefetched detail twelve seconds after the request starts', async () => {
    let detailRequests = 0;
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const client: OfficeClient = {
      async request<T>(): Promise<T> {
        detailRequests += 1;
        return { result: { record: person, linkedParties: [], archiveBlockedReason: null } } as T;
      },
      cancelPending() { /* owned by the application client */ },
      dispose() { /* owned by the application client */ },
    };
    try {
      const people = createPeopleClient(client);
      people.prefetchDetail('person-1');
      now.mockReturnValue(13_000);
      await people.detail('person-1');
      expect(detailRequests).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  it('rejects a detail response for a different record', async () => {
    const office = officeResponding([{ result: { record: { ...person, id: 'person-2' }, linkedParties: [] } }]);
    await expect(createPeopleClient(office.client).detail('person-1')).rejects.toThrow('different People record');
  });

  it('discards an unauthorised failed prefetch instead of using it as a fallback', async () => {
    let requests = 0;
    const client: OfficeClient = {
      async request<T>(): Promise<T> {
        requests += 1;
        if (requests === 1) throw new OfficeRequestError('Access denied.', 403);
        return { result: { record: person, linkedParties: [], archiveBlockedReason: null } } as T;
      },
      cancelPending() { /* owned by the application client */ },
      dispose() { /* owned by the application client */ },
    };
    const people = createPeopleClient(client);
    people.prefetchDetail('person-1');
    await expect(people.detail('person-1')).rejects.toThrow('Access denied');
    await expect(people.detail('person-1')).resolves.toMatchObject({ record: { id: 'person-1' } });
    expect(requests).toBe(2);
  });

  it('limits speculative detail concurrency and cancels it before a write', async () => {
    const signals: AbortSignal[] = [];
    const client: OfficeClient = {
      async request<T>(path: string, init?: RequestInit): Promise<T> {
        if (path.endsWith('/party.detail.get')) {
          if (init?.signal) signals.push(init.signal);
          return new Promise<T>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => { reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
          });
        }
        if (path.endsWith('/person.update')) return { result: person } as T;
        throw new Error(`Unexpected request ${path}`);
      },
      cancelPending() { /* owned by the application client */ },
      dispose() { /* owned by the application client */ },
    };
    const people = createPeopleClient(client);
    people.prefetchDetail('person-1');
    people.prefetchDetail('person-2');
    people.prefetchDetail('person-3');
    expect(signals).toHaveLength(2);
    await people.save('person', { id: 'person-1', expectedRevision: 4, data: person.data }, 'save-key');
    expect(signals.every(signal => signal.aborted)).toBe(true);
  });

  it('keeps directory reads on the CRM operation gateway and validates records', async () => {
    const office = officeResponding([{ result: { records: [person], nextCursor: 'next-1' } }]);
    const page = await createPeopleClient(office.client).list('person', { query: 'Ada', archivedOnly: true, limit: 24 });
    expect(page.records[0]).toMatchObject({ id: 'person-1', revision: 4, data: { displayName: 'Ada Lovelace' } });
    expect(page.nextCursor).toBe('next-1');
    expect(office.requests[0]?.path).toBe('/api/crm/operations/person.directory.list');
    const body = JSON.parse(String(office.requests[0]?.init?.body)) as { input: Record<string, unknown> };
    expect(body.input).toEqual({ query: 'Ada', archivedOnly: true, limit: 24 });
  });

  it('preserves CAS and idempotency on edits without retrying', async () => {
    const data: OrganisationData = { legalName: 'DSH Limited', tradingName: null, entityType: 'company', registrationJurisdiction: 'IE', registrationNumber: '123', emails: [], telephones: [], addresses: [], associatedPersonIds: ['person-1'] };
    const saved = { id: 'organisation-1', kind: 'organisation', revision: 9, name: 'DSH', data };
    const office = officeResponding([{ result: saved }]);
    await createPeopleClient(office.client).save('organisation', { id: 'organisation-1', expectedRevision: 8, data }, 'edit-key');
    expect(office.requests).toHaveLength(1);
    expect(office.requests[0]?.path).toBe('/api/crm/operations/organisation.update');
    const body = JSON.parse(String(office.requests[0]?.init?.body)) as { input: Record<string, unknown>; idempotencyKey: string };
    expect(body.idempotencyKey).toBe('edit-key');
    expect(body.input['expectedRevision']).toBe(8);
    expect(body.input['data']).toEqual(data);
  });

  it('uses the People relationship operation with the open revision', async () => {
    const office = officeResponding([{ result: { id: 'relationship-1' } }]);
    const data: RelationshipData = { fromPartyId: 'person-1', targetKind: 'property', targetId: 'property-1', role: 'owner', effectiveFrom: null, effectiveTo: null, capacity: null, authorityEvidenceDocumentIds: ['document-1'], ownershipShareBasisPoints: 5000 };
    await createPeopleClient(office.client).saveRelationship({ id: 'relationship-1', expectedRevision: 6, data }, 'relationship-key');
    expect(office.requests[0]?.path).toBe('/api/crm/operations/relationship.people.update');
    const body = JSON.parse(String(office.requests[0]?.init?.body)) as { input: Record<string, unknown>; idempotencyKey: string };
    expect(body.input['expectedRevision']).toBe(6);
    expect(body.idempotencyKey).toBe('relationship-key');
  });

  it('accepts the existing property catalogue summary shape when linking a relationship', async () => {
    const office = officeResponding([{ result: { properties: [{ id: 'property-1', revision: 3, title: '1 Main Street', address: '1 Main Street, Dublin' }] } }]);
    await expect(createPeopleClient(office.client).searchProperties('Main')).resolves.toEqual([
      expect.objectContaining({ id: 'property-1', kind: 'property', name: '1 Main Street' }),
    ]);
    expect(office.requests[0]?.path).toBe('/api/crm/operations/property.catalogue.list');
  });

  it('keeps People, property and non-navigable transaction counterparts in one relationship page', async () => {
    const relationship = (id: string, targetKind: string) => ({ id, revision: 1, data: { fromPartyId: 'person-1', targetKind, targetId: `${id}-target`, role: 'representative' } });
    const office = officeResponding([{ result: { records: [
      { relationship: relationship('rel-person', 'party'), party: { id: 'person-1', kind: 'person', name: 'Ada' }, target: { id: 'person-2', kind: 'person', name: 'Grace' } },
      { relationship: relationship('rel-property', 'property'), party: { id: 'person-1', kind: 'person', name: 'Ada' }, target: { id: 'property-1', kind: 'property', name: '1 Main Street' } },
      { relationship: relationship('rel-instruction', 'instruction'), party: { id: 'person-1', kind: 'person', name: 'Ada' }, target: { id: 'instruction-1', kind: 'instruction', name: 'Sale instruction' } },
      { relationship: relationship('rel-sale', 'sale_transaction'), party: { id: 'person-1', kind: 'person', name: 'Ada' }, target: { id: 'sale-1', kind: 'sale_transaction', name: 'Sale transaction' } },
      { relationship: relationship('rel-letting', 'letting_transaction'), party: { id: 'person-1', kind: 'person', name: 'Ada' }, target: { id: 'letting-1', kind: 'letting_transaction', name: 'Letting transaction' } },
    ] } }]);
    const page = await createPeopleClient(office.client).listRelationships('person', 'person-1');
    expect(page.records.map(item => item.target.kind)).toEqual(['person', 'property', 'instruction', 'sale_transaction', 'letting_transaction']);
  });

  it('rejects an incomplete CRM record instead of rendering ambiguous data', async () => {
    const office = officeResponding([{ result: { records: [{ id: 'broken', kind: 'person', data: {} }] } }]);
    await expect(createPeopleClient(office.client).list('person', { limit: 24 })).rejects.toThrow('incomplete People record');
  });

  it('preserves every editable field from a complete People detail', async () => {
    const office = officeResponding([{ result: {
      record: { id: 'person-1', kind: 'person', revision: 4, data: completePersonData }, linkedParties: [], archiveBlockedReason: null,
    } }]);
    await expect(createPeopleClient(office.client).detail('person-1')).resolves.toMatchObject({
      record: { revision: 4, data: completePersonData },
    });
  });

  it.each([
    ['a missing canonical field', { ...completePersonData, externalSourceIds: undefined }, 4],
    ['a malformed canonical collection', { ...completePersonData, aliases: ['Countess', 7] }, 4],
    ['a non-integer revision', completePersonData, 4.5],
  ])('fails closed for editable detail with %s', async (_case, data, revision) => {
    const office = officeResponding([{ result: {
      record: { id: 'person-1', kind: 'person', revision, data }, linkedParties: [], archiveBlockedReason: null,
    } }]);
    await expect(createPeopleClient(office.client).detail('person-1')).rejects.toThrow(/incomplete (editable )?People/);
  });
});
