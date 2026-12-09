import { describe, expect, it } from 'vitest';
import {
  privatePropertyFilePreviewPath,
  privatePropertyFiles,
  propertyResultReferences,
  propertyResultShareRequest,
  propertyResultPreviewPath,
} from '../packages/hosted-office/src/client/property-file-review.js';

const file = {
  artifactId: '11111111-1111-4111-8111-111111111111',
  filename: 'private report.pdf', contentType: 'application/pdf', bytes: 4096,
  digest: 'a'.repeat(64), artifactVersion: 7, createdAt: 1_700_000_000_000,
};

const result = {
  referenceId: '22222222-2222-4222-8222-222222222222',
  filename: 'captured report.pdf', contentType: 'application/pdf', bytes: 8192,
  digest: 'b'.repeat(64), artifactVersion: 3, presentedEventSeq: 17,
  presentationVerified: false,
  createdAt: 1_700_000_000_000,
};

describe('private property file review', () => {
  it('keeps no implicit selection while retaining only exact bounded file tuples', () => {
    expect(privatePropertyFiles({ files: [file, { ...file, digest: 'not-a-digest' }] })).toEqual([file]);
    expect(privatePropertyFiles({ files: null })).toEqual([]);
  });

  it('pins version, digest and byte count in manual previews', () => {
    expect(privatePropertyFilePreviewPath(file)).toBe(
      `/property-files/${file.artifactId}/preview?artifactVersion=7&digest=${'a'.repeat(64)}&bytes=4096`,
    );
    expect(propertyResultPreviewPath('session/one', 'result:one'))
      .toBe('/property-results/session%2Fone/result%3Aone/preview');
  });

  it('decodes both bound verified presentations and unverified fallbacks without conflating them', () => {
    const unverified = { ...result, attributed: false, propertyId: null, instructionId: null };
    const verified = {
      ...result, attributed: true, presentationVerified: true,
      propertyId: 'property-1', instructionId: 'instruction-1',
    };
    const unboundAtomic = { ...unverified, presentationVerified: true };
    expect(propertyResultReferences({ results: [
      unverified,
      verified,
      unboundAtomic,
      { ...unverified, propertyId: 'property-1' },
      { ...unverified, attributed: true, propertyId: 'property-1' },
      { ...unverified, presentationVerified: undefined },
    ] })).toEqual([unverified, verified, unboundAtomic]);
    expect(propertyResultReferences({ results: null })).toEqual([]);
  });

  it('carries the server-issued preview ticket and adds the origin warning outside bound verified presentation', () => {
    expect(propertyResultShareRequest(
      'property-1', 'instruction', 'instruction-1', 'property_media', 'floor_plan', 'ticket-1',
    )).toEqual({
      propertyId: 'property-1', ownerKind: 'instruction', ownerId: 'instruction-1',
      classification: 'property_media', mediaKind: 'floor_plan',
      previewTicket: 'ticket-1', confirmedUnverifiedOrigin: true,
    });
    expect(propertyResultShareRequest(
      'property-1', 'property', 'property-1', 'generated_report', 'photo', 'ticket-2', true,
    )).toEqual({
      propertyId: 'property-1', ownerKind: 'property', ownerId: 'property-1',
      classification: 'generated_report',
      previewTicket: 'ticket-2',
    });
  });
});
