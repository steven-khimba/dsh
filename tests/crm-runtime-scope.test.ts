import { describe, expect, it } from 'vitest';
import { scopeCrmRuntimeOperation } from '../apps/gateway/src/property-work-scope.js';

const instruction = { propertyId: 'property-a', instructionId: 'instruction-a' };

describe('property-bound CRM runtime scope', () => {
  it('leaves an unbound private chat on the existing agency-wide surface', () => {
    expect(scopeCrmRuntimeOperation('person.search', { query: 'Mary' }, null)).toEqual({ kind: 'unbound' });
  });

  it('requires the exact property and instruction for property-work projections', () => {
    expect(scopeCrmRuntimeOperation('property.work.get', instruction, instruction)).toEqual({ kind: 'direct' });
    expect(scopeCrmRuntimeOperation('property.work.get', { propertyId: 'property-a', instructionId: 'instruction-b' }, instruction).kind).toBe('deny');
    expect(scopeCrmRuntimeOperation('property.work.list', { propertyId: 'property-b', instructionId: 'instruction-a' }, instruction).kind).toBe('deny');
  });

  it('delegates opaque record membership to the canonical CRM authoriser', () => {
    expect(scopeCrmRuntimeOperation('task.transition', { id: 'task-a', expectedRevision: 2, status: 'done' }, instruction)).toEqual({
      kind: 'authorise', input: {
        propertyId: 'property-a', instructionId: 'instruction-a', targets: [{ kind: 'task', id: 'task-a' }],
      },
    });
    expect(scopeCrmRuntimeOperation('record.update', {
      kind: 'offer', id: 'offer-a', data: { instructionId: 'instruction-a' },
    }, instruction)).toMatchObject({
      kind: 'authorise', input: { targets: [
        { kind: 'offer', id: 'offer-a' }, { kind: 'instruction', id: 'instruction-a' },
      ] },
    });
  });

  it('authorises both the existing record and its proposed relationship on update', () => {
    expect(scopeCrmRuntimeOperation('record.update', {
      kind: 'viewing', id: 'viewing-a', data: { propertyId: 'property-b', instructionId: 'instruction-b' },
    }, instruction)).toEqual({
      kind: 'authorise', input: {
        propertyId: 'property-a', instructionId: 'instruction-a', targets: [
          { kind: 'viewing', id: 'viewing-a' },
          { kind: 'property', id: 'property-b' },
          { kind: 'instruction', id: 'instruction-b' },
        ],
      },
    });
    expect(scopeCrmRuntimeOperation('record.update', {
      kind: 'task', id: 'task-a', data: { linkedRecordKind: 'instruction', linkedRecordId: 'instruction-b' },
    }, instruction)).toMatchObject({
      kind: 'authorise', input: { targets: [
        { kind: 'task', id: 'task-a' }, { kind: 'instruction', id: 'instruction-b' },
      ] },
    });
    expect(scopeCrmRuntimeOperation('record.update', { kind: 'enquiry', id: 'enquiry-a', data: {} }, instruction).kind).toBe('deny');
  });

  it('scopes new operational records through their canonical relationship', () => {
    expect(scopeCrmRuntimeOperation('record.create', {
      kind: 'viewing', data: { propertyId: 'property-a', instructionId: 'instruction-a' },
    }, instruction)).toMatchObject({
      kind: 'authorise', input: { targets: [
        { kind: 'property', id: 'property-a' }, { kind: 'instruction', id: 'instruction-a' },
      ] },
    });
    expect(scopeCrmRuntimeOperation('record.create', { kind: 'person', data: { displayName: 'Outside scope' } }, instruction).kind).toBe('deny');
    expect(scopeCrmRuntimeOperation('record.create', { kind: 'task', data: {} }, instruction).kind).toBe('deny');
  });

  it('does not omit malformed optional ownership links from the scope check', () => {
    expect(scopeCrmRuntimeOperation('record.create', {
      kind: 'enquiry', data: { propertyId: 'property-a', instructionId: 'not/an-id' },
    }, instruction).kind).toBe('deny');
    expect(scopeCrmRuntimeOperation('record.create', {
      kind: 'enquiry', data: { propertyId: '', instructionId: 'instruction-a' },
    }, instruction).kind).toBe('deny');
    expect(scopeCrmRuntimeOperation('record.update', {
      kind: 'property', id: 'property-a', data: { parentPropertyId: '' },
    }, instruction).kind).toBe('deny');
  });

  it('requires an exact property or instruction owner for document search', () => {
    expect(scopeCrmRuntimeOperation('document.search', { ownerKind: 'instruction', ownerId: 'instruction-a' }, instruction).kind).toBe('authorise');
    expect(scopeCrmRuntimeOperation('document.search', { classification: 'contract' }, instruction).kind).toBe('deny');
    expect(scopeCrmRuntimeOperation('document.search', { ownerKind: 'person', ownerId: 'person-a' }, instruction).kind).toBe('deny');
  });

  it('denies agency-wide and unknown operations from a bound conversation', () => {
    for (const operation of ['person.search', 'record.list', 'ledger.status', 'privacy_operation.propose', 'unknown.operation']) {
      expect(scopeCrmRuntimeOperation(operation, {}, instruction).kind).toBe('deny');
    }
  });

  it('allows property-wide contexts without inventing an instruction', () => {
    const property = { propertyId: 'property-a', instructionId: null };
    expect(scopeCrmRuntimeOperation('property.work.get', { propertyId: 'property-a' }, property)).toEqual({ kind: 'direct' });
    expect(scopeCrmRuntimeOperation('property.work.get', { propertyId: 'property-a', instructionId: 'instruction-a' }, property).kind).toBe('deny');
  });
});
