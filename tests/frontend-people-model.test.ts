import { describe, expect, it, vi } from 'vitest';
import { canManagePeople, idempotencyFor, linkedRecordHash, parsePeopleRoute, peopleDirectoryHash, peopleRecordHash } from '../apps/frontend/src/features/people/model.js';
import { appendExternalSourceRow, externalSourceRows, serialiseExternalSourceRows } from '../apps/frontend/src/features/people/editors.js';
import type { AuthenticatedOfficeProfile } from '../apps/frontend/src/contracts/account.js';

const profile = (role: 'owner' | 'admin' | 'member', scope: 'full' | 'catalogue_demo' | null = 'full'): AuthenticatedOfficeProfile => ({
  authenticated: true,
  user: { id: 'user-1', email: 'agent@example.test' },
  organisationId: 'org-1',
  organisations: [{ id: 'org-1', name: 'Agency', role }],
  crmScope: scope,
  crmPeopleEnabled: true,
});

describe('frontend People model', () => {
  it('accepts only canonical organisation-scoped record routes', () => {
    expect(parsePeopleRoute('#people/staff')).toEqual({ screen: 'staff' });
    expect(parsePeopleRoute('#people')).toEqual({ screen: 'directory', kind: 'person' });
    expect(parsePeopleRoute('#people/organisations')).toEqual({ screen: 'directory', kind: 'organisation' });
    expect(parsePeopleRoute('#people/groups')).toEqual({ screen: 'directory', kind: 'party_group' });
    expect(parsePeopleRoute('#people/org-1/person-1')).toEqual({ screen: 'record', organisationId: 'org-1', id: 'person-1' });
    expect(parsePeopleRoute('#people/org-1/person/extra')).toEqual({ screen: 'directory', kind: 'person' });
    expect(parsePeopleRoute('#people//person-1')).toEqual({ screen: 'directory', kind: 'person' });
    expect(peopleDirectoryHash('person')).toBe('#people');
    expect(peopleDirectoryHash('organisation')).toBe('#people/organisations');
    expect(peopleDirectoryHash('party_group')).toBe('#people/groups');
    expect(peopleRecordHash('org-1', 'person-1')).toBe('#people/org-1/person-1');
    expect(peopleRecordHash('org:1', 'person:1')).toBe('#people/org%3A1/person%3A1');
    expect(parsePeopleRoute('#people/org%3A1/person%3A1')).toEqual({ screen: 'record', organisationId: 'org:1', id: 'person:1' });
    expect(parsePeopleRoute('#people/org:1/person:1')).toEqual({ screen: 'record', organisationId: 'org:1', id: 'person:1' });
    for (const unsafe of ['#people/org-1/person%2F1', '#people/org-1/person%5C1', '#people/org-1/%2E%2E', '#people/org-1/person%252F1']) {
      expect(parsePeopleRoute(unsafe)).toEqual({ screen: 'directory', kind: 'person' });
    }
  });

  it('limits merge and privacy management to full-scope owners and admins', () => {
    expect(canManagePeople(profile('owner'))).toBe(true);
    expect(canManagePeople(profile('admin'))).toBe(true);
    expect(canManagePeople(profile('member'))).toBe(false);
    expect(canManagePeople(profile('owner', 'catalogue_demo'))).toBe(false);
  });

  it('reuses an idempotency key only for an identical payload', () => {
    const uuid = vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce('00000000-0000-4000-8000-000000000001').mockReturnValueOnce('00000000-0000-4000-8000-000000000002');
    const first = idempotencyFor(undefined, { id: 'person-1', revision: 3 });
    expect(idempotencyFor(first, { id: 'person-1', revision: 3 })).toBe(first);
    expect(idempotencyFor(first, { id: 'person-1', revision: 4 }).key).toBe('00000000-0000-4000-8000-000000000002');
    uuid.mockRestore();
  });

  it('creates navigation only for People and property relationship counterparts', () => {
    expect(linkedRecordHash('org-1', { id: 'person-1', kind: 'person' })).toBe('#people/org-1/person-1');
    expect(linkedRecordHash('org-1', { id: 'property-1', kind: 'property' })).toBe('#properties/org-1/property-1');
    expect(linkedRecordHash('org:1', { id: 'property:1', kind: 'property' })).toBe('#properties/org%3A1/property%3A1');
    expect(linkedRecordHash('org-1', { id: 'instruction-1', kind: 'instruction' })).toBeUndefined();
    expect(linkedRecordHash('org-1', { id: 'sale-1', kind: 'sale_transaction' })).toBeUndefined();
    expect(linkedRecordHash('org-1', { id: 'letting-1', kind: 'letting_transaction' })).toBeUndefined();
  });

  it('preserves colliding external-source rows and rejects duplicates without altering the draft', () => {
    const initial = externalSourceRows({ 'source-1': 'one', 'source-3': 'three' });
    const appended = appendExternalSourceRow(initial, 'new-row');
    expect(appended.map(row => row.name)).toEqual(['source-1', 'source-3', 'source-2']);
    const duplicate = appended.map(row => row.id === 'new-row' ? { ...row, name: 'source-1' } : row);
    const snapshot = structuredClone(duplicate);
    expect(() => serialiseExternalSourceRows(duplicate)).toThrow('different name');
    expect(duplicate).toEqual(snapshot);
    expect(serialiseExternalSourceRows(appended)).toEqual({ 'source-1': 'one', 'source-3': 'three', 'source-2': '' });
  });
});
