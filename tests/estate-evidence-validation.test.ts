import { afterAll, beforeAll, describe, expect, it } from 'vitest';

type EvidenceItem = { field: string; value: string | number | boolean };
type EvidenceValidator = (item: EvidenceItem, quote: string) => boolean;

let suggestionHasSubstantiveEvidence: EvidenceValidator;

beforeAll(async () => {
  process.env.ESTATE_NO_LISTEN = '1';
  ({ suggestionHasSubstantiveEvidence } = await import('../runtime/estate/server.mjs'));
});

afterAll(() => {
  delete process.env.ESTATE_NO_LISTEN;
});

describe('estate extraction evidence relationships', () => {
  it('binds boolean negation to the field clause rather than the whole quote', () => {
    const quote = 'The property is not detached and has a garage.';
    expect(suggestionHasSubstantiveEvidence({ field: 'hasGarage', value: false }, quote)).toBe(false);
    expect(suggestionHasSubstantiveEvidence({ field: 'hasGarage', value: true }, quote)).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'isDetached', value: false }, quote)).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'isDetached', value: true }, quote)).toBe(false);
    expect(suggestionHasSubstantiveEvidence({ field: 'hasGarage', value: true }, 'Garage included, but the property is not detached.')).toBe(true);
  });

  it('accepts common field-local negative boolean forms', () => {
    expect(suggestionHasSubstantiveEvidence({ field: 'hasGarage', value: false }, 'The property has no garage.')).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'hasGarage', value: false }, 'The property does not have a garage.')).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'hasGarage', value: false }, 'Garage: not included.')).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'hasGarage', value: true }, 'Garage: not included.')).toBe(false);
    expect(suggestionHasSubstantiveEvidence({ field: 'hasGarden', value: false }, 'The garden is not overlooked.')).toBe(false);
    expect(suggestionHasSubstantiveEvidence({ field: 'hasGarden', value: true }, 'The garden is not overlooked.')).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'hasGarage', value: false }, 'Garage without heating.')).toBe(false);
    expect(suggestionHasSubstantiveEvidence({ field: 'hasGarage', value: true }, 'Garage without heating.')).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'hasGarden', value: false }, 'Garden without being overlooked.')).toBe(false);
    expect(suggestionHasSubstantiveEvidence({ field: 'hasGarden', value: true }, 'Garden without being overlooked.')).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'hasParking', value: false }, 'Parking unavailable for one viewing.')).toBe(false);
  });

  it('rejects arbitrary multi-word values that do not support their proposed field', () => {
    expect(suggestionHasSubstantiveEvidence({ field: 'price', value: 'three bedrooms' }, 'The property has three bedrooms.')).toBe(false);
    expect(suggestionHasSubstantiveEvidence({ field: 'address', value: 'south facing garden' }, 'The property includes a south facing garden.')).toBe(false);
  });

  it('retains field-local room descriptions and dimensions', () => {
    expect(suggestionHasSubstantiveEvidence(
      { field: 'accommodation.Living Room.description', value: 'bright south facing room' },
      'Living Room: a bright south facing room with garden access.',
    )).toBe(true);
    expect(suggestionHasSubstantiveEvidence(
      { field: 'accommodation.Living Room.dimensions', value: '4.2m x 3.6m' },
      'Living Room dimensions: 4.2m x 3.6m.',
    )).toBe(true);
    expect(suggestionHasSubstantiveEvidence(
      { field: 'accommodation.Bedroom.description', value: 'bright south facing room' },
      'Living Room description: a bright south facing room.',
    )).toBe(false);
    expect(suggestionHasSubstantiveEvidence(
      { field: 'accommodation.Bedroom.dimensions', value: '4.2m x 3.6m' },
      'Living Room dimensions: 4.2m x 3.6m.',
    )).toBe(false);
    expect(suggestionHasSubstantiveEvidence(
      { field: 'accommodation.Utility Room.description', value: 'sink and shelving' },
      'Store Room description: sink and shelving.',
    )).toBe(false);
  });

  it('retains ordinary field-labelled text evidence', () => {
    expect(suggestionHasSubstantiveEvidence({ field: 'address', value: '10 Main Street' }, 'Address: 10 Main Street, Dublin.')).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'address', value: "1 St. Patrick's Road" }, "Address: 1 St. Patrick's Road, Co. Dublin.")).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'berRating', value: 'B2' }, 'BER rating: B2.')).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'address', value: '10 Main Street' }, 'BER certificate refers to 10 Main Street; address unknown.')).toBe(false);
    expect(suggestionHasSubstantiveEvidence({ field: 'address', value: 'south facing garden' }, 'Address unknown. South facing garden.')).toBe(false);
    expect(suggestionHasSubstantiveEvidence({ field: 'propertyType', value: 'detached house' }, 'An attractive detached house with garage.')).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'furnishing', value: 'fully furnished' }, 'The property is fully furnished.')).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'priceQualifier', value: 'offers over' }, 'Offers over €400,000.')).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'rentPeriod', value: 'per month' }, 'Rent is €2,500 per month.')).toBe(true);
  });

  it('distinguishes room labels from bedroom and bathroom counts', () => {
    expect(suggestionHasSubstantiveEvidence({ field: 'bedrooms', value: 3 }, 'Bedroom 3: 4.2m x 3.6m.')).toBe(false);
    expect(suggestionHasSubstantiveEvidence({ field: 'bedrooms', value: 3 }, 'Three bedrooms.')).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'bedrooms', value: 3 }, 'A 3 bedroom home.')).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'bedrooms', value: 3 }, 'Bedrooms: 3.')).toBe(true);
    expect(suggestionHasSubstantiveEvidence({ field: 'bathrooms', value: 2 }, 'Bathroom 2 has a walk-in shower.')).toBe(false);
    expect(suggestionHasSubstantiveEvidence({ field: 'bathrooms', value: 2 }, 'Two bathrooms.')).toBe(true);
  });
});
